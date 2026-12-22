// /profile's sibling sections (game stats, records, milestones, purse history) against a real mongod
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const { getProfile, loadHistory, HISTORY_DAYS } = require('../lib/profile');
const { credit, debit } = require('../lib/smooches');
const Wallet = require('../models/walletSchema');
const GameLog = require('../models/gameLogSchema');
const GuildConfig = require('../models/guildConfigSchema');
const MilestoneReached = require('../models/milestoneReachedSchema');
const SmoochLedger = require('../models/smoochLedgerSchema');

const G1 = 'guild1'; // games and Ali's default milestones
const G2 = 'guild2'; // milestones switched off
const G3 = 'guild3'; // a milestone the welcome purse reaches
const U = 'user1';
const DAY = 24 * 60 * 60 * 1000;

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

        // catan: six games, past the records' warm-up. root: played once, still warming up.
        await logGame(G1, 'catan', 30, ['v'], [U], new Date('2026-12-01T20:00:00Z'));
        await logGame(G1, 'catan', 45, [U], ['v'], new Date('2026-12-02T20:00:00Z'));
        await logGame(G1, 'catan', 20, [U], ['v'], new Date('2026-12-03T20:00:00Z'));
        await logGame(G1, 'catan', 25, [U], ['v'], new Date('2026-12-04T20:00:00Z'));
        await logGame(G1, 'catan', 35, ['v'], [U], new Date('2026-12-05T20:00:00Z'));
        await logGame(G1, 'catan', 40, [U], ['v'], new Date('2026-12-06T20:00:00Z'));
        await logGame(G1, 'root', 90, ['v'], [U], new Date('2026-12-07T20:00:00Z'));
        await logGame(G2, 'catan', 600, [U], ['v'], new Date('2026-12-08T20:00:00Z')); // another server

        await credit(G1, U, 100, 'award', 'game1'); // 50 welcome + 100
        await debit(G1, U, 30, 'bet_place', 'round1');

        await GuildConfig.create([
            { guildId: G2, milestones: { enabled: false } },
            { guildId: G3, milestones: { entries: [{ amount: 25, label: 'Pocket Change' }, { amount: 200, label: 'Big Spender' }] } },
        ]);
    });
    after(() => disconnectTestDb());

    test('time at the tables and the last game, from this server\'s logs only', async () => {
        const { extras, failed } = await getProfile(G1, U);
        assert.deepEqual(failed, []);
        assert.deepEqual(extras, {
            totalSeconds: (30 + 45 + 20 + 25 + 35 + 40 + 90) * 60,
            lastPlayedAt: new Date('2026-12-07T20:00:00Z'),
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
        // the streak is U's alone, and v's best streak of 1 isn't worth a line
        const other = await getProfile(G1, 'v');
        assert.equal(other.records.some(record => record.label === 'Longest winning streak'), false);
    });

    test('a game played once gives no records line, a game past the warm-up does', async () => {
        const { records } = await getProfile(G1, U);
        assert.ok(records.some(record => record.gameName === 'catan' && record.label === 'Longest game'));
        // root's own records are still warming up; only the server-wide longest game (set at root) counts
        assert.deepEqual(records.filter(record => record.gameName === 'root').map(record => record.label), ['Longest game in the bazaar']);
    });

    test('milestones: Ali\'s ladder, with how far along the next one the purse is', async () => {
        const { milestones } = await getProfile(G1, U);
        assert.deepEqual(milestones, { reached: [{ amount: 100, label: 'A Jingling Pouch', reachedAt: milestones.reached[0].reachedAt }], next: { amount: 250, label: 'Market Regular', remaining: 130, progress: 120 / 250 } });
        assert.ok(milestones.reached[0].reachedAt instanceof Date);
    });

    test('milestones switched off: no milestones section, and nothing failed', async () => {
        const profile = await getProfile(G2, U);
        assert.equal(profile.milestones, null);
        assert.deepEqual(profile.failed, []);
    });

    test('your first page: the welcome purse\'s milestone is still owed a celebration', async () => {
        const profile = await getProfile(G3, 'newcomer', { createWallet: true });
        assert.equal(profile.wallet.balance, 50);
        assert.deepEqual(profile.milestones.reached.map(m => m.amount), [25]);
        assert.deepEqual(profile.milestones.next, { amount: 200, label: 'Big Spender', remaining: 150, progress: 0.25 });
        // owed (not silent, not announced), so index.js's flushMilestones after the reply celebrates it
        const reached = await MilestoneReached.findOne({ guildId: G3, userId: 'newcomer', amount: 25 }).lean();
        assert.equal(reached.silent, false);
        assert.equal(reached.announcedAt, null);
    });

    test('someone else\'s page creates no wallet, even with every sibling on', async () => {
        const profile = await getProfile(G3, 'peeked');
        assert.equal(profile.wallet, null);
        assert.deepEqual(profile.milestones, { reached: [], next: { amount: 25, label: 'Pocket Change', remaining: 25, progress: 0 } });
        assert.equal(profile.history, null);
        assert.equal(await Wallet.countDocuments({ userId: 'peeked' }), 0);
    });

    test('someone else\'s page records no milestones, but shows what their purse holds', async () => {
        await Wallet.create({ guildId: G3, userId: 'rich', balance: 300 }); // no listener ran: nothing recorded
        const profile = await getProfile(G3, 'rich');
        assert.deepEqual(profile.milestones, {
            reached: [{ amount: 25, label: 'Pocket Change', reachedAt: null }, { amount: 200, label: 'Big Spender', reachedAt: null }],
            next: null,
        });
        assert.equal(await MilestoneReached.countDocuments({ guildId: G3, userId: 'rich' }), 0);
        // your own page still syncs them, quietly
        await getProfile(G3, 'rich', { createWallet: true });
        assert.equal(await MilestoneReached.countDocuments({ guildId: G3, userId: 'rich', silent: true }), 2);
    });

    test('purse history: the last 30 days, ending at the live balance', async () => {
        const now = new Date();
        const history = await loadHistory(G1, U, now);
        assert.equal(history.to.getTime(), now.getTime());
        assert.equal(history.to - history.from, HISTORY_DAYS * DAY);
        assert.deepEqual(history.points.map(point => point.balance), [50, 150, 120, 120]);
        for (const point of history.points) assert.ok(point.t instanceof Date);
        assert.deepEqual((await getProfile(G1, U)).history.points.map(point => point.balance), [50, 150, 120, 120]);
    });

    test('purse history: a line that never moved is not worth a graph', async () => {
        // the welcome purse alone
        assert.equal((await getProfile(G3, 'newcomer')).history, null);
        // a purse from before the window, with nothing since
        await Wallet.create({ guildId: G1, userId: 'old', balance: 70 });
        await SmoochLedger.create({ guildId: G1, userId: 'old', delta: 70, reason: 'admin', balanceAfter: 70, timestamp: new Date(Date.now() - 60 * DAY) });
        assert.equal((await getProfile(G1, 'old')).history, null);
    });

    test('a failing sibling only drops its own section', async t => {
        t.mock.method(GameLog, 'find', () => { throw new Error('logs down'); });
        t.mock.method(Wallet, 'find', () => { throw new Error('history down'); }); // only getBalanceSeries uses it
        t.mock.method(console, 'error', () => {});
        const profile = await getProfile(G1, U);
        assert.deepEqual(profile.failed.sort(), ['extras', 'history', 'records']);
        assert.equal(profile.extras, null);
        assert.equal(profile.records, null);
        assert.equal(profile.history, null);
        assert.equal(profile.wallet.balance, 120);
        assert.ok(profile.milestones);
        assert.equal(profile.isEmpty, false);
    });
});
