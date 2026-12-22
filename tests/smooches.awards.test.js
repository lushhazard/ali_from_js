// Wallets, ranges and game awards against a real mongod (see test/helpers/db.js)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const s = require('../lib/smooches');
const Wallet = require('../models/walletSchema');
const Ledger = require('../models/smoochLedgerSchema');
const GameDetails = require('../models/gameDetailsSchema');
const GameLog = require('../models/gameLogSchema');

const G = 'guild1';
const balance = async userId => (await s.getWallet(G, userId)).balance;

async function logGame(gameName, minutes, winners, losers, minutesAgo = 0) {
    const log = await GameLog.create({
        guildId: G,
        gameName,
        gameDuration: minutes * 60,
        winners: winners.map(id => ({ playerId: id, playerName: id })),
        losers: losers.map(id => ({ playerId: id, playerName: id })),
        timestamp: new Date(Date.now() - minutesAgo * 60 * 1000),
    });
    return log._id;
}

describe('smooches: wallets and awards', { skip: dbSkip }, () => {
    before(() => connectTestDb('awards'));
    after(() => disconnectTestDb());

    describe('wallets', () => {
        test('the welcome purse is handed out exactly once, even when racing', async () => {
            await Promise.all(Array.from({ length: 5 }, () => s.getWallet(G, 'u1')));
            assert.equal(await balance('u1'), s.WELCOME_PURSE);
            assert.equal(await Ledger.countDocuments({ guildId: G, userId: 'u1', reason: 'welcome' }), 1);
        });

        test('wallets are per server', async () => {
            await s.credit('guild2', 'u1', 7, 'admin');
            assert.equal(await balance('u1'), 50);
            assert.equal((await s.getWallet('guild2', 'u1')).balance, 57);
        });

        test('a debit that would overdraw changes nothing', async () => {
            assert.equal(await s.debit(G, 'u1', 51, 'admin'), null);
            assert.equal(await balance('u1'), 50);
            assert.equal(await s.debit(G, 'u1', 20, 'admin'), 30);
            assert.equal(await s.credit(G, 'u1', 5, 'admin'), 35);
        });

        test('concurrent debits never overdraw', async () => {
            await s.getWallet(G, 'u2');
            const results = await Promise.all(Array.from({ length: 10 }, () => s.debit(G, 'u2', 10, 'admin')));
            assert.equal(results.filter(r => r !== null).length, 5);
            assert.equal(await balance('u2'), 0);
        });

        test('amounts must be whole and non-negative', async () => {
            await assert.rejects(s.credit(G, 'u1', -1, 'admin'));
            await assert.rejects(s.debit(G, 'u1', 1.5, 'admin'));
        });
    });

    describe('ranges', () => {
        test('default, then auto from history, then an admin override', async () => {
            await GameDetails.create({ guildId: G, gameName: 'catan' });
            let range = await s.getRange(G, 'catan');
            assert.deepEqual([range.min, range.max, range.source], [10, 20, 'default']);

            await logGame('catan', 90, ['a'], ['b', 'c', 'd'], 60);
            range = await s.getRange(G, 'catan');
            assert.deepEqual([range.min, range.max, range.source, range.sampleSize], [45, 90, 'auto', 1]);

            await GameDetails.updateOne({ guildId: G, gameName: 'catan' }, { $set: { smoochRange: { min: 5, max: 5 } } });
            range = await s.getRange(G, 'catan');
            assert.deepEqual([range.min, range.max, range.source], [5, 5, 'override']);
        });

        test('a hydrated document works too, as /info passes one', async () => {
            const details = await GameDetails.findOne({ guildId: G, gameName: 'catan' });
            const range = await s.getRange(G, 'catan', details);
            assert.deepEqual([range.min, range.max, range.source], [5, 5, 'override']);
        });

        test('only the last 20 games count', async () => {
            await GameDetails.create({ guildId: G, gameName: 'long' });
            for (let i = 0; i < 20; i++) await logGame('long', 30, ['a'], ['b'], 100 + i);
            for (let i = 0; i < 21; i++) await logGame('long', 120, ['a'], ['b'], 500 + i); // older
            const range = await s.getRange(G, 'long');
            assert.deepEqual([range.min, range.sampleSize], [10, 20]);
        });

        test('a voided game is left out of the auto range', async () => {
            await GameDetails.create({ guildId: G, gameName: 'voids' });
            await logGame('voids', 30, ['a'], ['b'], 30);
            const bogus = await logGame('voids', 600, ['a'], ['b'], 20);
            assert.equal((await s.getRange(G, 'voids')).sampleSize, 2);
            await GameLog.updateOne({ _id: bogus }, { $set: { voidedAt: new Date() } });
            const range = await s.getRange(G, 'voids');
            assert.deepEqual([range.min, range.sampleSize], [10, 1]);
        });
    });

    describe('payAwards', () => {
        test('winner gets the full roll, loser a quarter, and the log records it', async () => {
            const id = await logGame('catan', 30, ['p1'], ['p2']);
            const result = await s.payAwards(G, 'catan', id, ['p1'], ['p2']);
            assert.deepEqual(result.awards, [{ playerId: 'p1', amount: 5 }, { playerId: 'p2', amount: 1 }]);
            assert.equal(await balance('p1'), 55);
            assert.equal((await s.getWallet(G, 'p1')).totalAwarded, 5);
            assert.deepEqual((await GameLog.findById(id).lean()).awards, result.awards);
        });

        test('a player paid for the same game in the last 10 minutes sits it out', async () => {
            const id = await logGame('catan', 30, ['p1'], ['p3']);
            const result = await s.payAwards(G, 'catan', id, ['p1'], ['p3']);
            assert.deepEqual(result.cooldown, ['p1']);
            assert.deepEqual(result.awards, [{ playerId: 'p3', amount: 1 }]);
        });

        test('the cooldown is per game', async () => {
            await GameDetails.create({ guildId: G, gameName: 'chess', smoochRange: { min: 3, max: 3 } });
            const id = await logGame('chess', 30, ['p1'], ['p2']);
            const result = await s.payAwards(G, 'chess', id, ['p1'], ['p2']);
            assert.deepEqual(result.cooldown, []);
            assert.equal(result.awards.length, 2);
        });

        test('the cooldown runs out after 10 minutes', async () => {
            await GameDetails.create({ guildId: G, gameName: 'go', smoochRange: { min: 4, max: 4 } });
            const old = await logGame('go', 30, ['q1'], ['q2'], 11);
            await GameLog.updateOne({ _id: old }, { $set: { awards: [{ playerId: 'q1', amount: 4 }] } });
            const id = await logGame('go', 30, ['q1'], ['q2']);
            assert.deepEqual((await s.payAwards(G, 'go', id, ['q1'], ['q2'])).cooldown, []);
        });

        test('a voided game that paid out still counts for the cooldown', async () => {
            await GameDetails.create({ guildId: G, gameName: 'struck', smoochRange: { min: 4, max: 4 } });
            const old = await logGame('struck', 30, ['v1'], ['v2'], 2);
            await GameLog.updateOne({ _id: old }, {
                $set: { awards: [{ playerId: 'v1', amount: 4 }], voidedAt: new Date() },
            });
            const id = await logGame('struck', 30, ['v1'], ['v2']);
            assert.deepEqual((await s.payAwards(G, 'struck', id, ['v1'], ['v2'])).cooldown, ['v1']);
        });

        test('nothing for a lone player or a game that pays 0', async () => {
            const solo = await logGame('catan', 30, ['solo'], []);
            assert.equal((await s.payAwards(G, 'catan', solo, ['solo'], [])).skipped, 'players');

            await GameDetails.create({ guildId: G, gameName: 'free', smoochRange: { min: 0, max: 0 } });
            const free = await logGame('free', 30, ['x1'], ['x2']);
            assert.equal((await s.payAwards(G, 'free', free, ['x1'], ['x2'])).skipped, 'disabled');
            assert.equal(await Wallet.countDocuments({ userId: { $in: ['solo', 'x1', 'x2'] } }), 0);
        });
    });

    test('every ledger adds up to its wallet balance', async () => {
        const wallets = await Wallet.find({}).lean();
        assert.ok(wallets.length > 0);
        for (const wallet of wallets) {
            const rows = await Ledger.find({ guildId: wallet.guildId, userId: wallet.userId }).lean();
            assert.equal(rows.reduce((sum, row) => sum + row.delta, 0), wallet.balance, `${wallet.guildId}/${wallet.userId}`);
        }
    });
});
