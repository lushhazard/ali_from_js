// /profile's sibling sections (game stats and records) against a real mongod
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const { getProfile } = require('../lib/profile');
const { credit, debit } = require('../lib/smooches');
const Wallet = require('../models/walletSchema');
const GameLog = require('../models/gameLogSchema');

const G1 = 'guild1'; // games
const G2 = 'guild2';
const G3 = 'guild3';
const U = 'user1';

function logGame(guildId, gameName, minutes, winners, losers, timestamp) {
    return GameLog.create({
        guildId,
        gameName,
        gameDuration: minutes * 60,
        winners: winners.map(id => ({ playerId: id, playerName: id })),
        losers: losers.map(id => ({ playerId: id, playerName: id })),
        timestamp,
    });
}

describe('profile: sibling sections', { skip: dbSkip }, () => {
    before(async () => {
        await connectTestDb('profile_extras');

        await logGame(G1, 'catan', 30, [U], ['v'], new Date('2026-12-01T20:00:00Z'));
        await logGame(G1, 'catan', 45, [U], ['v'], new Date('2026-12-02T20:00:00Z'));
        await logGame(G1, 'catan', 20, [U], ['v'], new Date('2026-12-03T20:00:00Z'));
        await logGame(G1, 'root', 90, ['v'], [U], new Date('2026-12-04T20:00:00Z'));
        await logGame(G2, 'catan', 600, [U], ['v'], new Date('2026-12-05T20:00:00Z')); // another server

        await credit(G1, U, 100, 'award', 'game1'); // 50 welcome + 100
        await debit(G1, U, 30, 'bet_place', 'round1');
    });
    after(() => disconnectTestDb());

    test('time at the tables and the last game, from this server\'s logs only', async () => {
        const { extras, failed } = await getProfile(G1, U);
        assert.deepEqual(failed, []);
        assert.deepEqual(extras, {
            totalSeconds: (30 + 45 + 20 + 90) * 60,
            lastPlayedAt: new Date('2026-12-04T20:00:00Z'),
            lastGameName: 'root',
        });
    });

    test('no logged games: no extras', async () => {
        assert.equal((await getProfile(G3, U)).extras, null);
    });

    test('records held, mapped to the embed\'s shape with the value formatted', async () => {
        const { records } = await getProfile(G1, U);
        assert.ok(records.length > 0);
        for (const record of records) assert.deepEqual(Object.keys(record).sort(), ['emoji', 'gameName', 'label', 'value']);
        assert.deepEqual(records.find(record => record.label === 'Longest winning streak'), {
            emoji: '🔥', label: 'Longest winning streak', value: '3 wins', gameName: 'catan',
        });
        // the streak is U's alone
        const other = await getProfile(G1, 'v');
        assert.equal(other.records.some(record => record.label === 'Longest winning streak' && record.gameName === 'catan'), false);
    });

    test('a failing sibling only drops its own section', async t => {
        t.mock.method(GameLog, 'find', () => { throw new Error('logs down'); });
        t.mock.method(console, 'error', () => {});
        const profile = await getProfile(G1, U);
        assert.deepEqual(profile.failed.sort(), ['extras', 'records']);
        assert.equal(profile.extras, null);
        assert.equal(profile.records, null);
        assert.equal(profile.wallet.balance, 120);
        assert.equal(profile.isEmpty, false);
    });
});
