// renderBalanceChart draws real PNGs. Needs a built canvas: skipped without one, except on CI.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

let canvasSkip = false;
try {
    require('canvas');
} catch (error) {
    if (process.env.CI) throw error;
    canvasSkip = 'canvas is not built (npm rebuild canvas)';
}

const { renderBalanceChart } = require('../lib/smoochChart');

const DAY = 24 * 60 * 60 * 1000;
const to = new Date('2026-12-22T15:30:00Z');
const from = new Date(to - 30 * DAY);

// width and height from the PNG's IHDR chunk
function pngSize(buffer) {
    assert.deepEqual([...buffer.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    return [buffer.readUInt32BE(16), buffer.readUInt32BE(20)];
}

function timed(options) {
    const started = Date.now();
    const buffer = renderBalanceChart(options);
    assert.ok(Date.now() - started < 2000, 'renders in under 2 s');
    return buffer;
}

describe('renderBalanceChart', { skip: canvasSkip }, () => {
    test('no series: an empty chart', () => {
        assert.deepEqual(pngSize(timed({ series: [], from, to })), [1000, 560]);
    });

    test('one series with one point', () => {
        const series = [{ label: 'newbie', points: [{ t: to, balance: 50 }] }];
        assert.deepEqual(pngSize(timed({ series, from, to })), [1000, 560]);
        assert.deepEqual(pngSize(timed({ series, from, to, compact: true })), [800, 300]);
    });

    test('8 series of 500 points each, with odd names', () => {
        const series = Array.from({ length: 8 }, (_, s) => ({
            label: s === 0 ? '🌸 ミニクラ minikla with a long name' : `player ${s}`,
            points: Array.from({ length: 500 }, (_, i) => ({
                t: new Date(from.getTime() + i * 30 * DAY / 500),
                balance: Math.round(1000 + 800 * Math.sin(i / 20 + s)),
            })),
        }));
        assert.deepEqual(pngSize(timed({ series, from, to })), [1000, 560]);
    });

    // these used to hang: the x-tick loop never ended once even yearly ticks didn't fit
    test('20 and 50 years, with a legend and compact', () => {
        for (const years of [20, 50]) {
            const start = new Date(to - years * 365.25 * DAY);
            const series = Array.from({ length: 8 }, (_, s) => ({
                label: `vikingthedev${s}`,
                points: [{ t: start, balance: 50 }, { t: to, balance: 3000 + s }],
            }));
            assert.deepEqual(pngSize(timed({ series, from: start, to })), [1000, 560]);
            assert.deepEqual(pngSize(timed({ series: series.slice(0, 1), from: start, to, compact: true })), [800, 300]);
        }
    });

    test('a series of 200 000 points', () => {
        const points = Array.from({ length: 200000 }, (_, i) => ({
            t: new Date(from.getTime() + i * 30 * DAY / 200000),
            balance: i % 1000,
        }));
        assert.deepEqual(pngSize(timed({ series: [{ label: 'busy', points }], from, to })), [1000, 560]);
    });

    test('a tiny range and huge balances', () => {
        const series = [{ label: 'whale', points: [{ t: new Date(to - 1000), balance: 123456789 }, { t: to, balance: 123456789 }] }];
        assert.deepEqual(pngSize(timed({ series, from: new Date(to - 60 * 60 * 1000), to })), [1000, 560]);
    });
});
