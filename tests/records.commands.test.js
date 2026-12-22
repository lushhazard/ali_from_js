// /records and /recordadmin, driven with fake interactions against a real mongod
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');
const { dbSkip, connectTestDb, disconnectTestDb } = require('./helpers/db');
const GameLog = require('../models/gameLogSchema');
const GameDetails = require('../models/gameDetailsSchema');
const { getRecordsConfig } = require('../lib/records');
const records = require('../commands/general/records');
const recordAdmin = require('../commands/general/recordAdmin');

const G = 'cmdguild';

// just enough of a ChatInputCommandInteraction / AutocompleteInteraction
function fake({ group = null, sub = null, strings = {}, booleans = {}, channel = null, focused = null }) {
    const sent = [];
    const asMessage = message => (typeof message === 'string' ? { content: message } : message);
    const interaction = {
        sent,
        guild: { id: G, name: 'Test Bazaar', members: { me: { id: 'ali' } } },
        user: { id: 'admin' },
        deferred: false,
        replied: false,
        options: {
            getSubcommandGroup: () => group,
            getSubcommand: () => sub,
            getString: name => strings[name] ?? null,
            getBoolean: name => booleans[name] ?? null,
            getChannel: () => channel,
            getFocused: full => (full ? focused : focused.value),
        },
        reply: async message => { interaction.replied = true; sent.push(asMessage(message)); },
        deferReply: async () => { interaction.deferred = true; },
        editReply: async message => { sent.push(asMessage(message)); },
        respond: async choices => { sent.push({ choices }); },
    };
    return interaction;
}

const isEphemeral = message => message.flags === MessageFlags.Ephemeral;
let day = 0;
async function logGame(gameName, minutes, winners, losers) {
    day++;
    const log = await GameLog.create({
        guildId: G,
        gameName,
        gameDuration: minutes * 60,
        winners: winners.map(id => ({ playerId: id, playerName: id })),
        losers: losers.map(id => ({ playerId: id, playerName: id })),
        timestamp: new Date(Date.UTC(2026, 0, day, 20, 4)),
    });
    return String(log._id);
}

describe('record commands', { skip: dbSkip }, () => {
    let longest;

    before(async () => {
        await connectTestDb('recordcommands');
        await GameDetails.create({ guildId: G, gameName: 'catan' });
    });
    after(() => disconnectTestDb());

    describe('/records', () => {
        test('a blank book', async () => {
            const interaction = fake({ strings: { game: 'Catan' } });
            await records.execute(interaction);
            assert.equal(interaction.sent[0].content, 'My record book for `catan` is still blank, my friend. Go play!');
        });

        test('a game\'s book and the server\'s', async () => {
            await logGame('catan', 30, ['a'], ['b']);
            longest = await logGame('catan', 90, ['b'], ['a']);
            await logGame('catan', 45, ['a'], ['b']);

            const interaction = fake({ strings: { game: 'catan' } });
            await records.execute(interaction);
            const embed = interaction.sent[0].embeds[0].data;
            assert.equal(embed.title, '📜 The record book: catan');
            assert.match(embed.description, /🕰️ Longest game: \*\*1h 30m\*\*, <@b> and <@a> \(<t:\d+:d>\)/);
            assert.match(embed.description, /⚡ Quickest game: \*\*30m\*\*/);
            assert.match(embed.footer.text, /played 5 times/);
            assert.deepEqual(interaction.sent[0].allowedMentions, { parse: [] });

            const server = fake({});
            await records.execute(server);
            const serverEmbed = server.sent[0].embeds[0].data;
            assert.match(serverEmbed.description, /🏛️ Longest game in the bazaar: \*\*1h 30m\*\* of `catan`/);
            assert.match(serverEmbed.description, /🎲 Busiest day: \*\*1 game\*\*, 1 Jan 2026/);
            assert.match(serverEmbed.description, /-# Try \/records game:catan/);
        });
    });

    describe('/recordadmin message', () => {
        test('an unknown placeholder is refused, privately', async () => {
            const interaction = fake({ group: 'message', sub: 'set', strings: { record: 'longest', template: 'Go {winner}!' } });
            await recordAdmin.execute(interaction);
            assert.ok(isEphemeral(interaction.sent[0]));
            assert.match(interaction.sent[0].content, /^-# error: I don't know `\{winner\}`.*\{user\}, \{game\}/);
            assert.equal((await getRecordsConfig(G)).messages.longest, null);
        });

        test('a valid template is stored and previewed', async () => {
            const interaction = fake({ group: 'message', sub: 'set', strings: { record: 'longest', template: '{user} took {new}!\\nWow.' } });
            await recordAdmin.execute(interaction);
            assert.equal(
                interaction.sent[0].content,
                'Very well. When someone breaks the record for the longest game, I\'ll say:\n> <@admin> took 4h 5m!\n> Wow.',
            );
            assert.equal((await getRecordsConfig(G)).messages.longest, '{user} took {new}!\nWow.');
        });

        test('list, preview and reset', async () => {
            const list = fake({ group: 'message', sub: 'list' });
            await recordAdmin.execute(list);
            assert.match(list.sent[0].content, /\*\*Longest game\*\*\n> \{user\} took \{new\}!\n> Wow\./);
            assert.match(list.sent[0].content, /\*\*Busiest day\*\*\n-# \(Ali's own words\)/);

            const preview = fake({ group: 'message', sub: 'preview', strings: { record: 'busiestDay' } });
            await recordAdmin.execute(preview);
            assert.match(preview.sent[0].content, /something like:\n> 🎲 \*\*9 games\*\* today!/);

            const reset = fake({ group: 'message', sub: 'reset', strings: { record: 'longest' } });
            await recordAdmin.execute(reset);
            assert.equal(reset.sent[0].content, 'Back to my own words for the longest game, then.');
            assert.equal((await getRecordsConfig(G)).messages.longest, null);
        });
    });

    describe('/recordadmin settings', () => {
        test('announce', async () => {
            await recordAdmin.execute(fake({ sub: 'announce', booleans: { enabled: false } }));
            assert.equal((await getRecordsConfig(G)).announce, false);
            const on = fake({ sub: 'announce', booleans: { enabled: true } });
            await recordAdmin.execute(on);
            assert.equal(on.sent[0].content, 'Ali will announce every broken record, my friend!');
            assert.equal((await getRecordsConfig(G)).announce, true);
        });

        test('channel: refused without permission, saved with it, cleared without one', async () => {
            const channel = allowed => ({
                id: 'chan1',
                toString: () => '<#chan1>',
                permissionsFor: () => ({ has: () => allowed }),
            });
            const refused = fake({ sub: 'channel', channel: channel(false) });
            await recordAdmin.execute(refused);
            assert.equal(refused.sent[0].content, '-# error: I can\'t write in <#chan1>, my friend. Let me in first.');
            assert.equal((await getRecordsConfig(G)).channelId, null);

            await recordAdmin.execute(fake({ sub: 'channel', channel: channel(true) }));
            assert.equal((await getRecordsConfig(G)).channelId, 'chan1');

            await recordAdmin.execute(fake({ sub: 'channel' }));
            assert.equal((await getRecordsConfig(G)).channelId, null);
        });

        test('timezone: validated, stored as Intl spells it, and suggested', async () => {
            const bad = fake({ sub: 'timezone', strings: { zone: 'Mars/Olympus' } });
            await recordAdmin.execute(bad);
            assert.match(bad.sent[0].content, /^-# error: `Mars\/Olympus` isn't a timezone I know/);

            const good = fake({ sub: 'timezone', strings: { zone: 'europe/london' } });
            await recordAdmin.execute(good);
            assert.equal(good.sent[0].content, 'My days now start at midnight in Europe/London.');
            assert.equal((await getRecordsConfig(G)).timezone, 'Europe/London');

            const suggest = fake({ sub: 'timezone', focused: { name: 'zone', value: 'lond' } });
            await recordAdmin.autocomplete(suggest);
            assert.deepEqual(suggest.sent[0].choices, [{ name: 'Europe/London', value: 'Europe/London' }]);
            const many = fake({ sub: 'timezone', focused: { name: 'zone', value: '' } });
            await recordAdmin.autocomplete(many);
            assert.equal(many.sent[0].choices.length, 25);
        });
    });

    describe('/recordadmin void', () => {
        test('the entry list puts record holders first', async () => {
            const interaction = fake({ sub: 'void', strings: { game: 'catan' }, focused: { name: 'entry', value: '' } });
            await recordAdmin.autocomplete(interaction);
            const { choices } = interaction.sent[0];
            assert.equal(choices.length, 3);
            assert.ok(choices.every(choice => choice.name.length <= 100));
            // the 90-minute game holds the longest records; it's on 2 Jan at 20:04 UTC (London is UTC in winter)
            const holder = choices.find(choice => choice.value === longest);
            assert.equal(holder.name, '📜 2 Jan 20:04 · 1h 30m · 2 players · won by b');
        });

        test('void strikes it and names the new holders; unvoid puts it back', async () => {
            const struck = fake({ sub: 'void', strings: { game: 'catan', entry: longest, reason: 'timer left running' } });
            await recordAdmin.execute(struck);
            const content = struck.sent[0].content;
            assert.ok(!isEphemeral(struck.sent[0]));
            assert.match(content, /^Struck from the record book: `catan` on 2 Jan 20:04, 1h 30m, 2 players\./);
            assert.match(content, /The longest game of `catan` is now \*\*45m\*\* \(<@a> and <@b>\)\./);
            assert.match(content, /The longest game in the bazaar is now \*\*45m\*\* of `catan`/);
            assert.match(content, /-# Reason: timer left running\n-# The scoreboard and purses stay as they are\.$/);

            const list = fake({ sub: 'unvoid', strings: { game: 'catan' }, focused: { name: 'entry', value: '' } });
            await recordAdmin.autocomplete(list);
            assert.deepEqual(list.sent[0].choices.map(choice => choice.value), [longest]);

            const back = fake({ sub: 'unvoid', strings: { game: 'catan', entry: longest } });
            await recordAdmin.execute(back);
            assert.match(back.sent[0].content, /^Back in the record book: .*is now \*\*1h 30m\*\*/);
        });

        test('a game that changes nothing, and one that isn\'t there', async () => {
            const quick = (await GameLog.find({ guildId: G, gameName: 'catan', gameDuration: 45 * 60 }).lean())[0];
            const nothing = fake({ sub: 'void', strings: { game: 'catan', entry: String(quick._id) } });
            await recordAdmin.execute(nothing);
            assert.match(nothing.sent[0].content, /No records changed\./);

            // already voided, a typed-in id, the wrong game, and unvoiding one that isn't voided:
            // all refused privately, before anything is deferred in public
            const refusals = [
                { sub: 'void', strings: { game: 'catan', entry: String(quick._id) } },
                { sub: 'void', strings: { game: 'catan', entry: 'Nonsense typed by hand' } },
                { sub: 'void', strings: { game: 'chess', entry: longest } },
                { sub: 'unvoid', strings: { game: 'catan', entry: longest } },
            ];
            for (const options of refusals) {
                const interaction = fake(options);
                await recordAdmin.execute(interaction);
                assert.equal(interaction.deferred, false, JSON.stringify(options));
                assert.ok(isEphemeral(interaction.sent[0]), JSON.stringify(options));
                assert.equal(interaction.sent[0].content, '-# error: I can\'t find that game in my notebook, my friend. Pick one from the list.');
            }
            assert.equal((await GameLog.findById(longest).lean()).voidedAt, null);
        });
    });

    describe('/records with a very long game name', () => {
        const name = 'x'.repeat(3000);

        test('a blank book still fits in a message', async () => {
            const interaction = fake({ strings: { game: name } });
            await records.execute(interaction);
            assert.ok(interaction.sent[0].content.length <= 2000);
            assert.match(interaction.sent[0].content, /^My record book for `x+/);
        });

        test('the title and description are cut to Discord\'s limits', async () => {
            for (let i = 0; i < 3; i++) await logGame(name, 700, ['a'], ['b']); // the longest game, and the most played
            await logGame(name, 650, ['a'], ['b']);

            const interaction = fake({ strings: { game: name } });
            await records.execute(interaction);
            const embed = interaction.sent[0].embeds[0].data;
            assert.equal(embed.title.length, 256);
            assert.ok(embed.title.endsWith('…'));

            const server = fake({});
            await records.execute(server);
            const serverEmbed = server.sent[0].embeds[0].data;
            assert.ok(serverEmbed.description.length <= 4096);
            assert.match(serverEmbed.description, /^🏛️ Longest game in the bazaar: \*\*11h 40m\*\* of `x+/);
        });
    });

    describe('/recordadmin void entry list with a long history', () => {
        let marathon;
        let quickest;
        const recent = [];

        before(async () => {
            // the two oldest games hold the records, and 30 newer ones push them out of the 25 most recent
            marathon = await logGame('marathon', 600, ['a'], ['b']); // longest, biggest table, streak
            quickest = await logGame('marathon', 20, ['b'], ['a']); // quickest
            for (let i = 0; i < 30; i++) recent.push(await logGame('marathon', 30, i % 2 ? ['b'] : ['a'], i % 2 ? ['a'] : ['b']));
        });

        test('older record holders are pulled back in, first, and the list stays at 25', async () => {
            const interaction = fake({ sub: 'void', strings: { game: 'marathon' }, focused: { name: 'entry', value: '' } });
            await recordAdmin.autocomplete(interaction);
            const values = interaction.sent[0].choices.map(choice => choice.value);
            assert.equal(values.length, 25);
            // holders first, newest first, then the most recent games
            assert.deepEqual(values.slice(0, 2), [quickest, marathon]);
            assert.deepEqual(values.slice(2), recent.slice(-23).reverse());
            assert.ok(interaction.sent[0].choices.slice(0, 2).every(choice => choice.name.startsWith('📜 ')));
            assert.ok(interaction.sent[0].choices.slice(2).every(choice => !choice.name.startsWith('📜')));
        });

        test('the typed text filters the list', async () => {
            const long = fake({ sub: 'void', strings: { game: 'marathon' }, focused: { name: 'entry', value: '10H' } });
            await recordAdmin.autocomplete(long);
            assert.deepEqual(long.sent[0].choices.map(choice => choice.value), [marathon]);
            assert.match(long.sent[0].choices[0].name, /^📜 .* · 10h · 2 players · won by a$/);

            const none = fake({ sub: 'void', strings: { game: 'marathon' }, focused: { name: 'entry', value: 'won by nobody at all' } });
            await recordAdmin.autocomplete(none);
            assert.deepEqual(none.sent[0].choices, []);

            const noGame = fake({ sub: 'void', focused: { name: 'entry', value: '' } });
            await recordAdmin.autocomplete(noGame);
            assert.deepEqual(noGame.sent[0].choices, []);
        });
    });
});
