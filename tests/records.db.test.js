// The record book against a real mongod (see tests/helpers/db.js)
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const r = require('../lib/records');
const GameLog = require('../models/gameLogSchema');
const GuildConfig = require('../models/guildConfigSchema');

const G = 'recguild';
let clock = Date.parse('2026-01-01T12:00:00Z');

// one game a day, so the busiest day never breaks by accident. extra: more GameLog fields.
async function logGame(gameName, minutes, winners, losers, extra = {}) {
    clock += 24 * 3600 * 1000;
    const log = await GameLog.create({
        guildId: G,
        gameName,
        gameDuration: minutes * 60,
        winners: winners.map(id => ({ playerId: id, playerName: id })),
        losers: losers.map(id => ({ playerId: id, playerName: id })),
        timestamp: new Date(clock),
        ...extra,
    });
    return log._id;
}

// an interaction good enough for announceRecords
function fakeInteraction({ fetch } = {}) {
    const sent = [];
    return {
        sent,
        guild: { id: G, name: 'Test Bazaar' },
        followUp: async message => { sent.push({ to: 'followUp', ...message }); },
        client: { channels: { fetch: fetch ?? (async () => { throw new Error('no channels here'); }) } },
    };
}

describe('records: database', { skip: dbSkip }, () => {
    before(() => connectTestDb('records'));
    after(() => disconnectTestDb());

    test('old-shaped logs, with none of the new fields, are read and counted', async () => {
        clock += 24 * 3600 * 1000;
        await GameLog.collection.insertOne({
            guildId: G,
            gameName: 'oldgame',
            gameDuration: 3600,
            winners: [{ playerId: 'o1', playerName: 'o1' }],
            losers: [{ playerId: 'o2', playerName: 'o2' }],
            timestamp: new Date(clock),
        });
        const logs = await r.loadLogs(G, 'oldgame');
        assert.equal(logs.length, 1);
        const book = await r.getRecords(G, 'oldgame');
        const longest = book.entries.find(entry => entry.type === 'longest');
        assert.deepEqual([longest.record.value, longest.record.holders, longest.warmingUp], [3600, ['o1', 'o2'], true]);
        assert.equal(book.logCount, 1);
    });

    describe('catan', () => {
        let record;
        let plain;

        test('checkRecords: a longer sixth game breaks the record', async () => {
            await logGame('epic', 600, ['x'], ['y']); // keeps the server record out of the way
            for (let i = 0; i < 5; i++) plain = await logGame('catan', 30, i % 2 ? ['a'] : ['b'], i % 2 ? ['b'] : ['a']);
            record = await logGame('catan', 90, ['a'], ['b']);
            const broken = await r.checkRecords(G, record);
            assert.deepEqual(broken.map(entry => entry.type), ['longest']);
            assert.deepEqual([broken[0].before.value, broken[0].after.value], [1800, 5400]);
        });

        test('checkRecords: a log that set nothing reports nothing', async () => {
            assert.deepEqual(await r.checkRecords(G, plain), []);
            assert.deepEqual(await r.checkRecords(G, '0123456789abcdef01234567'), []);
        });

        test('getRecords: the game book and the server book', async () => {
            const book = await r.getRecords(G, 'catan');
            assert.deepEqual(book.entries.map(entry => entry.type), r.GAME_TYPES);
            const longest = book.entries.find(entry => entry.type === 'longest');
            assert.equal(String(longest.record.logId), String(record));
            assert.equal(longest.warmingUp, false);
            assert.equal(book.logCount, 6);

            const server = await r.getRecords(G);
            assert.deepEqual(server.entries.map(entry => entry.type), r.GUILD_TYPES);
            assert.deepEqual(server.topGame, { gameName: 'catan', played: 6 });
        });

        test('voiding the holder hands the record on, and unvoiding takes it back', async () => {
            const voided = await r.voidLog(G, 'catan', String(record), 'admin', 'timer left running');
            assert.equal(voided.found, true);
            assert.equal(String(voided.log._id), String(record));
            const longest = voided.changed.find(change => change.type === 'longest');
            assert.equal(longest.before.value, 5400);
            assert.equal(longest.after.value, 1800);
            const stored = await GameLog.findById(record).lean();
            assert.ok(stored.voidedAt instanceof Date);
            assert.deepEqual([stored.voidedBy, stored.voidReason], ['admin', 'timer left running']);
            assert.equal((await r.getRecords(G, 'catan')).logCount, 5);

            assert.equal((await r.voidLog(G, 'catan', String(record), 'admin')).found, false);

            const back = await r.unvoidLog(G, 'catan', String(record));
            assert.equal(back.found, true);
            assert.equal(back.changed.find(change => change.type === 'longest').after.value, 5400);
            assert.equal((await GameLog.findById(record).lean()).voidedAt, null);
            assert.equal((await r.unvoidLog(G, 'catan', String(record))).found, false);
        });

        test('voiding a game can join a streak back together', async () => {
            // plain is b's win between a's two last wins: without it, a has won 2 in a row
            const result = await r.voidLog(G, 'catan', String(plain), 'admin');
            assert.equal(result.found, true);
            assert.deepEqual(result.changed.map(change => change.type), ['winStreak']);
            const [streak] = result.changed;
            assert.deepEqual([streak.before.value, streak.after.value, streak.after.holders], [1, 2, ['a']]);
            await r.unvoidLog(G, 'catan', String(plain));
        });

        test('void refuses other servers, other games and bad ids', async () => {
            assert.equal((await r.voidLog('otherguild', 'catan', String(record), 'admin')).found, false);
            assert.equal((await r.voidLog(G, 'chess', String(record), 'admin')).found, false);
            assert.equal((await r.voidLog(G, 'catan', 'not-an-id', 'admin')).found, false);
            assert.equal((await r.voidLog(G, 'catan', 'aaaaaaaaaaaa', 'admin')).found, false);
            assert.equal((await GameLog.findById(record).lean()).voidedAt, null);
        });

        test('getRecordsHeldBy lists the user\'s records and never the busiest day', async () => {
            const held = await r.getRecordsHeldBy(G, 'a');
            const longest = held.find(entry => entry.type === 'longest');
            assert.deepEqual(
                [longest.gameName, longest.label, longest.emoji, longest.value, longest.formatted, longest.scope],
                ['catan', 'Longest game', '🕰️', 5400, '1h 30m', 'game'],
            );
            assert.ok(longest.at instanceof Date);
            assert.ok(Number.isInteger(longest.sampleSize) && longest.sampleSize > 0);
            assert.ok(!held.some(entry => entry.type === 'busiestDay'));
            assert.deepEqual(await r.getRecordsHeldBy(G, 'nobody'), []);
            // x holds the epic's records, including the server's longest game
            assert.ok((await r.getRecordsHeldBy(G, 'x')).some(entry => entry.type === 'longestOverall'));
        });
    });

    describe('settings', () => {
        test('no GuildConfig gives the defaults', async () => {
            const config = await r.getRecordsConfig('emptyguild');
            assert.deepEqual(config, {
                announce: true,
                channelId: null,
                timezone: 'UTC',
                messages: { longest: null, shortest: null, mostPlayers: null, winStreak: null, longestOverall: null, busiestDay: null },
            });
        });

        test('a stored template is picked over the built-in ones', async () => {
            await GuildConfig.collection.insertOne({ guildId: 'g-custom', records: { messages: { longest: 'x' } } });
            const config = await r.getRecordsConfig('g-custom');
            assert.equal(config.announce, true);
            assert.equal(r.pickTemplate('longest', config.messages.longest), 'x');
            assert.equal(config.messages.shortest, null);
        });

        test('setting a record message keeps the other features\' settings', async () => {
            await GuildConfig.collection.insertOne({ guildId: 'g-shared', milestones: { dummy: 1 }, records: { announce: false } });
            await r.setRecordsSetting('g-shared', 'messages.longest', 'hello {user}');
            const raw = await GuildConfig.collection.findOne({ guildId: 'g-shared' });
            assert.deepEqual(raw.milestones, { dummy: 1 });
            assert.equal(raw.records.announce, false);
            assert.equal(raw.records.messages.longest, 'hello {user}');
        });

        test('setting a value creates the GuildConfig when there is none', async () => {
            await r.setRecordsSetting('g-new', 'timezone', 'Europe/London');
            assert.equal((await r.getRecordsConfig('g-new')).timezone, 'Europe/London');
            await r.setRecordsSetting('g-new', 'messages.busiestDay', 'busy!');
            const config = await r.getRecordsConfig('g-new');
            assert.deepEqual([config.timezone, config.messages.busiestDay], ['Europe/London', 'busy!']);
        });
    });

    describe('announceRecords', () => {
        const AG = 'announceguild';
        let breaker;

        before(async () => {
            // w and l take turns to win, one game a day, so only the duration records can break
            const log = (minutes, day, winner, loser) => GameLog.create({
                guildId: AG,
                gameName: 'go',
                gameDuration: minutes * 60,
                winners: [{ playerId: winner, playerName: winner }],
                losers: [{ playerId: loser, playerName: loser }],
                timestamp: new Date(Date.parse('2026-02-01T12:00:00Z') + day * 24 * 3600 * 1000),
            });
            for (let i = 0; i < 5; i++) await log(30, i, i % 2 ? 'l' : 'w', i % 2 ? 'w' : 'l');
            breaker = (await log(45, 10, 'l', 'w'))._id;
        });

        test('sends one message without pings as a follow-up', async () => {
            const interaction = fakeInteraction();
            const text = await r.announceRecords(interaction, AG, 'go', breaker);
            assert.equal(interaction.sent.length, 1);
            assert.equal(interaction.sent[0].to, 'followUp');
            assert.deepEqual(interaction.sent[0].allowedMentions, { parse: [] });
            assert.equal(interaction.sent[0].content, text);
            assert.match(text, /\*\*45m\*\*/);
            assert.equal(text.split('\n').length, 1);
        });

        test('uses the custom template', async () => {
            await r.setRecordsSetting(AG, 'messages.longestOverall', '{game}: {old} -> {new} ({diff}) in {server}');
            const interaction = fakeInteraction();
            await r.announceRecords(interaction, AG, 'go', breaker);
            assert.equal(interaction.sent[0].content, 'go: 30m -> 45m (15m) in Test Bazaar');
        });

        test('posts in the configured channel', async () => {
            const posted = [];
            await r.setRecordsSetting(AG, 'channelId', 'chan1');
            const interaction = fakeInteraction({
                fetch: async id => ({ id, guildId: AG, send: async message => posted.push(message) }),
            });
            await r.announceRecords(interaction, AG, 'go', breaker);
            assert.equal(posted.length, 1);
            assert.deepEqual(posted[0].allowedMentions, { parse: [] });
            assert.equal(interaction.sent.length, 0);
        });

        test('falls back to a follow-up when the channel is gone or elsewhere', async () => {
            const gone = fakeInteraction({ fetch: async () => { throw new Error('Unknown Channel'); } });
            await r.announceRecords(gone, AG, 'go', breaker);
            assert.equal(gone.sent.length, 1);

            const elsewhere = fakeInteraction({ fetch: async id => ({ id, guildId: 'someone-else', send: async () => assert.fail('sent') }) });
            await r.announceRecords(elsewhere, AG, 'go', breaker);
            assert.equal(elsewhere.sent.length, 1);
            await r.setRecordsSetting(AG, 'channelId', null);
        });

        test('sends nothing when announcements are off', async () => {
            await r.setRecordsSetting(AG, 'announce', false);
            const interaction = fakeInteraction();
            assert.equal(await r.announceRecords(interaction, AG, 'go', breaker), null);
            assert.equal(interaction.sent.length, 0);
            await r.setRecordsSetting(AG, 'announce', true);
        });

        test('never throws, even when sending fails', async () => {
            const interaction = fakeInteraction();
            interaction.followUp = async () => { throw new Error('Discord is down'); };
            assert.equal(await r.announceRecords(interaction, AG, 'go', breaker), null);
            assert.equal(await r.announceRecords(interaction, AG, 'go', 'garbage'), null);
        });
    });
});
