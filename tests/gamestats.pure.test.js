// A player's summary from their logs (no database)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarize } = require('../lib/gameStats');

let day = 0;
function log(gameName, minutes, winners, losers) {
    day++;
    const entry = playerId => ({ playerId, playerName: playerId });
    return {
        _id: `log${day}`,
        gameName,
        gameDuration: minutes * 60,
        winners: winners.map(entry),
        losers: losers.map(entry),
        timestamp: new Date(Date.UTC(2026, 0, day)),
    };
}

test('no games: zeros and nulls', () => {
    assert.deepEqual(summarize([], 'u'), {
        gamesPlayed: 0,
        gamesWon: 0,
        winRate: null,
        totalSeconds: 0,
        currentStreak: 0,
        bestStreak: 0,
        longestGame: null,
        favouriteGame: null,
        bestGame: null,
        lastPlayedAt: null,
        lastGameName: null,
        perGame: [],
    });
});

test('counts, win rate, time at the table and the longest game', () => {
    const logs = [
        log('catan', 30, ['u'], ['v']),
        log('chess', 26 * 60, ['v'], ['u']), // over 24 h still counts: it's the player's own fact
        log('catan', 60, ['u', 'v'], []),
        log('catan', 10, ['v'], ['w']), // not the user's game
    ];
    const summary = summarize(logs, 'u');
    assert.equal(summary.gamesPlayed, 3);
    assert.equal(summary.gamesWon, 2);
    assert.equal(summary.winRate, 2 / 3);
    assert.equal(summary.totalSeconds, (30 + 26 * 60 + 60) * 60);
    assert.deepEqual(summary.longestGame, { gameName: 'chess', seconds: 26 * 3600, at: logs[1].timestamp });
    assert.equal(summary.lastPlayedAt, logs[2].timestamp);
    assert.equal(summary.lastGameName, 'catan');
    assert.deepEqual(summary.perGame, [{ gameName: 'catan', played: 2, won: 2 }, { gameName: 'chess', played: 1, won: 0 }]);
});

test('streaks run across every game in the server', () => {
    const logs = [
        log('catan', 30, ['u'], ['v']),
        log('chess', 30, ['u'], ['v']),
        log('go', 30, ['u'], ['v']),
        log('catan', 30, ['v'], ['u']),
        log('chess', 30, ['u'], ['v']),
    ];
    const summary = summarize(logs, 'u');
    assert.deepEqual([summary.bestStreak, summary.currentStreak], [3, 1]);
});

test('the favourite game ties go to the most recently played; the best game needs a win', () => {
    const logs = [
        log('catan', 30, ['v'], ['u']),
        log('chess', 30, ['v'], ['u']),
        log('chess', 30, ['v'], ['u']),
        log('catan', 30, ['v'], ['u']),
    ];
    let summary = summarize(logs, 'u');
    assert.deepEqual(summary.favouriteGame, { gameName: 'catan', played: 2 });
    assert.equal(summary.bestGame, null);

    summary = summarize([...logs, log('go', 30, ['u'], ['v'])], 'u');
    assert.deepEqual(summary.bestGame, { gameName: 'go', won: 1, played: 1 });
    assert.deepEqual(summary.favouriteGame, { gameName: 'catan', played: 2 });
});
