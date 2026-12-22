// lib/smoochHistory.js helpers that need no database
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../lib/smoochHistory');

const T0 = Date.UTC(2026, 0, 1);
// one ledger row, minutes after T0
const row = (id, delta, balanceAfter = null, minutes = 0) =>
    ({ _id: id, delta, balanceAfter, timestamp: new Date(T0 + minutes * 60000) });

describe('fillBalances', () => {
    test('an empty list fills nothing', () => {
        assert.deepEqual(h.fillBalances([]), { filled: [], gaps: [], end: 0 });
    });

    test('runs the deltas from 0 when no row has a balance', () => {
        assert.deepEqual(h.fillBalances([row('a', 50, null, 0), row('b', -10, null, 1), row('c', 30, null, 2)]), {
            filled: [{ _id: 'a', balanceAfter: 50 }, { _id: 'b', balanceAfter: 40 }, { _id: 'c', balanceAfter: 70 }],
            gaps: [],
            end: 70,
        });
    });

    test('old rows are anchored backwards from the next known balance, and the gap is reported', () => {
        // b knows it left 100, so it was applied to 90: a left 90 and started from 40, not 0
        const result = h.fillBalances([row('a', 50, null, 0), row('b', 10, 100, 1), row('c', -20, null, 2), row('d', 5, null, 3)]);
        assert.deepEqual(result.filled.sort((x, y) => x._id.localeCompare(y._id)), [
            { _id: 'a', balanceAfter: 90 },
            { _id: 'c', balanceAfter: 80 },
            { _id: 'd', balanceAfter: 85 },
        ]);
        assert.deepEqual(result.gaps, [{ at: new Date(T0), amount: 40 }]);
        assert.equal(result.end, 85);
    });

    test('old rows that lead into a known row exactly have no gap', () => {
        const result = h.fillBalances([row('a', 50, null, 0), row('b', 5, null, 1), row('c', 10, 65, 2)]);
        assert.deepEqual(result.gaps, []);
        assert.deepEqual(result.filled.map(f => f.balanceAfter).sort(), [50, 55]);
    });

    test('rows that are all filled already give nothing to do', () => {
        assert.deepEqual(h.fillBalances([row('a', 50, 50, 0), row('b', 10, 60, 1)]), { filled: [], gaps: [], end: 60 });
    });

    test('a gap between two known rows is reported', () => {
        assert.deepEqual(h.fillBalances([row('a', 50, 50, 0), row('b', 10, 80, 1)]).gaps, [{ at: new Date(T0 + 60000), amount: 20 }]);
    });

    test('a purse whose first known row did not start from 0', () => {
        assert.deepEqual(h.fillBalances([row('a', 10, 60, 0)]).gaps, [{ at: new Date(T0), amount: 50 }]);
    });

    test('rows of a burst stored out of order are not a gap', () => {
        const rows = [row('a', 50, 50, 0), row('b', 1, 51, 1), row('c', 1, 53, 1), row('d', 1, 52, 1)];
        rows[3].timestamp = new Date(rows[3].timestamp.getTime() + 1);
        assert.deepEqual(h.fillBalances(rows), { filled: [], gaps: [], end: 53 });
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

    test('balances from lost rows never go below 0', () => {
        // the welcome row was lost, so the old rows add up to less than nothing
        const rows = [ledgerRow(daysAgo(20), -40), ledgerRow(daysAgo(10), 30)];
        assert.deepEqual(h.buildSeries(0, rows, from, NOW).map(p => p.balance), [0, 0, 0, 0]);
        assert.deepEqual(h.buildSeries(-5, [], from, NOW).map(p => p.balance), [0, 0]);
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

    test('counts the change from the balance before the period', () => {
        const points = [{ t: daysAgo(5), balance: 50 }, { t: NOW, balance: 62 }];
        // a purse that opened inside the period counts from 0, so its welcome purse is part of the change
        assert.deepEqual(h.summarize(points, null), { start: 0, now: 62, change: 62, high: 62, low: 50 });
        assert.equal(h.summarize(points, 40).change, 22);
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

// rows of concurrent changes, ms apart: [msAfterNow, delta, balanceAfter]
const burst = entries => entries.map(([ms, delta, balanceAfter], i) =>
    ({ _id: `r${i}`, timestamp: new Date(NOW.getTime() + ms), delta, balanceAfter, reason: 'award' }));

describe('orderRows', () => {
    test('puts rows of a burst back into the order they were applied in', () => {
        // applied 51, 52, 53, but the ledger stored 52 first
        const rows = burst([[0, 1, 52], [0, 1, 51], [1, 1, 53]]);
        assert.deepEqual(h.orderRows(rows, 50).map(r => r.balanceAfter), [51, 52, 53]);
    });

    test('two rows applied to the same balance: the one the chain goes on from comes first', () => {
        // applied +50 (100 to 150), -50 (150 to 100), +20 (100 to 120); stored +20, +50, -50
        const rows = burst([[0, 20, 120], [0, 50, 150], [1, -50, 100]]);
        assert.deepEqual(h.orderRows(rows, 100).map(r => r.delta), [50, -50, 20]);
        // the same burst after a row that brought the purse to 100
        const purse = [...burst([[-60000, 100, 100]]), ...rows];
        assert.deepEqual(h.fillBalances(purse), { filled: [], gaps: [], end: 120 });
        assert.deepEqual(h.buildSeries(100, rows, daysAgo(1), new Date(NOW.getTime() + 1000)).map(p => p.balance),
            [100, 150, 100, 120, 120]);
    });

    test('leaves rows in order when they already chain', () => {
        const rows = burst([[0, 50, 50], [5, -10, 40], [9, 30, 70]]);
        assert.deepEqual(h.orderRows(rows, 0).map(r => r._id), ['r0', 'r1', 'r2']);
    });

    test('rows far apart are never swapped', () => {
        const rows = burst([[0, 1, 52], [60000, 1, 51]]);
        assert.deepEqual(h.orderRows(rows, 50).map(r => r.balanceAfter), [52, 51]);
    });

    test('after a lost row the run starts at its own chain head', () => {
        // the balance before was 50 by the ledger, but the run starts from 60
        const rows = burst([[0, 1, 62], [0, 1, 61], [1, 1, 63]]);
        assert.deepEqual(h.orderRows(rows, 50).map(r => r.balanceAfter), [61, 62, 63]);
    });

    test('runs with old rows keep their order', () => {
        const rows = burst([[0, 1, null], [0, 1, 51], [1, 1, null]]);
        assert.deepEqual(h.orderRows(rows, 49).map(r => r._id), ['r0', 'r1', 'r2']);
    });
});

describe('lastBalance', () => {
    test('a burst ending out of order still ends at the true balance', () => {
        const rows = burst([[60000, 1, 51], [60000, 1, 53], [60001, 1, 52]]);
        assert.equal(h.lastBalance(rows), 53);
    });

    test('falls back to the latest row when the end is unclear', () => {
        // +5 and -5 from 100: 100 and 105 are both balances some row was applied to
        const rows = burst([[0, 5, 105], [0, -5, 100]]);
        assert.equal(h.lastBalance(rows), 100);
        assert.equal(h.lastBalance([]), null);
    });
});

describe('buildSeries with bursts and a live balance', () => {
    test('a burst is drawn in applied order, with time never going backwards', () => {
        // applied 51, 52, 53; stored with 52's timestamp first
        const rows = burst([[1, 1, 52], [2, 1, 51], [3, 1, 53]]);
        const points = h.buildSeries(50, rows, daysAgo(1), new Date(NOW.getTime() + 1000));
        assert.deepEqual(points.map(p => p.balance), [50, 51, 52, 53, 53]);
        for (let i = 1; i < points.length; i++) assert.ok(points[i].t >= points[i - 1].t);
    });

    test('the live wallet balance is the last point', () => {
        const rows = [ledgerRow(daysAgo(2), 10, 110)];
        assert.deepEqual(h.buildSeries(100, rows, daysAgo(30), NOW, 111).map(p => p.balance), [100, 110, 111]);
    });
});
