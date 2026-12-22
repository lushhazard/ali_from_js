// /profile data against a real mongod (see tests/helpers/db.js)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const { getProfile, getRank } = require('../lib/profile');
const Wallet = require('../models/walletSchema');
const Ledger = require('../models/smoochLedgerSchema');
const Bet = require('../models/betSchema');
const GameDetails = require('../models/gameDetailsSchema');
const User = require('../models/userSchema');
const getGameModel = require('../models/scoreboardSchema');

const G1 = 'guild1';
const G2 = 'guild2';
const U = 'user1';

const bet = (fields) => ({ guildId: G1, gameName: 'catan', bettorId: U, pickId: 'X', amount: 10, ...fields });
const scoreboard = (guildId, gameName, playerId, gamesPlayed, gamesWon) =>
    getGameModel(guildId, gameName).create({ guildId, playerId, playerName: playerId, gamesPlayed, gamesWon });

describe('profile: data', { skip: dbSkip }, () => {
    before(async () => {
        await connectTestDb('profile');

        await Wallet.create([
            { guildId: G1, userId: U, balance: 50, totalAwarded: 30, totalBetWon: 20, totalBetLost: 10 },
            { guildId: G1, userId: 'rich', balance: 100 },
            { guildId: G1, userId: 'twin', balance: 50 },
            { guildId: G1, userId: 'poor', balance: 10 },
            { guildId: G2, userId: 'elsewhere', balance: 500 },
        ]);

        await Bet.create([
            // one round, placed twice on the same pick
            bet({ roundId: 'r1', amount: 30, status: 'won', payout: 60 }),
            bet({ roundId: 'r1', amount: 20, status: 'won', payout: 40 }),
            bet({ roundId: 'r2', amount: 25, status: 'lost' }),
            bet({ roundId: 'r3', amount: 15, status: 'refunded', payout: 15 }),
            bet({ roundId: 'r4', amount: 5, status: 'open' }),
            bet({ guildId: G2, roundId: 'r5', amount: 99, status: 'won', payout: 999 }),
            bet({ bettorId: 'someone', roundId: 'r1', amount: 70, status: 'won', payout: 500 }),
        ]);

        await GameDetails.create([
            { guildId: G1, gameName: 'catan' },
            { guildId: G1, gameName: 'root' },
            { guildId: G1, gameName: 'azul' },
            { guildId: G2, gameName: 'catan' },
        ]);
        await scoreboard(G1, 'catan', U, 7, 3);
        await scoreboard(G1, 'root', U, 2, 2);
        await scoreboard(G1, 'azul', 'someone', 4, 1);
        await scoreboard(G2, 'catan', U, 40, 40);

        await User.create({ userId: U, userName: 'User one', gamesPlayed: 49, gamesWon: 45, currentWinStreak: 3, longestGameName: 'catan', longestGameDuration: 7200 });
    });
    after(() => disconnectTestDb());

    test('rank: ties share a place, other servers don\'t count', async () => {
        assert.deepEqual(await getRank(G1, 50), { position: 2, total: 4 });
        assert.deepEqual(await getRank(G1, 100), { position: 1, total: 4 });
        assert.deepEqual(await getRank(G1, 10), { position: 4, total: 4 });
    });

    test('a full profile', async () => {
        const profile = await getProfile(G1, U);
        assert.deepEqual(profile.failed, []);
        assert.equal(profile.isEmpty, false);

        assert.equal(profile.wallet.balance, 50);
        assert.equal(profile.wallet.totalBetWon, 20);
        assert.ok(profile.wallet.createdAt instanceof Date);
        assert.deepEqual(profile.rank, { position: 2, total: 4 });

        assert.deepEqual(profile.bets, { rounds: 4, won: 1, lost: 1, refunded: 1, open: 1, staked: 95, bestPayout: 100 });

        assert.deepEqual(profile.games, {
            played: 9,
            won: 5,
            distinct: 2,
            perGame: [{ gameName: 'catan', played: 7, won: 3 }, { gameName: 'root', played: 2, won: 2 }],
        });

        assert.deepEqual(profile.global, { gamesPlayed: 49, gamesWon: 45, currentWinStreak: 3, longestGameName: 'catan', longestGameDuration: 7200 });

        // no logged games, Ali's default milestone ladder (see profile.extras.db.test.js); graphs aren't wired yet
        assert.equal(profile.extras, null);
        assert.deepEqual(profile.records, []);
        assert.deepEqual(profile.milestones, { reached: [], next: { amount: 100, label: 'A Jingling Pouch', remaining: 50, progress: 0.5 } });
        assert.equal(profile.history, null);
    });

    test('a round left half-settled counts once, by its strongest status', async () => {
        await Bet.create([
            bet({ bettorId: 'mixer', roundId: 'm1', amount: 10, status: 'open' }),
            bet({ bettorId: 'mixer', roundId: 'm1', amount: 20, status: 'won', payout: 80 }),
            bet({ bettorId: 'mixer', roundId: 'm2', amount: 5, status: 'refunded', payout: 5 }),
            bet({ bettorId: 'mixer', roundId: 'm2', amount: 5, status: 'lost' }),
        ]);
        const { bets } = await getProfile(G1, 'mixer');
        assert.deepEqual(bets, { rounds: 2, won: 1, lost: 1, refunded: 0, open: 0, staked: 40, bestPayout: 80 });
    });

    test('no User document: no global section', async () => {
        const profile = await getProfile(G1, 'twin');
        assert.equal(profile.global, null);
        assert.equal(profile.wallet.balance, 50);
        assert.equal(profile.isEmpty, false);
    });

    test('someone else\'s page creates no wallet', async () => {
        const profile = await getProfile(G1, 'someone');
        assert.equal(profile.wallet, null);
        assert.equal(profile.rank, null);
        assert.equal(profile.games.played, 4);
        assert.equal(await Wallet.countDocuments({ guildId: G1, userId: 'someone' }), 0);
    });

    test('nothing on file anywhere: empty, and still no wallet', async () => {
        const profile = await getProfile(G1, 'stranger');
        assert.equal(profile.isEmpty, true);
        assert.equal(await Wallet.countDocuments({ userId: 'stranger' }), 0);
    });

    test('your own page hands out the welcome purse once', async () => {
        const first = await getProfile(G1, 'newcomer', { createWallet: true });
        assert.equal(first.wallet.balance, 50);
        assert.equal(first.isEmpty, false);
        assert.deepEqual(first.rank, { position: 2, total: 5 });
        await getProfile(G1, 'newcomer', { createWallet: true });
        assert.equal(await Ledger.countDocuments({ guildId: G1, userId: 'newcomer', reason: 'welcome' }), 1);
    });

    test('a failing section is left out and the rest still loads', async t => {
        t.mock.method(GameDetails, 'find', () => { throw new Error('mongo hiccup'); });
        const logged = t.mock.method(console, 'error', () => {});
        const profile = await getProfile(G1, U);
        assert.equal(profile.games.failed, true);
        assert.equal(profile.games.played, 0);
        assert.deepEqual(profile.failed, ['games']);
        assert.equal(profile.isEmpty, false);
        assert.equal(profile.wallet.balance, 50);
        assert.equal(profile.bets.rounds, 4);
        assert.ok(profile.global);
        assert.match(String(logged.mock.calls[0].arguments[0]), /profile: games failed for user1 in guild1/);
    });

    test('every core section failing throws', async t => {
        const down = () => { throw new Error('down'); };
        t.mock.method(Wallet, 'findOne', down);
        t.mock.method(User, 'findOne', down);
        t.mock.method(GameDetails, 'find', down);
        t.mock.method(Bet, 'aggregate', down);
        t.mock.method(console, 'error', () => {});
        await assert.rejects(getProfile(G1, U), /every section failed/);
    });
});
