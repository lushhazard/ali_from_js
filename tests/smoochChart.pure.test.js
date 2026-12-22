// lib/smoochChart.js helpers that need no canvas (and must not load it)
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const c = require('../lib/smoochChart');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = new Date('2026-12-22T15:30:00Z');

describe('niceTicks', () => {
    test('an empty chart still runs 0 to 10', () => {
        assert.deepEqual(c.niceTicks(0), { max: 10, step: 2, ticks: [0, 2, 4, 6, 8, 10] });
    });

    test('rounds up to a 1, 2 or 5 step', () => {
        const { max, step, ticks } = c.niceTicks(2710);
        assert.equal(max, 3000);
        assert.ok([500, 1000].includes(step));
        assert.equal(ticks[0], 0);
        assert.equal(ticks.at(-1), 3000);
        for (const value of [7, 13, 99, 451, 12345, 999999]) {
            const result = c.niceTicks(value);
            assert.ok(result.max >= value, `${value}`);
            assert.match(String(result.step / 10 ** Math.floor(Math.log10(result.step))), /^[125]$/);
            assert.ok(result.ticks.length >= 4 && result.ticks.length <= 8, `${value}: ${result.ticks}`);
        }
    });
});

describe('timeTicks', () => {
    test('30 days: 4 to 8 ticks of a day or more, on UTC midnights', () => {
        const { unit, ticks } = c.timeTicks(new Date(NOW - 30 * DAY), NOW);
        assert.ok(['1d', '2d', '7d', '14d'].includes(unit), unit);
        assert.ok(ticks.length >= 4 && ticks.length <= 8, `${ticks.length}`);
        for (const tick of ticks) assert.equal(tick.getTime() % DAY, 0);
    });

    test('weeks start on a Monday', () => {
        const { unit, ticks } = c.timeTicks(new Date(NOW - 30 * DAY), NOW, 5);
        assert.equal(unit, '7d');
        for (const tick of ticks) assert.equal(tick.getUTCDay(), 1);
    });

    test('12 hours: hour ticks on the hour', () => {
        const { unit, ticks } = c.timeTicks(new Date(NOW - 12 * HOUR), NOW);
        assert.match(unit, /h$/);
        for (const tick of ticks) assert.equal(tick.getTime() % HOUR, 0);
    });

    test('a year: months on the first', () => {
        const { unit, ticks } = c.timeTicks(new Date(NOW - 365 * DAY), NOW);
        assert.match(unit, /mo$/);
        for (const tick of ticks) assert.deepEqual([tick.getUTCDate(), tick.getUTCHours()], [1, 0]);
    });

    test('decades: multi-year steps on January 1st', () => {
        const { unit, ticks } = c.timeTicks(new Date(NOW - 20 * 365.25 * DAY), NOW);
        assert.match(unit, /^\d+y$/);
        assert.ok(ticks.length >= 2 && ticks.length <= 6, `${ticks.length}`);
        for (const tick of ticks) assert.deepEqual([tick.getUTCMonth(), tick.getUTCDate()], [0, 1]);
        assert.equal(c.formatTime(ticks[0], unit), String(ticks[0].getUTCFullYear()));
    });

    test('never more ticks than asked for, even past the coarsest step', () => {
        for (const years of [8, 17, 20, 50, 1000]) {
            for (let target = 1; target <= 12; target++) {
                const { ticks } = c.timeTicks(new Date(NOW - years * 365.25 * DAY), NOW, target);
                assert.ok(ticks.length <= target, `${years} years / ${target}: ${ticks.length}`);
            }
        }
        assert.ok(c.timeTicks(new Date(NOW - 1000 * 365.25 * DAY), NOW, 0).ticks.length <= 1);
    });

    test('never more ticks than asked for, when a step allows it', () => {
        for (const days of [1, 7, 30, 90, 365]) {
            for (const target of [2, 3, 6, 12]) {
                assert.ok(c.timeTicks(new Date(NOW - days * DAY), NOW, target).ticks.length <= target, `${days}d / ${target}`);
            }
        }
    });
});

describe('formatAmount', () => {
    test('commas below ten thousand, k and M above', () => {
        assert.equal(c.formatAmount(0), '0');
        assert.equal(c.formatAmount(2500), '2,500');
        assert.equal(c.formatAmount(9999), '9,999');
        assert.equal(c.formatAmount(10000), '10k');
        assert.equal(c.formatAmount(12000), '12k');
        assert.equal(c.formatAmount(12500), '12.5k');
        assert.equal(c.formatAmount(1500000), '1.5M');
    });
});

describe('formatTime', () => {
    const date = new Date('2026-12-22T18:00:00Z');
    test('in UTC, shorter the coarser the step', () => {
        assert.equal(c.formatTime(date, '3h'), 'Dec 22 18:00');
        assert.equal(c.formatTime(date, '15min'), 'Dec 22 18:00');
        assert.equal(c.formatTime(date, '1d'), 'Dec 22');
        assert.equal(c.formatTime(date, '14d'), 'Dec 22');
        assert.equal(c.formatTime(date, '3mo'), 'Dec 2026');
        assert.equal(c.formatTime(date, '1y'), '2026');
    });
});

describe('cleanLabel', () => {
    test('strips emoji', () => {
        assert.equal(c.cleanLabel('🌸henriette🌸'), 'henriette');
        assert.equal(c.cleanLabel('👍🏽 thumbs'), 'thumbs');
        assert.equal(c.cleanLabel('👩‍👩‍👧 family'), 'family');
        assert.equal(c.cleanLabel('🇯🇵 ミニクラ'), 'ミニクラ');
    });

    test('cuts long names to 14 characters', () => {
        assert.equal(c.cleanLabel('a very long display name'), 'a very long d…');
        assert.equal([...c.cleanLabel('a very long display name')].length, 14);
        assert.equal(c.cleanLabel('fourteen chars'), 'fourteen chars');
    });

    test('nothing left gives an empty string', () => {
        assert.equal(c.cleanLabel('🌸🌸'), '');
        assert.equal(c.cleanLabel(null), '');
    });
});

describe('decimate', () => {
    const from = new Date(NOW - DAY);
    const series = count => Array.from({ length: count }, (_, i) => ({ t: new Date(from.getTime() + i * DAY / count), balance: 100 }));

    test('leaves short series alone', () => {
        const points = series(10);
        assert.equal(c.decimate(points, from, NOW, 100), points);
    });

    test('keeps a one-point spike and the last point', () => {
        const points = series(10000);
        points[4321] = { ...points[4321], balance: 9999 };
        points[6000] = { ...points[6000], balance: 1 };
        points.push({ t: NOW, balance: 55 });
        const kept = c.decimate(points, from, NOW, 100);
        assert.ok(kept.length <= 4 * 100);
        assert.ok(kept.some(p => p.balance === 9999));
        assert.ok(kept.some(p => p.balance === 1));
        assert.equal(kept.at(-1), points.at(-1));
        for (let i = 1; i < kept.length; i++) assert.ok(kept[i].t >= kept[i - 1].t);
    });
});

test('loading the chart helpers does not load canvas', () => {
    const loaded = Object.keys(require.cache).some(file => /[\\/]node_modules[\\/]canvas[\\/]/.test(file));
    assert.equal(loaded, false);
});

test('the palette and embed colour', () => {
    assert.equal(c.PALETTE.length, 8);
    assert.equal(c.EMBED_COLOUR, 0xE0457B);
});
