// /remind and its buttons, driven by fake interactions against a real mongod
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { PermissionsBitField, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const remind = require('../commands/utility/remind');
const Reminder = require('../models/reminderSchema');
const UserPrefs = require('../models/userPrefsSchema');

const G = '300000000000000000';
const A = '100000000000000001'; // the creator
const B = '100000000000000002'; // a member who can see the channel
const BOT = '100000000000000003';
const AWAY = '100000000000000004'; // not in the server
const BLIND = '100000000000000005'; // can't see the channel
const ROLE = '200000000000000001'; // mentionable
const QUIET = '200000000000000002'; // not mentionable
const ROLE2 = '200000000000000003';

const can = (...flags) => new PermissionsBitField(flags);
const BOT_PERMS = can(PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages);

function fakeGuild({ cached = [] } = {}) {
    const members = {
        [A]: { id: A, user: { id: A, bot: false }, sees: true },
        [B]: { id: B, user: { id: B, bot: false }, sees: true },
        [BOT]: { id: BOT, user: { id: BOT, bot: true }, sees: true },
        [BLIND]: { id: BLIND, user: { id: BLIND, bot: false }, sees: false },
    };
    const roles = new Map([
        [ROLE, { id: ROLE, mentionable: true }],
        [QUIET, { id: QUIET, mentionable: false }],
        [ROLE2, { id: ROLE2, mentionable: true }],
        [G, { id: G, mentionable: false }],
    ]);
    return {
        id: G,
        roles: { cache: roles, fetch: async id => roles.get(id) ?? null },
        members: {
            cache: new Map(cached.map(id => [id, members[id]])),
            fetch: async id => {
                if (!members[id]) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
                return members[id];
            },
        },
    };
}

const fakeChannel = {
    isThread: () => false,
    permissionsFor: member => ({ has: () => member.sees }),
};

// records what was sent; reply() can be told to throw
function fakeInteraction({ sub, options = {}, user = A, inGuild = true, guild = fakeGuild(), appPermissions = BOT_PERMS,
    memberPermissions = can(PermissionFlagsBits.SendMessages), customId = null, message = null, failReply = false } = {}) {
    const edits = [];
    const interaction = {
        sent: [],
        edits,
        user: { id: user, bot: false },
        guildId: inGuild ? G : null,
        guild: inGuild ? guild : null,
        channelId: inGuild ? 'chan1' : 'dm1',
        channel: inGuild ? fakeChannel : null,
        appPermissions,
        memberPermissions: inGuild ? memberPermissions : null,
        customId,
        message,
        replied: false,
        deferred: false,
        client: { channels: { fetch: async () => ({ messages: { edit: async (id, payload) => edits.push({ id, ...payload }) } }) } },
        inGuild: () => inGuild,
        options: {
            getSubcommand: () => sub,
            getString: name => options[name] ?? null,
            getBoolean: name => options[name] ?? null,
            getFocused: () => ({ name: options.focused, value: options[options.focused] ?? '' }),
        },
        async reply(payload) {
            if (failReply) throw new Error('Missing Permissions');
            interaction.replied = true;
            interaction.sent.push({ type: 'reply', ...payload });
            return payload.withResponse ? { resource: { message: { id: 'msg1' } } } : undefined;
        },
        async deferReply(payload = {}) {
            interaction.deferred = true;
            interaction.sent.push({ type: 'defer', ...payload });
        },
        async editReply(payload) {
            interaction.sent.push({ type: 'edit', ...payload });
            return { id: 'msg2' };
        },
        async deleteReply() {
            interaction.sent.push({ type: 'delete' });
        },
        async followUp(payload) {
            interaction.sent.push({ type: 'followUp', ...payload });
        },
        async respond(choices) {
            interaction.sent.push({ type: 'respond', choices });
        },
    };
    return interaction;
}

const last = interaction => interaction.sent[interaction.sent.length - 1];
const isEphemeral = payload => Boolean(payload.flags && (payload.flags & MessageFlags.Ephemeral));
const run = async args => {
    const interaction = fakeInteraction(args);
    await remind.execute(interaction);
    return interaction;
};
const press = async (customId, user, extra = {}) => {
    const message = { edits: [], edit: async payload => message.edits.push(payload) };
    const interaction = fakeInteraction({ customId, user, message, ...extra });
    await remind.handleButton(interaction);
    return interaction;
};

describe('reminders: /remind', { skip: dbSkip }, () => {
    before(() => connectTestDb('reminder_command'));
    after(() => disconnectTestDb());
    beforeEach(async () => {
        await Reminder.deleteMany({});
        await UserPrefs.deleteMany({});
    });

    describe('me', () => {
        test('a public reminder with buttons, and nobody pinged yet', async () => {
            const interaction = await run({ sub: 'me', options: { when: '10m', message: ' buy milk ' } });
            const reply = last(interaction);
            assert.equal(reply.type, 'reply');
            assert.ok(!isEphemeral(reply));
            assert.match(reply.content, /^Noted in my little book, my friend: \*\*buy milk\*\*, <t:\d+:R> \(<t:\d+:F>\)\.$/);
            assert.deepEqual(reply.allowedMentions, { parse: [] });
            const ids = reply.components[0].toJSON().components.map(button => button.custom_id);
            const reminder = await Reminder.findOne().lean();
            assert.deepEqual(ids, [`remind_join_${reminder._id}`, `remind_leave_${reminder._id}`, `remind_cancel_${reminder._id}`]);
            assert.deepEqual([reminder.message, reminder.delivery, reminder.messageId, reminder.whenInput], ['buy milk', 'channel', 'msg1', '10m']);
            assert.deepEqual(reminder.targets, [A]);
        });

        test('private: ephemeral, no buttons, by DM', async () => {
            const reply = last(await run({ sub: 'me', options: { when: '1h', message: 'dentist', private: true } }));
            assert.ok(isEphemeral(reply));
            assert.equal(reply.components.length, 0);
            assert.match(reply.content, /slip a note under your door/);
            const reminder = await Reminder.findOne().lean();
            assert.deepEqual([reminder.delivery, reminder.messageId], ['dm', null]);
        });

        test('in a DM with Ali', async () => {
            const reply = last(await run({ sub: 'me', inGuild: false, options: { when: '1h', message: 'stretch' } }));
            assert.match(reply.content, /^I'll find you here <t:\d+:R>, my friend\.$/);
            const reminder = await Reminder.findOne().lean();
            assert.deepEqual([reminder.guildId, reminder.channelId, reminder.delivery], [null, 'dm1', 'dm']);
        });

        test('refusals create nothing', async () => {
            const cases = [
                [{ when: '10', message: 'x' }, /Camels/],
                [{ when: '05/01', message: 'x' }, /won't guess/],
                [{ when: '10m', message: '   ' }, /empty/],
                [{ when: '18:30', message: 'x', timezone: 'Narnia/Cair_Paravel' }, /never heard of a place called "Narnia\/Cair_Paravel"/],
            ];
            for (const [options, pattern] of cases) {
                const reply = last(await run({ sub: 'me', options }));
                assert.ok(isEphemeral(reply), options.when);
                assert.match(reply.content, /^-# error:\n/);
                assert.match(reply.content, pattern);
            }
            const mute = last(await run({ sub: 'me', options: { when: '10m', message: 'x' }, appPermissions: can(PermissionFlagsBits.ViewChannel) }));
            assert.match(mute.content, /^-# error:\nAli can't speak in this channel/);
            const muted = last(await run({ sub: 'me', options: { when: '10m', message: 'x' }, memberPermissions: can() }));
            assert.match(muted.content, /You can't speak in this channel yourself, my friend.*private:true/);
            // a private reminder doesn't post in the channel, so that's fine
            await run({ sub: 'me', options: { when: '10m', message: 'x', private: true }, memberPermissions: can() });
            assert.equal(await Reminder.countDocuments({ delivery: 'dm' }), 1);
            await Reminder.deleteMany({});
            assert.equal(await Reminder.countDocuments(), 0);
        });

        test('clock times use the timezone option, else the saved one', async () => {
            await run({ sub: 'me', options: { when: '2027-07-01 18:30', message: 'x', timezone: 'Europe/London' } });
            assert.equal((await Reminder.findOne().lean()).dueAt.toISOString(), '2027-07-01T17:30:00.000Z');

            await Reminder.deleteMany({});
            await UserPrefs.create({ userId: A, timezone: '+02:00' });
            await run({ sub: 'me', options: { when: '2027-07-01 18:30', message: 'x' } });
            assert.equal((await Reminder.findOne().lean()).dueAt.toISOString(), '2027-07-01T16:30:00.000Z');

            await Reminder.deleteMany({});
            await UserPrefs.updateOne({ userId: A }, { $set: { timezone: 'Atlantis/Lost' } });
            const reply = last(await run({ sub: 'me', options: { when: '2027-07-01 18:30', message: 'x' } }));
            assert.match(reply.content, /couldn't use your saved timezone, so this is UTC/);
            assert.equal((await Reminder.findOne().lean()).dueAt.toISOString(), '2027-07-01T18:30:00.000Z');
        });

        test('a failed confirmation takes the reminder back out', async () => {
            const interaction = fakeInteraction({ sub: 'me', options: { when: '10m', message: 'x' }, failReply: true });
            await remind.execute(interaction);
            assert.equal(await Reminder.countDocuments(), 0);
        });

        test('the 26th is refused', async () => {
            await Reminder.insertMany(Array.from({ length: 25 }, () => ({
                channelId: 'c', creatorId: A, targets: [A], message: 'x', dueAt: new Date(Date.now() + 3600e3),
            })));
            const reply = last(await run({ sub: 'me', options: { when: '10m', message: 'x' } }));
            assert.match(reply.content, /Your page is full/);
        });
    });

    describe('group', () => {
        test('skips bots, strangers and the blind, pings the rest and the role', async () => {
            const who = `<@${B}> <@${BOT}> <@${AWAY}> <@${BLIND}> <@${A}> <@&${ROLE}>`;
            const interaction = await run({ sub: 'group', options: { when: '1h', message: 'game night', who } });
            // B and the others aren't cached: the reply is deferred, then edited
            assert.equal(interaction.sent[0].type, 'defer');
            const reply = last(interaction);
            assert.equal(reply.type, 'edit');
            assert.match(reply.content, new RegExp(`^Noted for <@${A}>, <@${B}> and <@&${ROLE}>: \\*\\*game night\\*\\*`));
            assert.match(reply.content, new RegExp(`-# Left out <@${BLIND}> \\(can't see this channel\\), <@${AWAY}> \\(not in this bazaar\\) and <@${BOT}> \\(Ali doesn't remind machines\\)\\.`));
            assert.deepEqual(reply.allowedMentions, { parse: [] });
            assert.equal(reply.components[0].toJSON().components.length, 3);

            const reminder = await Reminder.findOne().lean();
            assert.deepEqual(reminder.targets, [A, B]);
            assert.deepEqual([reminder.roleId, reminder.messageId, reminder.delivery], [ROLE, 'msg2', 'channel']);
        });

        test('cached members need no deferral', async () => {
            const interaction = await run({ sub: 'group', guild: fakeGuild({ cached: [B] }), options: { when: '1h', message: 'x', who: `<@${B}>` } });
            assert.deepEqual(interaction.sent.map(sent => sent.type), ['reply']);
        });

        test('a bare role ID counts as the role', async () => {
            await run({ sub: 'group', options: { when: '1h', message: 'x', who: ROLE } });
            assert.equal((await Reminder.findOne().lean()).roleId, ROLE);
        });

        test('refusals', async () => {
            const cases = [
                [{ who: `<@&${ROLE}> <@&${ROLE2}>` }, {}, /One role per reminder/],
                [{ who: '@everyone' }, {}, /whole bazaar/],
                [{ who: `<@&${G}>` }, {}, /whole bazaar/],
                [{ who: 'nobody' }, {}, /Who should Ali remind/],
                [{ who: `<@${A}>` }, {}, /anyone else/],
                [{ who: `<@&${QUIET}>` }, {}, /isn't mentionable and you can't mention everyone/],
                [{ who: `<@&${QUIET}>` }, { memberPermissions: can(PermissionFlagsBits.SendMessages, PermissionFlagsBits.MentionEveryone) }, /Ali isn't allowed to mention everyone/],
                [{ who: `<@${B}>` }, { memberPermissions: can() }, /You can't speak in this channel yourself/],
                [{ who: `<@${B}>` }, { inGuild: false }, /need a server/],
            ];
            for (const [options, extra, pattern] of cases) {
                const interaction = await run({ sub: 'group', options: { when: '1h', message: 'x', ...options }, ...extra });
                const reply = last(interaction);
                assert.ok(isEphemeral(reply), options.who);
                assert.match(reply.content, pattern);
            }
            // after a deferral, the refusal replaces the "thinking" reply
            const late = await run({ sub: 'group', options: { when: '1h', message: 'x', who: `<@${BOT}>` } });
            assert.deepEqual(late.sent.map(sent => sent.type), ['defer', 'delete', 'followUp']);
            assert.equal(await Reminder.countDocuments(), 0);
        });

        test('an unmentionable role is fine for someone who may mention everyone', async () => {
            const both = can(PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.MentionEveryone);
            await run({ sub: 'group', options: { when: '1h', message: 'x', who: `<@&${QUIET}>` }, memberPermissions: both, appPermissions: both });
            assert.equal((await Reminder.findOne().lean()).roleId, QUIET);
        });
    });

    describe('buttons', () => {
        let id;
        beforeEach(async () => {
            await run({ sub: 'me', options: { when: '1h', message: 'buy milk' } });
            id = String((await Reminder.findOne().lean())._id);
        });

        test('someone who joined a personal reminder can count themselves out', async () => {
            await press(`remind_join_${id}`, B);
            assert.match(last(await press(`remind_leave_${id}`, B)).content, /Struck you off that one/);
            assert.deepEqual((await Reminder.findById(id).lean()).targets, [A]);
        });

        test('join, already, leave', async () => {
            assert.match(last(await press(`remind_join_${id}`, B)).content, /^Ali will ring for you too, <t:\d+:R>\.$/);
            assert.match(last(await press(`remind_join_${id}`, B)).content, /already in my book/);
            assert.match(last(await press(`remind_leave_${id}`, B)).content, /Struck you off that one/);
            assert.match(last(await press(`remind_leave_${id}`, B)).content, /not on that one/);
            assert.ok(isEphemeral(last(await press(`remind_join_${id}`, B))));
        });

        test('the last one out tears the page and takes the buttons off', async () => {
            const interaction = await press(`remind_leave_${id}`, A);
            assert.match(last(interaction).content, /nobody's left/);
            assert.deepEqual(interaction.message.edits, [{ components: [] }]);
            assert.equal((await Reminder.findById(id).lean()).status, 'cancelled');
        });

        test('cancel: creator and moderators only', async () => {
            assert.match(last(await press(`remind_cancel_${id}`, B)).content, /^nuh uh!/);
            // Manage Messages in another channel doesn't count
            await Reminder.updateOne({ _id: id }, { $set: { channelId: 'elsewhere' } });
            const outsider = await press(`remind_cancel_${id}`, B, { memberPermissions: can(PermissionFlagsBits.ManageMessages) });
            assert.match(last(outsider).content, /^nuh uh!/);
            await Reminder.updateOne({ _id: id }, { $set: { channelId: 'chan1' } });
            const mod = await press(`remind_cancel_${id}`, B, { memberPermissions: can(PermissionFlagsBits.ManageMessages) });
            assert.match(last(mod).content, /Torn out of the notebook: \*\*buy milk\*\*/);
            assert.equal((await Reminder.findById(id).lean()).cancelledBy, B);
            assert.deepEqual(mod.message.edits, [{ components: [] }]);
            assert.match(last(await press(`remind_cancel_${id}`, A)).content, /already torn out/);
            assert.match(last(await press(`remind_join_${id}`, B)).content, /already torn out/);
        });

        test('rung and stale buttons', async () => {
            await Reminder.updateOne({ _id: id }, { $set: { status: 'sent' } });
            assert.match(last(await press(`remind_join_${id}`, B)).content, /already rung/);
            assert.match(last(await press(`remind_cancel_${id}`, A)).content, /already rung/);
            assert.match(last(await press('remind_join_nope', B)).content, /gone stale/);
            assert.match(last(await press(`remind_explode_${id}`, B)).content, /gone stale/);
        });
    });

    describe('list and cancel', () => {
        test('the notebook page', async () => {
            assert.match(last(await run({ sub: 'list' })).content, /blank/);
            await run({ sub: 'me', options: { when: '1h', message: 'buy milk' } });
            await run({ sub: 'group', user: B, guild: fakeGuild({ cached: [B] }), options: { when: '2h', message: 'dnd prep', who: `<@${A}>` } });
            await Reminder.create({ guildId: G, channelId: 'chan1', creatorId: A, targets: [A], message: 'dentist', delivery: 'dm',
                dueAt: new Date(), status: 'failed', failReason: 'dms_closed', finishedAt: new Date() });
            await Reminder.create({ guildId: G, channelId: 'chan1', creatorId: A, targets: [A], message: 'vet', delivery: 'dm',
                dueAt: new Date(), status: 'failed', failReason: 'unreachable', finishedAt: new Date(Date.now() - 1000) });

            const reply = last(await run({ sub: 'list' }));
            assert.ok(isEphemeral(reply));
            assert.deepEqual(reply.allowedMentions, { parse: [] });
            const lines = reply.content.split('\n');
            assert.equal(lines[0], "📒 Ali's notebook, your page:");
            assert.match(lines[1], /^1\. <t:\d+:R> · buy milk$/);
            assert.equal(lines[2], "You're also on:");
            assert.match(lines[3], new RegExp(`^- <t:\\d+:R> · dnd prep \\(from <@${B}>\\)$`));
            assert.equal(lines[4], "-# Couldn't deliver:");
            assert.match(lines[5], /^-# - <t:\d+:R> · dentist \(your DMs were shut\)$/);
            assert.match(lines[6], /^-# - <t:\d+:R> · vet \(Ali couldn't get it to you by post\)$/);
        });

        test('a long page is cut short', async () => {
            await Reminder.insertMany(Array.from({ length: 25 }, (_, i) => ({
                guildId: G, channelId: 'c', creatorId: A, targets: [A], message: `${i} ${'x'.repeat(200)}`, dueAt: new Date(Date.now() + 3600e3),
            })));
            const { content } = last(await run({ sub: 'list' }));
            assert.ok(content.length <= 2000, `${content.length}`);
            assert.match(content, /-# …and \d+ more$/);
        });

        test('autocomplete and cancel', async () => {
            await run({ sub: 'me', options: { when: '2h', message: 'water plants' } });
            await run({ sub: 'me', options: { when: '1h', message: 'buy milk' } });
            await run({ sub: 'me', user: B, options: { when: '1h', message: 'not yours' } });

            const all = await fakeInteraction({ options: { focused: 'reminder', reminder: '' } });
            await remind.autocomplete(all);
            const choices = last(all).choices;
            assert.deepEqual(choices.map(choice => choice.name), ['in 1 h · buy milk', 'in 2 h · water plants']);

            const filtered = fakeInteraction({ options: { focused: 'reminder', reminder: 'WATER' } });
            await remind.autocomplete(filtered);
            assert.deepEqual(last(filtered).choices.map(choice => choice.name), ['in 2 h · water plants']);

            const cancel = await run({ sub: 'cancel', options: { reminder: choices[0].value } });
            assert.match(last(cancel).content, /^Torn out of the notebook: \*\*buy milk\*\*\.$/);
            assert.deepEqual(cancel.edits, [{ id: 'msg1', components: [] }]);
            assert.equal((await Reminder.findById(choices[0].value).lean()).status, 'cancelled');

            const theirs = String((await Reminder.findOne({ creatorId: B }).lean())._id);
            assert.match(last(await run({ sub: 'cancel', options: { reminder: theirs } })).content, /can't find that reminder/);
            assert.match(last(await run({ sub: 'cancel', options: { reminder: 'rubbish' } })).content, /can't find that reminder/);
        });
    });

    describe('timezone', () => {
        test('show, set, reset, refuse', async () => {
            assert.match(last(await run({ sub: 'timezone' })).content, /^Ali has you down for \*\*UTC\*\* \(it's \d\d:\d\d there now\)\./);

            assert.match(last(await run({ sub: 'timezone', options: { zone: 'europe/london' } })).content, /you live by \*\*Europe\/London\*\* now/);
            assert.equal((await UserPrefs.findOne({ userId: A }).lean()).timezone, 'Europe/London');
            assert.match(last(await run({ sub: 'timezone' })).content, /\*\*Europe\/London\*\*/);

            await run({ sub: 'timezone', options: { zone: 'UTC+2' } });
            assert.equal((await UserPrefs.findOne({ userId: A }).lean()).timezone, '+02:00');

            await run({ sub: 'timezone', options: { zone: 'UTC' } });
            assert.equal((await UserPrefs.findOne({ userId: A }).lean()).timezone, null);

            const bad = last(await run({ sub: 'timezone', options: { zone: 'Narnia' } }));
            assert.match(bad.content, /^-# error:\nAli has never heard of a place called "Narnia"/);
        });

        test('autocomplete', async () => {
            const zones = async (focused, value) => {
                const interaction = fakeInteraction({ options: { focused, [focused]: value } });
                await remind.autocomplete(interaction);
                return last(interaction).choices.map(choice => choice.value);
            };
            assert.ok((await zones('zone', 'london')).includes('Europe/London'));
            assert.equal((await zones('zone', '')).length, 25);
            assert.equal((await zones('zone', ''))[0], 'UTC');
            assert.equal((await zones('timezone', 'utc+5:30'))[0], '+05:30');
            assert.ok((await zones('timezone', 'new york')).includes('America/New_York'));
        });
    });
});
