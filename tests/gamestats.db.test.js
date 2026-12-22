// getPlayerSummary against a real mongod (see tests/helpers/db.js)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const { getPlayerSummary } = require('../lib/gameStats');
const GameLog = require('../models/gameLogSchema');

function logGame(guildId, gameName, minutes, winners, losers, extra = {}) {
    return GameLog.create({
        guildId,
        gameName,
        gameDuration: minutes * 60,
        winners: winners.map(id => ({ playerId: id, playerName: id })),
        losers: losers.map(id => ({ playerId: id, playerName: id })),
        ...extra,
    });
}

describe('gamestats: database', { skip: dbSkip }, () => {
    before(() => connectTestDb('gamestats'));
    after(() => disconnectTestDb());

    test('only this server\'s games count, and voided ones are left out', async () => {
        await logGame('g1', 'catan', 30, ['u'], ['v'], { timestamp: new Date('2026-01-01') });
        await logGame('g1', 'catan', 40, ['v'], ['u'], { timestamp: new Date('2026-01-02') });
        await logGame('g1', 'catan', 600, ['u'], ['v'], { timestamp: new Date('2026-01-03'), voidedAt: new Date() });
        await logGame('g2', 'catan', 90, ['u'], ['v'], { timestamp: new Date('2026-01-04') });
        await logGame('g1', 'chess', 20, ['v'], ['w'], { timestamp: new Date('2026-01-05') });

        const summary = await getPlayerSummary('g1', 'u');
        assert.deepEqual([summary.gamesPlayed, summary.gamesWon, summary.totalSeconds], [2, 1, 70 * 60]);
        assert.equal(summary.longestGame.seconds, 40 * 60);
        assert.deepEqual([summary.bestStreak, summary.currentStreak], [1, 0]);
        assert.deepEqual(summary.perGame, [{ gameName: 'catan', played: 2, won: 1 }]);

        assert.equal((await getPlayerSummary('g1', 'nobody')).gamesPlayed, 0);
    });
});
