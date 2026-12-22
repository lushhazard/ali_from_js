// /profile's purse graph. Drawing needs a built canvas: those tests skip without one, except on CI.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { renderProfileChart } = require('../lib/profile');
const smoochChart = require('../lib/smoochChart');

let canvasSkip = false;
try {
    require('canvas');
} catch (error) {
    if (process.env.CI) throw error;
    canvasSkip = 'canvas is not built (npm rebuild canvas)';
}

const DAY = 24 * 60 * 60 * 1000;
const to = new Date('2026-12-22T15:30:00Z');
const from = new Date(to - 30 * DAY);
const history = {
    from,
    to,
    points: [
        { t: from, balance: 120 },
        { t: new Date(to - 20 * DAY), balance: 220 },
        { t: new Date(to - 5 * DAY), balance: 90 },
        { t: to, balance: 90 },
    ],
};

describe('profile: the purse graph', () => {
    test('no history: no graph, and canvas is never needed', () => {
        assert.equal(renderProfileChart(null, 'Henriette'), null);
        assert.equal(renderProfileChart({ from, to, points: [] }, 'Henriette'), null);
    });

    test('a chart that throws only costs the image', t => {
        t.mock.method(smoochChart, 'renderBalanceChart', () => { throw new Error('no fonts'); });
        const logged = t.mock.method(console, 'error', () => {});
        assert.equal(renderProfileChart(history, 'Henriette'), null);
        assert.match(String(logged.mock.calls[0].arguments[0]), /could not draw the purse graph for Henriette/);
    });

    test('draws one compact line with the member\'s points', t => {
        const drawn = t.mock.method(smoochChart, 'renderBalanceChart', () => Buffer.from('png'));
        assert.deepEqual(renderProfileChart(history, 'Henriette'), Buffer.from('png'));
        assert.deepEqual(drawn.mock.calls[0].arguments[0], {
            series: [{ label: 'Henriette', points: history.points }],
            from,
            to,
            compact: true,
        });
    });

    test('a real PNG', { skip: canvasSkip }, () => {
        const buffer = renderProfileChart(history, 'Henriette');
        assert.deepEqual([...buffer.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
        assert.deepEqual([buffer.readUInt32BE(16), buffer.readUInt32BE(20)], [800, 300]);
    });
});
