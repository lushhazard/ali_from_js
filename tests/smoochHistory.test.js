// lib/smoochHistory.js reads against a real mongod (see tests/helpers/db.js)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const h = require('../lib/smoochHistory');
const Wallet = require('../models/walletSchema');
const Ledger = require('../models/smoochLedgerSchema');

const G = 'guild1';
const NOW = new Date('2026-12-22T12:00:00Z');
const daysAgo = days => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
const range30 = h.periodRange('30d', NOW);

// writes a user's wallet and ledger: entries are [daysAgo, delta, reason]. withBalances: false
// leaves balanceAfter out, like rows from before smooch graphs.
async function seedUser(userId, entries, { withBalances = true, guildId = G } = {}) {
    let balance = 0;
    const rows = entries.map(([days, delta, reason = 'award']) => {
        balance += delta;
        return {
            guildId, userId, delta, reason,
            balanceAfter: withBalances ? balance : null,
            timestamp: daysAgo(days),
        };
    });
    await Ledger.create(rows);
    await Wallet.create({ guildId, userId, balance });
    return balance;
}

const HISTORY = [[60, 50, 'welcome'], [45, 20], [40, -10, 'bet_place'], [20, 30], [5, -15, 'bet_place'], [1, 25]];

describe('smoochHistory', { skip: dbSkip }, () => {
    before(async () => {
        await connectTestDb('history');
        await seedUser('old', HISTORY);
        await seedUser('legacy', HISTORY, { withBalances: false });
        await seedUser('newbie', [[10, 50, 'welcome'], [3, 12]]);
        await Wallet.create({ guildId: G, userId: 'broke', balance: 0 });
        await seedUser('elsewhere', [[90, 50, 'welcome']], { guildId: 'guild2' });
    });
    after(() => disconnectTestDb());

    test('a 30-day series starts at the balance on day 30 and ends at the wallet', async () => {
        const [series] = await h.getBalanceSeries(G, ['old'], range30);
        assert.equal(series.userId, 'old');
        assert.deepEqual(series.points.map(p => p.balance), [60, 90, 75, 100, 100]);
        assert.equal(series.points[0].t.getTime(), range30.from.getTime());
        assert.equal(series.points.at(-1).t.getTime(), NOW.getTime());
        assert.equal(series.points.at(-1).balance, (await Wallet.findOne({ guildId: G, userId: 'old' })).balance);
        assert.deepEqual(h.sumByReason(series.rows), { games: 55, bets: -15, welcome: 0, admin: 0 });
    });

    test('someone who arrived mid-period starts at their first row', async () => {
        const [series] = await h.getBalanceSeries(G, ['newbie'], range30);
        assert.deepEqual(series.points.map(p => p.balance), [50, 62, 62]);
        assert.equal(series.points[0].t.getTime(), daysAgo(10).getTime());
    });

    test('rows without balanceAfter give the same series', async () => {
        const [old, legacy] = await h.getBalanceSeries(G, ['old', 'legacy'], range30);
        assert.deepEqual(legacy.points, old.points);
        assert.equal(await h.balanceBefore(G, 'legacy', range30.from), 60);
    });

    test('users with nothing to draw are dropped, the rest keep their order', async () => {
        const series = await h.getBalanceSeries(G, ['newbie', 'nobody', 'old'], range30);
        assert.deepEqual(series.map(s => s.userId), ['newbie', 'old']);
        assert.deepEqual(await h.getBalanceSeries(G, ['elsewhere'], range30), []);
    });

    test('a quiet period is a flat line at the balance', async () => {
        const quiet = { from: daysAgo(30), to: daysAgo(25) };
        const [series] = await h.getBalanceSeries(G, ['old'], quiet);
        assert.deepEqual(series.points.map(p => p.balance), [60, 60]);
        assert.deepEqual(series.rows, []);
    });

    test('balanceBefore is null before the first row', async () => {
        assert.equal(await h.balanceBefore(G, 'newbie', daysAgo(30)), null);
    });

    test('earliestRow finds the first row among the users given', async () => {
        assert.equal((await h.earliestRow(G, ['newbie'])).getTime(), daysAgo(10).getTime());
        assert.equal((await h.earliestRow(G, ['newbie', 'old'])).getTime(), daysAgo(60).getTime());
        assert.equal(await h.earliestRow(G, ['nobody']), null);
    });

    test('topWallets lists the richest first and skips empty purses', async () => {
        const top = await h.topWallets(G);
        assert.deepEqual(top.map(w => [w.userId, w.balance]), [['legacy', 100], ['old', 100], ['newbie', 62]]);
        assert.deepEqual((await h.topWallets(G, 1)).map(w => w.userId), ['legacy']);
    });

    test('hasWallet looks without creating one', async () => {
        assert.equal(await h.hasWallet(G, 'old'), true);
        assert.equal(await h.hasWallet(G, 'broke'), true);
        assert.equal(await h.hasWallet(G, 'nobody'), false);
        assert.equal(await Wallet.countDocuments({ userId: 'nobody' }), 0);
    });
});
