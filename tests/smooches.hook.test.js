// The balance-change hook and the balances on ledger rows, against a real mongod (see test/helpers/db.js)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const s = require('../lib/smooches');
const Wallet = require('../models/walletSchema');
const Ledger = require('../models/smoochLedgerSchema');
const GameDetails = require('../models/gameDetailsSchema');

const G = 'guild1';
const balance = async userId => (await s.getWallet(G, userId)).balance;
const latestRow = userId => Ledger.findOne({ guildId: G, userId }).sort({ timestamp: -1, _id: -1 }).lean();

// collects every change while fn runs, then unsubscribes
async function recordChanges(fn) {
    const changes = [];
    const unsubscribe = s.onBalanceChange(change => { changes.push(change); });
    try {
        await fn();
    } finally {
        unsubscribe();
    }
    return changes;
}

const pick = changes => changes.map(({ userId, before, after, delta, reason, ref }) => ({ userId, before, after, delta, reason, ref }));

describe('smooches: balance-change hook', { skip: dbSkip }, () => {
    before(() => connectTestDb('hook'));
    after(() => disconnectTestDb());

    test('welcome, credit and debit rows record the balance after the change', async () => {
        await s.getWallet(G, 'L');
        assert.equal((await latestRow('L')).balanceAfter, 50);
        await s.credit(G, 'L', 25, 'admin');
        assert.equal((await latestRow('L')).balanceAfter, 75);
        await s.debit(G, 'L', 30, 'admin');
        const row = await latestRow('L');
        assert.deepEqual([row.delta, row.balanceAfter], [-30, 45]);
        assert.equal(await balance('L'), 45);
    });

    test('a listener hears the welcome purse, a credit and a debit', async () => {
        const changes = await recordChanges(async () => {
            await s.credit(G, 'M', 20, 'award', 'log1');
            await s.debit(G, 'M', 5, 'bet_place', 'round1');
        });
        assert.deepEqual(pick(changes), [
            { userId: 'M', before: 0, after: 50, delta: 50, reason: 'welcome', ref: null },
            { userId: 'M', before: 50, after: 70, delta: 20, reason: 'award', ref: 'log1' },
            { userId: 'M', before: 70, after: 65, delta: -5, reason: 'bet_place', ref: 'round1' },
        ]);
        for (const change of changes) {
            assert.equal(change.guildId, G);
            assert.equal(change.after - change.before, change.delta);
            assert.ok(change.ref === null || typeof change.ref === 'string');
            assert.ok(change.timestamp instanceof Date);
        }
    });

    test('the change and its ledger row share one timestamp, and refs become strings', async () => {
        await s.getWallet(G, 'T');
        const objectRef = { toString: () => 'abc123' };
        const [change] = await recordChanges(() => s.credit(G, 'T', 3, 'bet_refund', objectRef));
        const row = await latestRow('T');
        assert.equal(change.ref, 'abc123');
        assert.equal(row.ref, 'abc123');
        assert.equal(row.timestamp.getTime(), change.timestamp.getTime());
    });

    test('a failed debit and a zero credit fire nothing', async () => {
        await s.getWallet(G, 'N');
        const changes = await recordChanges(async () => {
            assert.equal(await s.debit(G, 'N', 51, 'bet_place'), null);
            assert.equal(await s.credit(G, 'N', 0, 'bet_payout', null, { totalBetLost: 10 }), 50);
        });
        assert.deepEqual(changes, []);
    });

    test('unsubscribing stops the calls', async () => {
        const changes = [];
        const unsubscribe = s.onBalanceChange(change => { changes.push(change); });
        await s.credit(G, 'U', 1, 'admin');
        unsubscribe();
        unsubscribe(); // a second call is harmless
        await s.credit(G, 'U', 1, 'admin');
        assert.deepEqual(changes.map(change => change.reason), ['welcome', 'admin']);
    });

    test('a listener that throws does not break the credit, or the listeners after it', async t => {
        t.mock.method(console, 'error', () => {});
        await s.getWallet(G, 'O');
        const later = [];
        const unsubscribeBad = s.onBalanceChange(() => { throw new Error('boom'); });
        const unsubscribeAsync = s.onBalanceChange(async () => { throw new Error('async boom'); });
        const unsubscribeGood = s.onBalanceChange(change => { later.push(change); });
        try {
            assert.equal(await s.credit(G, 'O', 10, 'admin'), 60);
        } finally {
            unsubscribeBad();
            unsubscribeAsync();
            unsubscribeGood();
        }
        assert.equal(later.length, 1);
        assert.equal(await balance('O'), 60);
        const row = await latestRow('O');
        assert.deepEqual([row.delta, row.balanceAfter], [10, 60]);
        assert.equal(console.error.mock.callCount(), 2);
    });

    test('async listeners are awaited before credit returns', async () => {
        await s.getWallet(G, 'W');
        const heard = [];
        const unsubscribe = s.onBalanceChange(async change => {
            await new Promise(resolve => setTimeout(resolve, 20));
            heard.push(change.after);
        });
        try {
            await s.credit(G, 'W', 4, 'admin');
            assert.deepEqual(heard, [54]);
            await s.debit(G, 'W', 4, 'admin');
            assert.deepEqual(heard, [54, 50]);
        } finally {
            unsubscribe();
        }
    });

    test('a listener can unsubscribe itself mid-dispatch without the others missing the change', async () => {
        await s.getWallet(G, 'V');
        const once = [];
        const always = [];
        const unsubscribeOnce = s.onBalanceChange(change => {
            once.push(change.after);
            unsubscribeOnce();
        });
        const unsubscribeAlways = s.onBalanceChange(change => { always.push(change.after); });
        try {
            await s.credit(G, 'V', 1, 'admin');
            await s.credit(G, 'V', 1, 'admin');
        } finally {
            unsubscribeOnce();
            unsubscribeAlways();
        }
        assert.deepEqual(once, [51]);
        assert.deepEqual(always, [51, 52]);
    });

    test('a failed ledger write is logged, and the credit and listeners still go ahead', async t => {
        // its own server, so the ledger-adds-up check below isn't thrown off by the missing row
        const G2 = 'guild2';
        await s.getWallet(G2, 'F');
        const errors = t.mock.method(console, 'error', () => {});
        t.mock.method(Ledger, 'create', async () => { throw new Error('disk full'); }, { times: 1 });
        let changes;
        try {
            changes = await recordChanges(async () => {
                assert.equal(await s.credit(G2, 'F', 7, 'admin'), 57);
            });
        } finally {
            t.mock.restoreAll();
        }
        assert.deepEqual(pick(changes), [{ userId: 'F', before: 50, after: 57, delta: 7, reason: 'admin', ref: null }]);
        assert.equal(errors.mock.callCount(), 1);
        assert.match(String(errors.mock.calls[0].arguments[0]), /ledger row/);
        assert.equal((await Wallet.findOne({ guildId: G2, userId: 'F' }).lean()).balance, 57);
        assert.equal(await Ledger.countDocuments({ guildId: G2, userId: 'F' }), 1); // only the welcome row
        // and the next write works again
        await s.credit(G2, 'F', 1, 'admin');
        assert.equal(await Ledger.countDocuments({ guildId: G2, userId: 'F' }), 2);
    });

    test('10 concurrent credits: 10 calls, ending at exactly 51..60', async () => {
        await s.getWallet(G, 'P');
        const changes = await recordChanges(() => Promise.all(
            Array.from({ length: 10 }, () => s.credit(G, 'P', 1, 'admin')),
        ));
        assert.equal(changes.length, 10);
        const afters = changes.map(change => change.after).sort((a, b) => a - b);
        assert.deepEqual(afters, [51, 52, 53, 54, 55, 56, 57, 58, 59, 60]);
        for (const change of changes) assert.equal(change.before, change.after - 1);
        const rows = await Ledger.find({ guildId: G, userId: 'P', reason: 'admin' }).lean();
        assert.deepEqual(rows.map(row => row.balanceAfter).sort((a, b) => a - b), afters);
    });

    test('a bet placed and settled: every change is heard, and each purse chains up', async () => {
        const GAME = 'poker';
        await GameDetails.create({ guildId: G, gameName: GAME });
        const changes = await recordChanges(async () => {
            for (const user of ['A', 'B', 'C']) await s.credit(G, user, 150, 'admin'); // 200 each
            const { roundId } = await s.openRound(G, GAME);
            assert.ok((await s.placeBet(G, GAME, 'A', 'X', 100)).ok);
            assert.ok((await s.placeBet(G, GAME, 'B', 'X', 50)).ok);
            assert.ok((await s.placeBet(G, GAME, 'C', 'Y', 150)).ok);
            await s.settleRound(G, GAME, roundId, ['X'], ['Y']);
        });

        for (const user of ['A', 'B', 'C']) {
            const mine = changes.filter(change => change.userId === user);
            // the changes came one at a time here, so they arrive in order
            for (let i = 0; i < mine.length; i++) {
                assert.equal(mine[i].after - mine[i].before, mine[i].delta);
                assert.equal(mine[i].before, i === 0 ? 0 : mine[i - 1].after, `${user} change ${i}`);
            }
            assert.equal(mine.at(-1).after, await balance(user));
            const rows = await Ledger.countDocuments({ guildId: G, userId: user });
            assert.equal(mine.length, rows, `${user}: one call per ledger row`);
        }
        assert.deepEqual(changes.filter(c => c.userId === 'A').map(c => c.reason),
            ['welcome', 'admin', 'bet_place', 'bet_payout']);
        assert.deepEqual(changes.filter(c => c.userId === 'C').map(c => c.reason),
            ['welcome', 'admin', 'bet_place']);
        assert.deepEqual([await balance('A'), await balance('B'), await balance('C')], [300, 250, 50]);
    });

    test('every ledger row in this file has a balance, and the deltas add up to it', async () => {
        assert.equal(await Ledger.countDocuments({ balanceAfter: null }), 0);
        const wallets = await Wallet.find({ guildId: G }).lean();
        assert.ok(wallets.length > 0);
        for (const wallet of wallets) {
            const rows = await Ledger.find({ guildId: G, userId: wallet.userId }).lean();
            assert.equal(rows.reduce((sum, row) => sum + row.delta, 0), wallet.balance, wallet.userId);
            assert.ok(rows.some(row => row.balanceAfter === wallet.balance), wallet.userId);
        }
    });
});
