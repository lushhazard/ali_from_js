// lib/smoochHistory.js helpers that need no database
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../lib/smoochHistory');

const row = (id, delta, balanceAfter = null) => ({ _id: id, delta, balanceAfter });

describe('fillBalances', () => {
    test('an empty list fills nothing', () => {
        assert.deepEqual(h.fillBalances([]), []);
    });

    test('runs the deltas from 0 when no row has a balance', () => {
        assert.deepEqual(h.fillBalances([row('a', 50), row('b', -10), row('c', 30)]), [
            { _id: 'a', balanceAfter: 50 },
            { _id: 'b', balanceAfter: 40 },
            { _id: 'c', balanceAfter: 70 },
        ]);
    });

    test('a known balance resets the running total', () => {
        // the known 100 says a row was lost before it; the rows after it follow the 100
        assert.deepEqual(h.fillBalances([row('a', 50), row('b', 10, 100), row('c', -20), row('d', 5)]), [
            { _id: 'a', balanceAfter: 50 },
            { _id: 'c', balanceAfter: 80 },
            { _id: 'd', balanceAfter: 85 },
        ]);
    });

    test('rows that are all filled already give nothing to do', () => {
        assert.deepEqual(h.fillBalances([row('a', 50, 50), row('b', 10, 60)]), []);
    });
});

const NOW = new Date('2026-12-22T12:00:00Z');
const daysAgo = days => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
const ledgerRow = (t, delta, balanceAfter = null, reason = 'award') => ({ timestamp: t, delta, balanceAfter, reason });

describe('periodRange', () => {
    test('counts each period back from now', () => {
        for (const [period, days] of [['7d', 7], ['30d', 30], ['90d', 90], ['365d', 365]]) {
            const { from, to } = h.periodRange(period, NOW);
            assert.equal(to.getTime(), NOW.getTime());
            assert.equal(from.getTime(), daysAgo(days).getTime(), period);
        }
    });

    test('all starts at the earliest row', () => {
        const { from, to } = h.periodRange('all', NOW, daysAgo(400));
        assert.deepEqual([from, to], [daysAgo(400), NOW]);
    });

    test('a range under a minute is widened to an hour', () => {
        const { from } = h.periodRange('all', NOW, new Date(NOW.getTime() - 30 * 1000));
        assert.equal(NOW - from, 60 * 60 * 1000);
        assert.equal(NOW - h.periodRange('all', NOW, null).from, 60 * 60 * 1000);
    });

    test('refuses an unknown period', () => {
        assert.throws(() => h.periodRange('2w', NOW));
    });
});

describe('buildSeries', () => {
    const from = daysAgo(30);

    test('with a start balance: from the start, one point per row, then on to the end', () => {
        const rows = [ledgerRow(daysAgo(20), 10, 110), ledgerRow(daysAgo(10), -30, 80)];
        assert.deepEqual(h.buildSeries(100, rows, from, NOW), [
            { t: from, balance: 100 },
            { t: daysAgo(20), balance: 110 },
            { t: daysAgo(10), balance: 80 },
            { t: NOW, balance: 80 },
        ]);
    });

    test('without a start balance it starts at the first row', () => {
        const rows = [ledgerRow(daysAgo(5), 50, 50, 'welcome')];
        assert.deepEqual(h.buildSeries(null, rows, from, NOW), [
            { t: daysAgo(5), balance: 50 },
            { t: NOW, balance: 50 },
        ]);
    });

    test('rows without balanceAfter follow on from the previous point', () => {
        const rows = [ledgerRow(daysAgo(20), 10), ledgerRow(daysAgo(10), -30)];
        assert.deepEqual(h.buildSeries(100, rows, from, NOW).map(p => p.balance), [100, 110, 80, 80]);
        assert.deepEqual(h.buildSeries(null, [ledgerRow(daysAgo(5), 50), ledgerRow(daysAgo(4), 5)], from, NOW)
            .map(p => p.balance), [50, 55, 55]);
    });

    test('no rows: a flat line with a start balance, nothing without', () => {
        assert.deepEqual(h.buildSeries(40, [], from, NOW), [{ t: from, balance: 40 }, { t: NOW, balance: 40 }]);
        assert.deepEqual(h.buildSeries(null, [], from, NOW), []);
    });
});

describe('summarize', () => {
    test('start, now, change, high and low', () => {
        const points = [100, 140, 20, 80].map((balance, i) => ({ t: daysAgo(10 - i), balance }));
        assert.deepEqual(h.summarize(points), { start: 100, now: 80, change: -20, high: 140, low: 20 });
    });

    test('nothing to summarize', () => {
        assert.equal(h.summarize([]), null);
    });
});

describe('sumByReason', () => {
    test('groups awards as games and every bet reason as bets', () => {
        const rows = [
            ledgerRow(NOW, 50, null, 'welcome'),
            ledgerRow(NOW, 20, null, 'award'),
            ledgerRow(NOW, 15, null, 'award'),
            ledgerRow(NOW, -40, null, 'bet_place'),
            ledgerRow(NOW, 30, null, 'bet_payout'),
            ledgerRow(NOW, 5, null, 'bet_refund'),
            ledgerRow(NOW, 10, null, 'admin'),
        ];
        assert.deepEqual(h.sumByReason(rows), { games: 35, bets: -5, welcome: 50, admin: 10 });
    });

    test('no rows', () => {
        assert.deepEqual(h.sumByReason([]), { games: 0, bets: 0, welcome: 0, admin: 0 });
    });
});
