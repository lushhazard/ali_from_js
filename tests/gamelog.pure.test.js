// buildGameLog: what a finished game's log holds (no database)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildGameLog } = require('../lib/gameLog');

const now = new Date('2026-12-20T21:04:00Z');
const base = {
    guildId: 'g1',
    gameName: 'catan',
    winners: ['a'],
    losers: ['b', 'bot'],
    playerNames: new Map([['a', 'Mira'], ['bot', 'Robo']]),
    botIds: new Set(['bot']),
    gameTimeSeconds: 3600,
    finishedBy: 'a',
    channelId: 'c1',
    roundId: 'r1',
    now,
};

test('a timed game records the timer, its start and who started it', () => {
    const startedAt = new Date(now.getTime() - 3600 * 1000);
    const log = buildGameLog({ ...base, durationSource: 'timer', startedAt, startedBy: 's' });
    assert.equal(log.durationSource, 'timer');
    assert.equal(log.startedAt, startedAt);
    assert.equal(log.startedBy, 's');
    assert.equal(log.finishedBy, 'a');
    assert.equal(log.channelId, 'c1');
    assert.equal(log.roundId, 'r1');
    assert.equal(log.gameDuration, 3600);
    assert.equal(log.timestamp, now);
    assert.equal(log.guildId, 'g1');
    assert.equal(log.gameName, 'catan');
});

test('a typed time while a timer ran is manual, but keeps the start', () => {
    const startedAt = new Date(now.getTime() - 7200 * 1000);
    const log = buildGameLog({ ...base, durationSource: 'manual', startedAt, startedBy: 's' });
    assert.equal(log.durationSource, 'manual');
    assert.equal(log.startedAt, startedAt);
});

test('a typed time with no timer has no start', () => {
    const log = buildGameLog({ ...base, durationSource: 'manual', startedAt: null, startedBy: null });
    assert.equal(log.startedAt, null);
    assert.equal(log.startedBy, null);
});

test('missing optional facts are null, not undefined', () => {
    const log = buildGameLog({ guildId: 'g1', gameName: 'go', winners: ['a'], losers: [], gameTimeSeconds: 60, durationSource: 'timer' });
    for (const key of ['startedAt', 'startedBy', 'finishedBy', 'channelId', 'roundId']) {
        assert.equal(log[key], null, key);
    }
    assert.ok(log.timestamp instanceof Date);
});

test('only ids in botIds are bots, and names fall back to Unknown', () => {
    const log = buildGameLog({ ...base, durationSource: 'timer' });
    assert.deepEqual(log.winners, [{ playerId: 'a', playerName: 'Mira', isBot: false }]);
    assert.deepEqual(log.losers, [
        { playerId: 'b', playerName: 'Unknown', isBot: false },
        { playerId: 'bot', playerName: 'Robo', isBot: true },
    ]);
});
