// /profile's execute() with a fake interaction. The first part mocks the data; the last runs
// against a real mongod (see tests/helpers/db.js).
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const profiles = require('../lib/profile');
const smoochChart = require('../lib/smoochChart');
const { credit } = require('../lib/smooches');
const command = require('../commands/general/profile');
const Wallet = require('../models/walletSchema');

const ALI = 'ali';
const CALLER = 'caller';
const GUILD = 'guild1';

function fakeUser(id, { bot = false, displayName = id } = {}) {
    return { id, bot, displayName, displayAvatarURL: () => `https://cdn.example/${id}.png` };
}

// target: the `user` option (undefined = none given). failDefer: deferReply rejects.
function fakeInteraction({ target, member, hidden = false, failDefer = false } = {}) {
    const calls = { reply: [], deferReply: [], editReply: [] };
    const interaction = {
        user: fakeUser(CALLER),
        client: { user: { id: ALI } },
        guild: { id: GUILD },
        member: { displayName: 'Caller', displayColor: 0, joinedAt: new Date('2024-01-01') },
        deferred: false,
        replied: false,
        options: {
            getUser: () => target ?? null,
            getMember: () => member ?? null,
            getBoolean: () => hidden,
        },
        reply: async payload => {
            calls.reply.push(payload);
            interaction.replied = true;
        },
        deferReply: async payload => {
            calls.deferReply.push(payload);
            if (failDefer) throw new Error('Unknown interaction');
            interaction.deferred = true;
        },
        editReply: async payload => {
            calls.editReply.push(payload);
        },
    };
    return { interaction, calls };
}

function stubProfile(overrides = {}) {
    return {
        wallet: { balance: 50, totalAwarded: 0, totalBetWon: 0, totalBetLost: 0, createdAt: new Date() },
        rank: { position: 1, total: 1 },
        bets: { rounds: 0, won: 0, lost: 0, refunded: 0, open: 0, staked: 0, bestPayout: 0 },
        games: { played: 0, won: 0, distinct: 0, perGame: [] },
        global: null,
        extras: null,
        records: null,
        milestones: null,
        history: null,
        failed: [],
        isEmpty: false,
        ...overrides,
    };
}

const content = payload => (typeof payload === 'string' ? payload : payload.content);

describe('/profile: execute', () => {
    test('Ali and other bots are refused before deferring, privately', async t => {
        const getProfile = t.mock.method(profiles, 'getProfile', async () => stubProfile());
        for (const [target, line] of [
            [fakeUser(ALI, { bot: true }), /A merchant never shows his ledger/],
            [fakeUser('robot', { bot: true }), /Bots don't get a page/],
        ]) {
            const { interaction, calls } = fakeInteraction({ target });
            await command.execute(interaction);
            assert.equal(calls.deferReply.length, 0);
            assert.equal(calls.reply.length, 1);
            assert.match(calls.reply[0].content, line);
            assert.equal(calls.reply[0].flags, MessageFlags.Ephemeral);
        }
        assert.equal(getProfile.mock.callCount(), 0);
    });

    test('createWallet only for your own page', async t => {
        const getProfile = t.mock.method(profiles, 'getProfile', async () => stubProfile());

        const own = fakeInteraction();
        await command.execute(own.interaction);
        assert.deepEqual(getProfile.mock.calls[0].arguments, [GUILD, CALLER, { createWallet: true }]);
        assert.equal(own.calls.editReply[0].embeds.length, 1);

        const friend = fakeInteraction({ target: fakeUser('friend'), member: { displayName: 'Friend', displayColor: 0x112233 } });
        await command.execute(friend.interaction);
        assert.deepEqual(getProfile.mock.calls[1].arguments, [GUILD, 'friend', { createWallet: false }]);
        assert.equal(friend.calls.editReply[0].embeds[0].toJSON().color, 0x112233);
    });

    test('private: the deferred reply is ephemeral', async t => {
        t.mock.method(profiles, 'getProfile', async () => stubProfile());
        const { interaction, calls } = fakeInteraction({ hidden: true });
        await command.execute(interaction);
        assert.deepEqual(calls.deferReply, [{ flags: MessageFlags.Ephemeral }]);
        const open = fakeInteraction();
        await command.execute(open.interaction);
        assert.deepEqual(open.calls.deferReply, [{}]);
    });

    test('nothing on file: the "no notes" line instead of an embed', async t => {
        t.mock.method(profiles, 'getProfile', async () => stubProfile({ wallet: null, isEmpty: true }));
        const { interaction, calls } = fakeInteraction({ target: fakeUser('stranger', { displayName: 'Str*nger' }) });
        await command.execute(interaction);
        assert.equal(calls.editReply.length, 1);
        assert.equal(content(calls.editReply[0]), 'I have no notes on *Str\\*nger* in this bazaar yet, my friend. Perhaps they\'re shy.');
    });

    test('a graph that throws only costs the image', async t => {
        t.mock.method(profiles, 'getProfile', async () => stubProfile());
        t.mock.method(console, 'error', () => {});
        // one mock, switched per pass: mocking the same method twice restores the wrong one afterwards
        const chartMock = t.mock.method(profiles, 'renderProfileChart');
        for (const chart of [async () => { throw new Error('canvas'); }, () => { throw new Error('sync'); }]) {
            chartMock.mock.mockImplementation(chart);
            const { interaction, calls } = fakeInteraction();
            await command.execute(interaction);
            assert.equal(calls.editReply.length, 1);
            assert.equal(calls.editReply[0].embeds.length, 1);
            assert.deepEqual(calls.editReply[0].files, []);
            assert.equal(calls.editReply[0].embeds[0].toJSON().image, undefined);
        }
    });

    test('a chart buffer is attached as the embed image', async t => {
        t.mock.method(profiles, 'getProfile', async () => stubProfile());
        t.mock.method(profiles, 'renderProfileChart', async () => Buffer.from('png'));
        const { interaction, calls } = fakeInteraction();
        await command.execute(interaction);
        const [payload] = calls.editReply;
        assert.equal(payload.files.length, 1);
        assert.equal(payload.files[0].name, 'purse.png');
        assert.equal(payload.embeds[0].toJSON().image.url, 'attachment://purse.png');
    });

    test('a profile with history draws it through the real renderProfileChart and attaches it', async t => {
        const from = new Date('2026-11-22T00:00:00Z');
        const to = new Date('2026-12-22T00:00:00Z');
        const history = { from, to, points: [{ t: from, balance: 50 }, { t: to, balance: 120 }] };
        t.mock.method(profiles, 'getProfile', async () => stubProfile({ history }));
        const drawn = t.mock.method(smoochChart, 'renderBalanceChart', () => Buffer.from('png'));
        const { interaction, calls } = fakeInteraction();
        await command.execute(interaction);
        assert.deepEqual(drawn.mock.calls[0].arguments[0], { series: [{ label: 'Caller', points: history.points }], from, to, compact: true });
        const [payload] = calls.editReply;
        assert.equal(payload.files.length, 1);
        assert.equal(payload.files[0].name, 'purse.png');
        assert.equal(payload.embeds[0].toJSON().image.url, 'attachment://purse.png');
    });

    test('an error after deferring edits the reply with the error line', async t => {
        t.mock.method(profiles, 'getProfile', async () => { throw new Error('mongo down'); });
        t.mock.method(console, 'error', () => {});
        const { interaction, calls } = fakeInteraction();
        await command.execute(interaction);
        assert.equal(calls.reply.length, 0);
        assert.equal(calls.editReply.length, 1);
        assert.match(calls.editReply[0].content, /^-# error:\n/);
        assert.deepEqual(calls.editReply[0].embeds, []);
    });

    test('a failed defer falls back to a private reply with the error line', async t => {
        const getProfile = t.mock.method(profiles, 'getProfile', async () => stubProfile());
        t.mock.method(console, 'error', () => {});
        const { interaction, calls } = fakeInteraction({ failDefer: true });
        await command.execute(interaction);
        assert.equal(getProfile.mock.callCount(), 0);
        assert.equal(calls.editReply.length, 0);
        assert.equal(calls.reply.length, 1);
        assert.match(calls.reply[0].content, /^-# error:\n/);
        assert.equal(calls.reply[0].flags, MessageFlags.Ephemeral);
    });

    test('a failing error reply is logged, not thrown', async t => {
        t.mock.method(profiles, 'getProfile', async () => { throw new Error('mongo down'); });
        const logged = t.mock.method(console, 'error', () => {});
        const { interaction } = fakeInteraction();
        interaction.editReply = async () => { throw new Error('gone'); };
        await command.execute(interaction);
        assert.ok(logged.mock.calls.some(call => /could not send the error reply/.test(call.arguments[0])));
    });
});

describe('/profile: execute against mongod', { skip: dbSkip }, () => {
    before(() => connectTestDb('profile_command'));
    after(() => disconnectTestDb());

    test('peeking at someone else creates no wallet; your own page does', async () => {
        const friend = fakeInteraction({ target: fakeUser('friend'), member: { displayName: 'Friend' } });
        await command.execute(friend.interaction);
        assert.match(content(friend.calls.editReply[0]), /I have no notes on \*Friend\*/);
        assert.equal(await Wallet.countDocuments({ guildId: GUILD, userId: 'friend' }), 0);

        const own = fakeInteraction();
        await command.execute(own.interaction);
        assert.equal(own.calls.editReply[0].embeds.length, 1);
        const wallet = await Wallet.findOne({ guildId: GUILD, userId: CALLER }).lean();
        assert.equal(wallet.balance, 50);
    });

    test('a purse that moved: its history reaches the chart and the reply attaches purse.png', async t => {
        await credit(GUILD, 'mover', 70, 'award', 'game1'); // 50 welcome + 70
        const drawn = t.mock.method(smoochChart, 'renderBalanceChart', () => Buffer.from('png'));
        const { interaction, calls } = fakeInteraction({ target: fakeUser('mover'), member: { displayName: 'Mover' } });
        await command.execute(interaction);

        const [{ series, compact }] = drawn.mock.calls[0].arguments;
        assert.equal(compact, true);
        assert.equal(series[0].label, 'Mover');
        assert.deepEqual(series[0].points.map(point => point.balance), [50, 120, 120]);
        const [payload] = calls.editReply;
        assert.equal(payload.files.length, 1);
        assert.equal(payload.files[0].name, 'purse.png');
        assert.equal(payload.embeds[0].toJSON().image.url, 'attachment://purse.png');
    });
});
