// lib/smooches.js helpers that need no database
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const s = require('../lib/smooches');

const log = (minutes, players) => ({
    gameDuration: minutes * 60,
    winners: [{ playerId: 'w' }],
    losers: Array.from({ length: players - 1 }, (_, i) => ({ playerId: `l${i}` })),
});

describe('computeAutoRange', () => {
    test('matches the table in the design', () => {
        const cases = [
            [15, 2, 5, 10],
            [30, 2, 10, 20],
            [45, 4, 23, 46],
            [90, 4, 45, 90],
            [150, 6, 80, 160],
        ];
        for (const [minutes, players, min, max] of cases) {
            const range = s.computeAutoRange([log(minutes, players)]);
            assert.deepEqual([range.min, range.max], [min, max], `${minutes} min, ${players} players`);
        }
    });

    test('clamps very short and very long games', () => {
        assert.deepEqual(s.computeAutoRange([log(1, 2)]).min, 5);
        assert.deepEqual(s.computeAutoRange([log(1000, 20)]).min, 80);
    });

    test('a game with no history gets the 30-minute, 2-player default', () => {
        assert.deepEqual(s.computeAutoRange([]), { min: 10, max: 20, sampleSize: 0 });
    });

    test('uses the median, so one bogus duration does not inflate the range', () => {
        const range = s.computeAutoRange([log(30, 2), log(30, 2), log(600, 2)]);
        assert.deepEqual([range.min, range.max, range.sampleSize], [10, 20, 3]);
    });
});

describe('rollAward', () => {
    test('winners roll the full range, losers a quarter of their roll (at least 1)', () => {
        for (let i = 0; i < 2000; i++) {
            const won = s.rollAward({ min: 10, max: 20 }, true);
            const lost = s.rollAward({ min: 10, max: 20 }, false);
            assert.ok(Number.isInteger(won) && won >= 10 && won <= 20, `winner got ${won}`);
            assert.ok(Number.isInteger(lost) && lost >= 2 && lost <= 5, `loser got ${lost}`);
        }
    });

    test('fixed and disabled ranges', () => {
        assert.equal(s.rollAward({ min: 5, max: 5 }, true), 5);
        assert.equal(s.rollAward({ min: 5, max: 5 }, false), 1);
        assert.equal(s.rollAward({ min: 0, max: 0 }, true), 0);
        assert.equal(s.rollAward({ min: 0, max: 0 }, false), 0);
    });
});

describe('formatting', () => {
    test('amounts and ranges', () => {
        assert.equal(s.formatSmooches(120), '120 S');
        assert.equal(s.formatRange({ min: 23, max: 46 }), '23–46 S');
        assert.equal(s.formatRange({ min: 5, max: 5 }), '5 S');
    });

    test('where a range comes from', () => {
        assert.equal(s.describeRange({ min: 5, max: 5, source: 'override' }), '5 S (set by the house)');
        assert.equal(s.describeRange({ min: 10, max: 20, source: 'auto', sampleSize: 1 }), '10–20 S (auto, from 1 game)');
        assert.equal(s.describeRange({ min: 10, max: 20, source: 'auto', sampleSize: 12 }), '10–20 S (auto, from 12 games)');
        assert.equal(s.describeRange({ min: 10, max: 20, source: 'default' }), "10–20 S (until I've seen a game played)");
        assert.equal(s.describeRange({ min: 0, max: 0, source: 'override' }), 'none, this game pays no Smooches');
    });
});

describe('splitPot', () => {
    const bet = (bettorId, amount, pickId) => ({ _id: bettorId, bettorId, amount, pickId });
    const outcome = results => results.map(r => [r.bet.bettorId, r.status, r.payout]);
    const A = bet('A', 100, 'X');
    const B = bet('B', 50, 'X');
    const C = bet('C', 150, 'Y');

    test('the worked example: winners split the pot by stake', () => {
        assert.deepEqual(outcome(s.splitPot([A, B, C], ['X'], ['X', 'Y'])),
            [['A', 'won', 200], ['B', 'won', 100], ['C', 'lost', 0]]);
    });

    test('a shared win hands everyone their stake back', () => {
        assert.deepEqual(outcome(s.splitPot([A, B, C], ['X', 'Y'], ['X', 'Y'])),
            [['A', 'won', 100], ['B', 'won', 50], ['C', 'won', 150]]);
    });

    test('nobody backed a winner: everything is refunded', () => {
        assert.deepEqual(outcome(s.splitPot([A, B, C], ['Z'], ['X', 'Y', 'Z'])),
            [['A', 'refunded', 100], ['B', 'refunded', 50], ['C', 'refunded', 150]]);
        // "no winners" (Ali was picked) works the same way
        assert.deepEqual(outcome(s.splitPot([A, C], [], ['X', 'Y'])),
            [['A', 'refunded', 100], ['C', 'refunded', 150]]);
    });

    test("a bet on someone who didn't play is refunded and left out of the pot", () => {
        assert.deepEqual(outcome(s.splitPot([A, B, C], ['X'], ['X'])),
            [['A', 'won', 100], ['B', 'won', 50], ['C', 'refunded', 150]]);
    });

    test('rounding dust goes to the biggest winning stake, the earliest on a tie', () => {
        const dust = s.splitPot([bet('D', 1, 'X'), bet('E', 1, 'X'), bet('F', 1, 'X'), bet('G', 1, 'Y')], ['X'], ['X', 'Y']);
        assert.deepEqual(outcome(dust), [['D', 'won', 2], ['E', 'won', 1], ['F', 'won', 1], ['G', 'lost', 0]]);
        const tie = s.splitPot([bet('H', 3, 'X'), bet('I', 3, 'X'), bet('J', 1, 'Y')], ['X'], ['X', 'Y']);
        assert.deepEqual(outcome(tie), [['H', 'won', 4], ['I', 'won', 3], ['J', 'lost', 0]]);
    });

    test('the whole pot is always paid out', () => {
        for (let round = 0; round < 200; round++) {
            const bets = Array.from({ length: 1 + (round % 7) }, (_, i) =>
                bet(`b${i}`, 1 + ((round * 31 + i * 17) % 97), ['X', 'Y', 'Z'][(round + i) % 3]));
            const results = s.splitPot(bets, ['X'], ['X', 'Y', 'Z']);
            const staked = bets.reduce((sum, b) => sum + b.amount, 0);
            const paid = results.reduce((sum, r) => sum + r.payout, 0);
            assert.equal(paid, staked, `round ${round}`);
            for (const r of results) assert.ok(Number.isInteger(r.payout) && r.payout >= 0);
        }
    });

    test('no bets, no payouts', () => {
        assert.deepEqual(s.splitPot([], ['X'], ['X']), []);
    });
});
