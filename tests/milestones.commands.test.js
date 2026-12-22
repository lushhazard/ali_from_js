// /milestones and /smoochadmin milestone, run with fake interactions against a real mongod
const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const s = require('../lib/smooches');
const m = require('../lib/milestones');
const Wallet = require('../models/walletSchema');
const Ledger = require('../models/smoochLedgerSchema');
const GuildConfig = require('../models/guildConfigSchema');
const MilestoneReached = require('../models/milestoneReachedSchema');
const milestonesCommand = require('../commands/general/milestones');
const smoochAdmin = require('../commands/general/smoochAdmin');

const G = 'guild_cmd';

// just enough of a chat-input or autocomplete interaction for these two commands
function fakeInteraction({ group = null, subcommand, options = {}, focused = null, userId = 'admin', channels = {} }) {
    const replies = [];
    const interaction = {
        guildId: G,
        guild: {
            id: G,
            channels: {
                cache: new Map(Object.entries(channels)),
                fetch: async id => channels[id] ?? null,
            },
        },
        user: { id: userId, displayName: `user_${userId}`, bot: false },
        member: { displayName: `member_${userId}` },
        client: { user: { id: 'ali' } },
        replied: false,
        replies,
        options: {
            getSubcommandGroup: () => group,
            getSubcommand: () => subcommand,
            getInteger: name => options[name] ?? null,
            getString: name => options[name] ?? null,
            getBoolean: name => options[name] ?? null,
            getChannel: name => options[name] ?? null,
            getUser: name => options[name] ?? null,
            getMember: () => null,
            getFocused: full => (full ? focused : focused.value),
        },
        reply: async payload => { interaction.replied = true; replies.push(payload); },
        followUp: async payload => { replies.push(payload); },
        respond: async choices => { replies.push(choices); },
    };
    return interaction;
}

const text = payload => (typeof payload === 'string' ? payload : payload.content);
const ephemeral = payload => typeof payload === 'object' && payload.flags !== undefined;
const admin = (subcommand, options = {}, extra = {}) =>
    fakeInteraction({ group: 'milestone', subcommand, options, ...extra });

describe('milestone commands', { skip: dbSkip }, () => {
    before(() => connectTestDb('milestone_commands'));
    after(async () => {
        m._unsubscribe();
        await disconnectTestDb();
    });
    beforeEach(() => Promise.all([Wallet, Ledger, GuildConfig, MilestoneReached].map(model => model.deleteMany({}))));

    test('add: a preview with the admin as the member, and nobody pinged', async () => {
        await Wallet.create({ guildId: G, userId: 'rich', balance: 900 });
        const interaction = admin('add', { amount: 750, label: 'Velvet Merchant', message: '{user} ({name}) hit {amount}!' });
        await smoochAdmin.execute(interaction);
        const [reply] = interaction.replies;
        assert.equal(reply.content, 'Noted in the ledger, my friend: **750 S**, *Velvet Merchant*. 1 merchant already carries that much, '
            + "so I've written them in quietly. Here's how it'll sound:\n<@admin> (member\\_admin) hit 750 S!");
        assert.deepEqual(reply.allowedMentions, { parse: [] });
        assert.ok(!ephemeral(reply));
    });

    test('refusals are ephemeral and in Ali\'s voice', async () => {
        const cases = [
            [{ amount: 500 }, /There's already a milestone at 500 S/],
            [{ amount: 300, message: '{winner}' }, /I don't know `\{winner\}`, my friend\. I can fill in: \{user\}, \{name\}, \{amount\}, \{balance\}, \{label\}\./],
            [{ amount: 300, message: '@here' }, /Leave out @everyone and @here/],
        ];
        for (const [options, pattern] of cases) {
            const interaction = admin('add', options);
            await smoochAdmin.execute(interaction);
            assert.match(text(interaction.replies[0]), pattern);
            assert.ok(ephemeral(interaction.replies[0]));
        }
        const edit = admin('edit', { amount: 500 });
        await smoochAdmin.execute(edit);
        assert.match(text(edit.replies[0]), /Change what, my friend\?/);
        const unknown = admin('remove', { amount: 750 });
        await smoochAdmin.execute(unknown);
        assert.equal(text(unknown.replies[0]), 'I have no milestone at 750 S, my friend.');
    });

    test('edit back to the default message previews the generic text', async () => {
        const interaction = admin('edit', { amount: 500, default_message: true });
        await smoochAdmin.execute(interaction);
        assert.match(interaction.replies[0].content, /<@admin>'s purse just passed \*\*500 S\*\*! The bazaar takes note/);
    });

    test('list is ephemeral and shows the templates and counts', async () => {
        await Wallet.create({ guildId: G, userId: 'p', balance: 300 });
        await m.syncMilestones(G, 'p', 300);
        const interaction = admin('list');
        await smoochAdmin.execute(interaction);
        const all = interaction.replies.map(text).join('\n');
        assert.ok(interaction.replies.every(ephemeral));
        assert.match(all, /Ali's own ladder/);
        assert.match(all, /\*\*100 S\*\* · A Jingling Pouch · reached by 1/);
        assert.match(all, /\*\*500 S\*\* · Silk Trader · reached by 0/);
        assert.ok(interaction.replies.every(reply => text(reply).length <= 2000));
    });

    test('channel: refused where Ali cannot speak, saved where he can, cleared without one', async () => {
        const channel = (id, canSpeak) => ({ id, permissionsFor: () => ({ has: () => canSpeak }), toString: () => `<#${id}>` });
        const mute = channel('mute', false);
        const loud = channel('loud', true);
        const channels = { mute, loud };

        const refused = admin('channel', { channel: { id: 'mute' } }, { channels });
        await smoochAdmin.execute(refused);
        assert.ok(ephemeral(refused.replies[0]));
        assert.equal((await m.getMilestoneConfig(G)).channelId, null);

        const saved = admin('channel', { channel: { id: 'loud' } }, { channels });
        await smoochAdmin.execute(saved);
        assert.equal(text(saved.replies[0]), "From now on I'll shout milestones in <#loud>.");
        assert.equal((await m.getMilestoneConfig(G)).channelId, 'loud');

        const cleared = admin('channel');
        await smoochAdmin.execute(cleared);
        assert.equal((await m.getMilestoneConfig(G)).channelId, null);
    });

    test('enable and reset', async () => {
        await smoochAdmin.execute(admin('enable', { enabled: false }));
        assert.equal((await m.getMilestoneConfig(G)).enabled, false);
        await smoochAdmin.execute(admin('remove', { amount: 100 }));
        const reset = admin('reset');
        await smoochAdmin.execute(reset);
        assert.equal(text(reset.replies[0]), "Back to Ali's own ladder of milestones, my friend.");
        const config = await m.getMilestoneConfig(G);
        assert.equal(config.isDefault, true);
        assert.equal(config.enabled, false);
    });

    test('amount autocomplete matches amounts and labels, as "amount S · label"', async () => {
        const byLabel = fakeInteraction({ subcommand: 'edit', group: 'milestone', focused: { name: 'amount', value: 'silk' } });
        await smoochAdmin.autocomplete(byLabel);
        assert.deepEqual(byLabel.replies[0], [{ name: '500 S · Silk Trader', value: 500 }]);
        const byAmount = fakeInteraction({ subcommand: 'edit', group: 'milestone', focused: { name: 'amount', value: '00' } });
        await smoochAdmin.autocomplete(byAmount);
        assert.equal(byAmount.replies[0].length, 6); // 100, 500, 1000, 2500, 5000, 10000
    });

    test('/milestones view: the embed, with owed celebrations on top for yourself', async () => {
        await MilestoneReached.create({
            guildId: G, userId: 'me', amount: 100, label: 'A Jingling Pouch',
            reachedAt: new Date(Date.now() - 60 * 60 * 1000), balanceThen: 120, reason: 'award', batch: 'b',
        });
        await Wallet.create({ guildId: G, userId: 'me', balance: 120 });
        const interaction = fakeInteraction({ subcommand: 'view', userId: 'me' });
        await milestonesCommand.execute(interaction);
        const [reply] = interaction.replies;
        assert.match(reply.content, /^🎉 You passed \*\*100 S\*\* while Ali was looking the other way/);
        assert.deepEqual(reply.allowedMentions, { parse: [] });
        const embed = reply.embeds[0].toJSON();
        assert.equal(embed.title, '💋 Smooch milestones for member\\_me');
        assert.match(embed.description, /^✅ \*\*100 S\*\*/);
        assert.equal(embed.fields[0].name, 'Next up: Market Regular');
        assert.equal(embed.footer.text, 'Pings are on · /milestones pings to change');

        // delivered once
        const again = fakeInteraction({ subcommand: 'view', userId: 'me' });
        await milestonesCommand.execute(again);
        assert.equal(again.replies[0].content, undefined);
    });

    test('/milestones view with a long owed list: the reply fits, and the rest stays owed', async () => {
        const old = new Date(Date.now() - 60 * 60 * 1000);
        for (let i = 1; i <= 18; i++) {
            const amount = 20000 + i;
            await m.addMilestone(G, { amount, label: `${'L'.repeat(36)}${i}`.slice(0, 40) });
            await MilestoneReached.create({ guildId: G, userId: 'me', amount, reachedAt: old, balanceThen: 30000, batch: `b${i}` });
        }
        await Wallet.create({ guildId: G, userId: 'me', balance: 30000 });
        const interaction = fakeInteraction({ subcommand: 'view', userId: 'me' });
        await milestonesCommand.execute(interaction);
        const { content } = interaction.replies[0];
        assert.ok(content.length <= 2000, `${content.length}`);
        const shown = content.split('\n').filter(line => line.startsWith('🎉')).length;
        assert.match(content, /\.\.\.and \d+ more\./);
        assert.equal(await MilestoneReached.countDocuments({ guildId: G, userId: 'me', silent: false, announcedAt: null }), 18 - shown);
    });

    test('/milestones view of someone else, and of a bot', async () => {
        const other = { id: 'other', displayName: 'Other', bot: false };
        const interaction = fakeInteraction({ subcommand: 'view', userId: 'me', options: { user: other } });
        await milestonesCommand.execute(interaction);
        const embed = interaction.replies[0].embeds[0].toJSON();
        assert.equal(embed.title, '💋 Smooch milestones for Other');
        assert.equal(embed.footer, undefined);

        const bot = fakeInteraction({ subcommand: 'view', options: { user: { id: 'b', bot: true } } });
        await milestonesCommand.execute(bot);
        assert.equal(text(bot.replies[0]), "Ali doesn't count the purses of machines, my friend.");
        assert.ok(ephemeral(bot.replies[0]));
    });

    test('/milestones pings turns the ping off and on', async () => {
        const off = fakeInteraction({ subcommand: 'pings', userId: 'q', options: { enabled: false } });
        await milestonesCommand.execute(off);
        assert.ok(ephemeral(off.replies[0]));
        assert.equal((await Wallet.findOne({ guildId: G, userId: 'q' }).lean()).milestonePings, false);
        await milestonesCommand.execute(fakeInteraction({ subcommand: 'pings', userId: 'q', options: { enabled: true } }));
        assert.equal((await Wallet.findOne({ guildId: G, userId: 'q' }).lean()).milestonePings, true);
    });

    test('/smoochadmin range still reads its game', async () => {
        const interaction = fakeInteraction({ group: 'range', subcommand: 'reset', options: { game: 'Nope' } });
        await smoochAdmin.execute(interaction);
        assert.match(text(interaction.replies[0]), /`nope` isn't registered/);
    });
});
