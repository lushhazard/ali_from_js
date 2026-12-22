// Betting rounds, placement and settlement against a real mongod (see test/helpers/db.js)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const s = require('../lib/smooches');
const Wallet = require('../models/walletSchema');
const Ledger = require('../models/smoochLedgerSchema');
const GameDetails = require('../models/gameDetailsSchema');
const Bet = require('../models/betSchema');

const G = 'guild1';
const GAME = 'poker';
const balance = async userId => (await s.getWallet(G, userId)).balance;
// everyone starts with the 50 S welcome purse; top up to `total`
const fundTo = async (userId, total) => s.credit(G, userId, total - await balance(userId), 'admin');
const openBets = (roundId, bettorId) => Bet.find({ roundId, bettorId, status: 'open' }).lean();
const roundOf = () => GameDetails.findOne({ guildId: G, gameName: GAME }).lean();

describe('smooches: betting', { skip: dbSkip }, () => {
    before(async () => {
        await connectTestDb('betting');
        await GameDetails.create({ guildId: G, gameName: GAME });
    });
    after(() => disconnectTestDb());

    test('no game or no round: no bets', async () => {
        assert.equal((await s.placeBet(G, 'nope', 'A', 'X', 10)).error, 'nogame');
        assert.equal((await s.placeBet(G, GAME, 'A', 'X', 10)).error, 'noround');
    });

    describe('one round, the worked example', () => {
        let roundId;

        test('openRound starts a round that closes in 10 minutes', async () => {
            ({ roundId } = await s.openRound(G, GAME));
            const details = await roundOf();
            assert.equal(details.roundId, roundId);
            const minutes = (details.betsCloseAt - Date.now()) / 60000;
            assert.ok(minutes > 9.9 && minutes <= 10, `closes in ${minutes} minutes`);
        });

        test('bets stack on one pick and cost the stake', async () => {
            for (const user of ['A', 'B', 'C']) await fundTo(user, 200);
            assert.deepEqual(await s.placeBet(G, GAME, 'A', 'X', 60), { ok: true, amount: 60, total: 60, balance: 140 });
            const again = await s.placeBet(G, GAME, 'A', 'X', 40);
            assert.deepEqual([again.total, again.balance], [100, 100]);
        });

        test('backing a second player is refused', async () => {
            const hedge = await s.placeBet(G, GAME, 'A', 'Y', 10);
            assert.deepEqual([hedge.error, hedge.pickId], ['otherpick', 'X']);
            assert.equal(await balance('A'), 100);
        });

        test("a bet bigger than the purse is refused and costs nothing", async () => {
            const broke = await s.placeBet(G, GAME, 'B', 'X', 201);
            assert.deepEqual([broke.error, broke.balance], ['funds', 200]);
            assert.equal(await balance('B'), 200);
        });

        test('stakes must be whole and at least 1', async () => {
            await assert.rejects(s.placeBet(G, GAME, 'C', 'Y', 0));
            await assert.rejects(s.placeBet(G, GAME, 'C', 'Y', 2.5));
        });

        test('two concurrent bets on different players cannot both stand', async () => {
            await fundTo('H', 100);
            await Promise.all([s.placeBet(G, GAME, 'H', 'X', 10), s.placeBet(G, GAME, 'H', 'Y', 10)]);
            const mine = await openBets(roundId, 'H');
            assert.ok(new Set(mine.map(bet => bet.pickId)).size <= 1, `H backs ${mine.map(bet => bet.pickId)}`);
            const staked = mine.reduce((sum, bet) => sum + bet.amount, 0);
            assert.equal(await balance('H') + staked, 100);
            // take H back out so the payouts below match the worked example
            for (const bet of mine) {
                await Bet.deleteOne({ _id: bet._id });
                await s.credit(G, 'H', bet.amount, 'bet_refund', bet._id);
            }
        });

        test('once the table closes, bets are refused', async () => {
            await s.placeBet(G, GAME, 'B', 'X', 50);
            await s.placeBet(G, GAME, 'C', 'Y', 150);
            await s.closeBetting(G, GAME, roundId);
            assert.equal((await s.placeBet(G, GAME, 'B', 'X', 1)).error, 'closed');
            assert.equal(await balance('B'), 150);
        });

        test('settlement: A 100 + B 50 on X, C 150 on Y, X wins → 200 / 100 / 0', async () => {
            const result = await s.settleRound(G, GAME, roundId, ['X'], ['Y']);
            assert.equal(result.pot, 300);
            assert.deepEqual(result.bettors.map(b => [b.bettorId, b.staked, b.payout, b.status]),
                [['A', 100, 200, 'won'], ['B', 50, 100, 'won'], ['C', 150, 0, 'lost']]);
            assert.deepEqual([await balance('A'), await balance('B'), await balance('C')], [300, 250, 50]);

            const a = await Wallet.findOne({ guildId: G, userId: 'A' }).lean();
            const c = await Wallet.findOne({ guildId: G, userId: 'C' }).lean();
            assert.deepEqual([a.totalBetWon, c.totalBetLost], [100, 150]);

            const details = await roundOf();
            assert.deepEqual([details.roundId, details.betsCloseAt], [null, null]);
            assert.equal(await Bet.countDocuments({ roundId, status: 'open' }), 0);
        });

        test('settling the same round again pays nothing more', async () => {
            const again = await s.settleRound(G, GAME, roundId, ['X'], ['Y']);
            assert.equal(again.bettors.length, 0);
            assert.equal(await balance('A'), 300);
        });
    });

    test('a bet that lands after the table closed is still settled, never stranded', async () => {
        const { roundId } = await s.openRound(G, GAME);
        await s.placeBet(G, GAME, 'A', 'X', 10);
        await s.closeBetting(G, GAME, roundId);
        // as if B's placement passed its checks just before the menu closed the table
        await s.debit(G, 'B', 5, 'bet_place', roundId);
        await Bet.create({ guildId: G, gameName: GAME, roundId, bettorId: 'B', pickId: 'X', amount: 5 });

        const result = await s.settleRound(G, GAME, roundId, ['X'], ['Y']);
        assert.equal(result.bettors.length, 2);
        assert.equal(await Bet.countDocuments({ roundId, status: 'open' }), 0);
    });

    test('nobody backed a winner: every stake goes back', async () => {
        const { roundId } = await s.openRound(G, GAME);
        const before = [await balance('A'), await balance('B')];
        await s.placeBet(G, GAME, 'A', 'Y', 30);
        await s.placeBet(G, GAME, 'B', 'Z', 20); // Z doesn't play
        const result = await s.settleRound(G, GAME, roundId, ['X'], ['Y']);
        assert.deepEqual(result.bettors.map(b => b.status), ['refunded', 'refunded']);
        assert.deepEqual([await balance('A'), await balance('B')], before);
    });

    test('refundRound hands every stake back and clears the round', async () => {
        await s.openRound(G, GAME);
        const before = [await balance('A'), await balance('C')];
        await s.placeBet(G, GAME, 'A', 'X', 25);
        await s.placeBet(G, GAME, 'C', 'Y', 25);
        assert.deepEqual(await s.refundRound(G, GAME), { count: 2, total: 50 });
        assert.deepEqual([await balance('A'), await balance('C')], before);
        assert.equal(await s.refundRound(G, GAME), null);
    });

    test('opening a round refunds one left behind by a failed settlement', async () => {
        const stale = await s.openRound(G, GAME);
        await s.placeBet(G, GAME, 'A', 'X', 7);
        const fresh = await s.openRound(G, GAME);
        assert.notEqual(stale.roundId, fresh.roundId);
        assert.equal((await Bet.findOne({ roundId: stale.roundId })).status, 'refunded');
        assert.equal((await roundOf()).roundId, fresh.roundId);
    });

    test('every ledger adds up to its wallet balance', async () => {
        const wallets = await Wallet.find({}).lean();
        assert.ok(wallets.length > 0);
        for (const wallet of wallets) {
            const rows = await Ledger.find({ guildId: wallet.guildId, userId: wallet.userId }).lean();
            assert.equal(rows.reduce((sum, row) => sum + row.delta, 0), wallet.balance, wallet.userId);
        }
    });
});
