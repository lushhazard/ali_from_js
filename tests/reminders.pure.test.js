// Reminder helpers that need no database: targets, messages, permissions, errors, plans, delays
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { PermissionsBitField, PermissionFlagsBits } = require('discord.js');
const r = require('../lib/reminders');
const { nextDelay, MAX_SLEEP_MS } = require('../lib/reminderScheduler');

const A = '100000000000000001';
const B = '100000000000000002';
const C = '100000000000000003';
const ROLE = '200000000000000001';
const NOW = Date.UTC(2027, 0, 5, 12, 0);
const MIN = 60 * 1000;

const reminder = (overrides = {}) => ({
    _id: 'r1',
    guildId: 'g1',
    channelId: 'c1',
    creatorId: A,
    targets: [A],
    roleId: null,
    message: 'buy milk',
    delivery: 'channel',
    dueAt: new Date(NOW),
    createdAt: new Date(NOW - 60 * MIN),
    ...overrides,
});

describe('reminders: parseTargets', () => {
    test('users, roles, raw IDs and noise', () => {
        const parsed = r.parseTargets(`<@${A}> and <@!${B}>, <@&${ROLE}> ${C} @someone 12345 <@${A}> <@&${ROLE}>`);
        assert.deepEqual(parsed, { userIds: [A, B, C], roleIds: [ROLE] });
    });

    test('nothing usable', () => {
        assert.deepEqual(r.parseTargets('@everyone hello'), { userIds: [], roleIds: [] });
        assert.deepEqual(r.parseTargets(undefined), { userIds: [], roleIds: [] });
    });

    test("a role's digits aren't also read as a user", () => {
        assert.deepEqual(r.parseTargets(`<@&${ROLE}>`), { userIds: [], roleIds: [ROLE] });
    });
});

describe('reminders: buildReminderMessage', () => {
    test('personal header', () => {
        const { content, allowedMentions } = r.buildReminderMessage(reminder(), { now: NOW });
        assert.equal(content, `⏰ <@${A}>, you asked Ali to remind you:\n> buy milk\n-# Noted <t:${(NOW - 60 * MIN) / 1000}:R>.`);
        assert.deepEqual(allowedMentions, { parse: [], users: [A], roles: [] });
    });

    test('group header with a role', () => {
        const { content, allowedMentions } = r.buildReminderMessage(reminder({ targets: [A, B], roleId: ROLE }), { now: NOW });
        assert.ok(content.startsWith(`⏰ <@${A}> <@${B}> <@&${ROLE}>, a reminder from <@${A}>:\n`), content);
        assert.deepEqual(allowedMentions, { parse: [], users: [A, B], roles: [ROLE] });
    });

    test('someone else as the only target is a group reminder', () => {
        const { content } = r.buildReminderMessage(reminder({ targets: [B] }), { now: NOW });
        assert.ok(content.startsWith(`⏰ <@${B}>, a reminder from <@${A}>:`), content);
    });

    test('every line is quoted', () => {
        const { content } = r.buildReminderMessage(reminder({ message: 'one\ntwo\n\nthree' }), { now: NOW });
        assert.match(content, /\n> one\n> two\n> \n> three\n/);
    });

    test('the late note only past 2 minutes', () => {
        const onTime = r.buildReminderMessage(reminder(), { now: NOW + 2 * MIN }).content;
        assert.ok(!onTime.includes('dozed off'));
        const late = r.buildReminderMessage(reminder(), { now: NOW + 2 * MIN + 1000 }).content;
        assert.ok(late.includes(`-# Ali dozed off behind the stall, sorry: this was due <t:${NOW / 1000}:R>.`), late);
    });

    test('mentions in the text never ping', () => {
        const evil = `<@999999999999999999> @everyone @here <@&${ROLE}>`;
        const { content, allowedMentions } = r.buildReminderMessage(reminder({ message: evil }), { now: NOW });
        assert.ok(content.includes(evil));
        assert.deepEqual(allowedMentions, { parse: [], users: [A], roles: [] });
    });

    test('1000 characters and 25 targets fit in 2000', () => {
        const targets = Array.from({ length: 25 }, (_, i) => String(100000000000000000n + BigInt(i)));
        const message = 'x'.repeat(1000);
        const built = r.buildReminderMessage(reminder({ targets, roleId: ROLE, message }), { now: NOW + 60 * MIN });
        assert.ok(built.content.length <= 2000, `${built.content.length}`);
        assert.ok(built.content.includes(message), 'not truncated');
    });

    test('an oversized message is truncated with …', () => {
        const message = 'line\n'.repeat(400); // 400 lines: quoting adds 800 characters
        const built = r.buildReminderMessage(reminder({ message }), { now: NOW });
        assert.ok(built.content.length <= 2000, `${built.content.length}`);
        assert.ok(built.content.includes('…'));
    });

    test('the DM fallback says why', () => {
        const { content } = r.buildFallbackDM(reminder(), { now: NOW });
        assert.ok(content.startsWith("Ali couldn't reach the channel, so here's your reminder by post:\n⏰"), content);
    });

    test('the private failure notice never contains the text', () => {
        const notice = r.buildPrivateFailureNotice(reminder({ message: 'secret dentist appointment', delivery: 'dm' }));
        assert.ok(!notice.content.includes('secret'));
        assert.ok(notice.content.includes(`<@${A}>`));
        assert.deepEqual(notice.allowedMentions, { parse: [], users: [A], roles: [] });
        assert.doesNotMatch(notice.content, /DMs are shut/, 'neutral unless Discord said the DMs are shut');
        const shut = r.buildPrivateFailureNotice(reminder({ delivery: 'dm' }), { reason: 'dms_closed' });
        assert.match(shut.content, /your DMs are shut/);
    });
});

describe('reminders: canCancel', () => {
    const mod = new PermissionsBitField(PermissionFlagsBits.ManageMessages);
    const nobody = new PermissionsBitField();

    test('creator, others, moderators, DMs', () => {
        const here = { guildId: 'g1', channelId: 'c1' };
        assert.equal(r.canCancel(reminder(), A, nobody, here), true);
        assert.equal(r.canCancel(reminder(), A, null), true);
        assert.equal(r.canCancel(reminder(), B, nobody, here), false);
        assert.equal(r.canCancel(reminder(), B, null, here), false);
        assert.equal(r.canCancel(reminder(), B, mod, here), true);
        assert.equal(r.canCancel(reminder({ guildId: null }), B, mod, { guildId: null, channelId: 'c1' }), false);
        assert.equal(r.canCancel(reminder({ guildId: null }), A, null), true);
    });

    test("a moderator elsewhere can't cancel", () => {
        assert.equal(r.canCancel(reminder(), B, mod), false);
        assert.equal(r.canCancel(reminder(), B, mod, { guildId: 'g2', channelId: 'c1' }), false);
        assert.equal(r.canCancel(reminder(), B, mod, { guildId: 'g1', channelId: 'c2' }), false);
    });
});

describe('reminders: classifyError', () => {
    test('permanent and transient', () => {
        assert.equal(r.classifyError({ code: 10003 }), 'permanent');
        assert.equal(r.classifyError({ code: 50007 }), 'permanent');
        assert.equal(r.classifyError({ code: 50013 }), 'permanent');
        assert.equal(r.classifyError({ code: 'not_found' }), 'permanent');
        assert.equal(r.classifyError(null), 'permanent');
        assert.equal(r.classifyError({ status: 500, code: 500 }), 'transient');
        assert.equal(r.classifyError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), 'transient');
    });
});

describe('reminders: planDelivery', () => {
    test('channel: the channel, then DMs to the users', () => {
        assert.deepEqual(r.planDelivery(reminder({ targets: [A, B] })), {
            primary: [{ kind: 'channel', channelId: 'c1' }],
            fallback: [{ kind: 'dm', userId: A }, { kind: 'dm', userId: B }],
            notice: null,
        });
    });

    test('channel with only a role left: the creator is DMed', () => {
        assert.deepEqual(r.planDelivery(reminder({ targets: [], roleId: ROLE })).fallback, [{ kind: 'dm', userId: A }]);
    });

    test('private, set in a server: DM, then a notice in the channel', () => {
        assert.deepEqual(r.planDelivery(reminder({ delivery: 'dm' })), {
            primary: [{ kind: 'dm', userId: A }],
            fallback: [],
            notice: { kind: 'channel', channelId: 'c1' },
        });
    });

    test('set in a DM: nowhere else to go', () => {
        assert.equal(r.planDelivery(reminder({ delivery: 'dm', guildId: null })).notice, null);
    });
});

describe('reminders: nextDelay', () => {
    test('the timer never sleeps past a minute', () => {
        assert.equal(nextDelay(NOW, null, false), MAX_SLEEP_MS);
        assert.equal(MAX_SLEEP_MS, 60 * 1000);
        assert.equal(nextDelay(NOW, new Date(NOW + 5000), false), 5000);
        assert.equal(nextDelay(NOW, new Date(NOW - 5000), false), 0);
        assert.equal(nextDelay(NOW, new Date(NOW + 3 * 24 * 3600 * 1000), false), MAX_SLEEP_MS);
        assert.equal(nextDelay(NOW, new Date(NOW + 400 * 24 * 3600 * 1000), false), MAX_SLEEP_MS);
        assert.equal(nextDelay(NOW, new Date(NOW + 5000), true), 1000);
        assert.ok(nextDelay(NOW, new Date(8.64e15), false) <= 2 ** 31 - 1);
    });
});

describe('reminders: discordAdapter', () => {
    const client = ({ channel = null, user = null, fetchFails = false } = {}) => ({
        channels: { fetch: async () => { if (fetchFails) throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); return channel; } },
        users: { fetch: async () => user },
    });

    test('a channel that is missing or not sendable is not_found, which is permanent', async () => {
        for (const channel of [null, { isSendable: () => false, send: async () => assert.fail('sent') }, { send: async () => assert.fail('sent') }]) {
            const adapter = r.discordAdapter(client({ channel }));
            const err = await adapter.sendToChannel('c1', { content: 'x' }).catch(error => error);
            assert.equal(err.code, 'not_found');
            assert.equal(r.classifyError(err), 'permanent');
        }
    });

    test('a missing user is not_found', async () => {
        const err = await r.discordAdapter(client()).sendDM(A, { content: 'x' }).catch(error => error);
        assert.equal(err.code, 'not_found');
    });

    test('sends go through', async () => {
        const sent = [];
        const adapter = r.discordAdapter(client({
            channel: { isSendable: () => true, send: async payload => sent.push(['channel', payload]) },
            user: { send: async payload => sent.push(['dm', payload]) },
        }));
        await adapter.sendToChannel('c1', { content: 'a' });
        await adapter.sendDM(A, { content: 'b' });
        assert.deepEqual(sent, [['channel', { content: 'a' }], ['dm', { content: 'b' }]]);
    });

    test('removeButtons edits the message, and never throws', async () => {
        const edits = [];
        await r.discordAdapter(client({ channel: { messages: { edit: async (id, payload) => edits.push([id, payload]) } } }))
            .removeButtons('c1', 'm1');
        assert.deepEqual(edits, [['m1', { components: [] }]]);

        const log = console.error;
        console.error = () => {};
        try {
            await r.discordAdapter(client({ fetchFails: true })).removeButtons('c1', 'm1');
            await r.discordAdapter(client({ channel: { messages: { edit: async () => { throw new Error('Missing Access'); } } } })).removeButtons('c1', 'm1');
            await r.discordAdapter(client()).removeButtons('c1', null);
        } finally {
            console.error = log;
        }
    });
});
