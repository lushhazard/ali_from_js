const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, MessageFlags, ChannelType } = require('discord.js');
const mongoose = require('mongoose');
const GameLog = require('../../models/gameLogSchema');
const respondWithGames = require('../../lib/gameAutocomplete');
const {
    RECORD_TYPES, PLACEHOLDERS, MAX_TEMPLATE_LENGTH,
    getRecordsConfig, setRecordsSetting, validateRecordTemplate, renderTemplate, pickTemplate, sampleVars,
    loadLogs, computeRecords, voidLog, unvoidLog, formatDuration, formatCount, formatDay, joinNames,
} = require('../../lib/records');

const MAX_MESSAGE_LENGTH = 2000;
const TIMEZONES = (() => {
    const zones = Intl.supportedValuesOf('timeZone');
    return zones.includes('UTC') ? zones : ['UTC', ...zones];
})();

const recordOption = option =>
    option.setName('record')
        .setDescription('Which record')
        .setRequired(true)
        .addChoices(...Object.entries(RECORD_TYPES).map(([value, type]) => ({ name: type.choice, value })));

const gameOption = option =>
    option.setName('game')
        .setDescription('The game')
        .setAutocomplete(true)
        .setRequired(true);

const entryOption = option =>
    option.setName('entry')
        .setDescription('Which game (pick one from the list)')
        .setAutocomplete(true)
        .setRequired(true);

// every line as a Discord quote
const quote = text => text.split('\n').map(line => `> ${line}`).join('\n');
const cut = text => (text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : text);

// replies only the admin sees, which never ping anyone
function privately(interaction, content) {
    return interaction.reply({ content: cut(content), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

function templateError(result) {
    if (result.reason === 'placeholder') {
        const known = PLACEHOLDERS.map(key => `{${key}}`).join(', ');
        return `-# error: I don't know \`{${result.detail}}\`, my friend. I can fill in: ${known}.`;
    }
    if (result.reason === 'mention') {
        return '-# error: Ali doesn\'t shout across the whole bazaar. No @everyone or @here, please.';
    }
    return `-# error: that's a speech, not a toast. Keep it under ${MAX_TEMPLATE_LENGTH} characters, my friend.`;
}

async function handleMessage(interaction, subcommand) {
    const guildId = interaction.guild.id;
    const type = interaction.options.getString('record');
    const preview = template => renderTemplate(template, sampleVars(type, interaction.user.id, interaction.guild.name));

    if (subcommand === 'set') {
        const result = validateRecordTemplate(interaction.options.getString('template'));
        if (!result.ok) return privately(interaction, templateError(result));
        await setRecordsSetting(guildId, `messages.${type}`, result.text);
        return privately(interaction, `Very well. When someone breaks the record for ${RECORD_TYPES[type].phrase}, I'll say:\n${quote(preview(result.text))}`);
    }
    if (subcommand === 'reset') {
        await setRecordsSetting(guildId, `messages.${type}`, null);
        return privately(interaction, `Back to my own words for ${RECORD_TYPES[type].phrase}, then.`);
    }
    if (subcommand === 'preview') {
        const custom = (await getRecordsConfig(guildId)).messages[type];
        const intro = custom
            ? `When someone breaks the record for ${RECORD_TYPES[type].phrase}, I'll say:`
            : `When someone breaks the record for ${RECORD_TYPES[type].phrase}, I'll say something like:`;
        return privately(interaction, `${intro}\n${quote(preview(pickTemplate(type, custom)))}`);
    }
    // list
    const { messages } = await getRecordsConfig(guildId);
    const lines = Object.entries(RECORD_TYPES).map(([id, info]) =>
        `**${info.choice}**\n${messages[id] ? quote(messages[id]) : '-# (Ali\'s own words)'}`);
    return privately(interaction, lines.join('\n'));
}

// an IANA timezone name as Intl spells it, or null if it isn't one
function canonicalTimezone(zone) {
    try {
        return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
    } catch {
        return null;
    }
}

async function handleSettings(interaction, subcommand) {
    const guildId = interaction.guild.id;

    if (subcommand === 'announce') {
        const enabled = interaction.options.getBoolean('enabled');
        await setRecordsSetting(guildId, 'announce', enabled);
        return privately(interaction, enabled
            ? 'Ali will announce every broken record, my friend!'
            : 'Very well, I\'ll keep the record book to myself.');
    }
    if (subcommand === 'channel') {
        const channel = interaction.options.getChannel('channel');
        if (!channel) {
            await setRecordsSetting(guildId, 'channelId', null);
            return privately(interaction, 'Records will be announced under the finish summary again.');
        }
        const me = interaction.guild.members.me ?? await interaction.guild.members.fetchMe();
        const permissions = channel.permissionsFor?.(me);
        if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
            return privately(interaction, `-# error: I can't write in ${channel}, my friend. Let me in first.`);
        }
        await setRecordsSetting(guildId, 'channelId', channel.id);
        return privately(interaction, `Records will be announced in ${channel} from now on.`);
    }
    // timezone
    const zone = interaction.options.getString('zone').trim();
    const timezone = canonicalTimezone(zone);
    if (!timezone) {
        return privately(interaction, `-# error: \`${zone}\` isn't a timezone I know, my friend. Try something like \`Europe/London\`.`);
    }
    await setRecordsSetting(guildId, 'timezone', timezone);
    return privately(interaction, `My days now start at midnight in ${timezone}.`);
}

// ---- void and unvoid ----

const ENTRY_FIELDS = { gameDuration: 1, winners: 1, losers: 1, timestamp: 1 };

// '20 Dec 21:04' in the server's timezone
function formatWhen(date, timezone) {
    const options = { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
    let formatter;
    try {
        formatter = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: timezone });
    } catch {
        formatter = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' });
    }
    return formatter.format(new Date(date)).replace(',', '');
}

const playerCount = log => (log.winners?.length ?? 0) + (log.losers?.length ?? 0);

// '20 Dec 21:04 · 3h 12m · 4 players · won by Mira', for the entry autocomplete
function describeEntry(log, timezone, holdsRecord) {
    const winners = (log.winners ?? []).map(winner => winner.playerName);
    const label = [
        `${holdsRecord ? '📜 ' : ''}${formatWhen(log.timestamp, timezone)}`,
        formatDuration(log.gameDuration),
        formatCount(playerCount(log), 'player'),
        winners.length ? `won by ${joinNames(winners)}` : 'nobody won',
    ].join(' · ');
    return label.length > 100 ? `${label.slice(0, 99)}…` : label;
}

// the game's 25 most recent logs that can be voided (or unvoided). For void, logs holding a
// record come first, even older ones: a bogus record is usually what an admin wants to strike.
async function respondWithEntries(interaction) {
    const guildId = interaction.guild.id;
    const gameName = interaction.options.getString('game')?.toLowerCase();
    if (!gameName) return interaction.respond([]);
    const voided = interaction.options.getSubcommand() === 'unvoid';
    const { timezone } = await getRecordsConfig(guildId);

    const logs = await GameLog.find({ guildId, gameName, voidedAt: voided ? { $ne: null } : null }, ENTRY_FIELDS)
        .sort({ timestamp: -1, _id: -1 })
        .limit(25)
        .lean();
    let holders = new Set();
    if (!voided) {
        const book = computeRecords(await loadLogs(guildId), { timezone });
        holders = new Set([...book.values()].filter(record => record.gameName === gameName).map(record => String(record.logId)));
        const missing = [...holders].filter(id => !logs.some(log => String(log._id) === id));
        if (missing.length) {
            logs.push(...await GameLog.find({ _id: { $in: missing }, guildId, gameName, voidedAt: null }, ENTRY_FIELDS).lean());
        }
    }
    const holds = log => holders.has(String(log._id));
    logs.sort((a, b) => holds(b) - holds(a) || b.timestamp - a.timestamp);

    const typed = interaction.options.getFocused().toLowerCase();
    const choices = logs
        .map(log => ({ name: describeEntry(log, timezone, holds(log)), value: String(log._id) }))
        .filter(choice => choice.name.toLowerCase().includes(typed))
        .slice(0, 25); // Discord allows at most 25 choices
    return interaction.respond(choices);
}

// 'The longest game of `catan` is now **3h 12m** (<@a> and <@b>).'
function describeChange({ type, after }, gameName) {
    const info = RECORD_TYPES[type];
    const name = info.scope === 'game' ? `${info.phrase} of \`${gameName}\`` : info.phrase;
    const subject = name.charAt(0).toUpperCase() + name.slice(1);
    if (!after) return `${subject} is no longer set.`;
    let value = `**${info.format(after.value)}**`;
    if (type === 'longestOverall') value += ` of \`${after.gameName}\``;
    const who = type === 'busiestDay' ? formatDay(after.day) : joinNames(after.holders.map(id => `<@${id}>`));
    return `${subject} is now ${value} (${who}).`;
}

async function handleVoid(interaction, subcommand) {
    const guildId = interaction.guild.id;
    const gameName = interaction.options.getString('game').toLowerCase();
    const entry = interaction.options.getString('entry');
    const reason = interaction.options.getString('reason');
    const striking = subcommand === 'void';
    const notFound = '-# error: I can\'t find that game in my notebook, my friend. Pick one from the list.';

    // a cheap check first, so a wrong pick is refused privately instead of in front of the table
    const exists = mongoose.isObjectIdOrHexString(entry) && await GameLog.exists({
        _id: entry, guildId, gameName, voidedAt: striking ? null : { $ne: null },
    });
    if (!exists) return privately(interaction, notFound);
    await interaction.deferReply(); // public: the table should see that a game was struck

    const result = striking
        ? await voidLog(guildId, gameName, entry, interaction.user.id, reason)
        : await unvoidLog(guildId, gameName, entry);
    // only when another admin got there in the meantime
    if (!result.found) return interaction.editReply(notFound);

    const { timezone } = await getRecordsConfig(guildId);
    const { log } = result;
    const what = `\`${gameName}\` on ${formatWhen(log.timestamp, timezone)}, ${formatDuration(log.gameDuration)}, ${formatCount(playerCount(log), 'player')}`;
    const changes = result.changed.length
        ? result.changed.map(change => describeChange(change, gameName)).join(' ')
        : 'No records changed.';
    let content = `${striking ? 'Struck from the record book' : 'Back in the record book'}: ${what}. ${changes}`;
    if (striking && reason) content += `\n-# Reason: ${reason}`;
    content += '\n-# The scoreboard and purses stay as they are.';
    return interaction.editReply({ content: cut(content), allowedMentions: { parse: [] } });
}

function respondWithTimezones(interaction) {
    const typed = interaction.options.getFocused().toLowerCase();
    const choices = TIMEZONES.filter(zone => zone.toLowerCase().includes(typed)).slice(0, 25);
    return interaction.respond(choices.map(zone => ({ name: zone, value: zone })));
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('recordadmin')
        .setDescription('Manage the record book in this server.')
        .addSubcommandGroup(group =>
            group
                .setName('message')
                .setDescription('What Ali says when a record is broken')
                .addSubcommand(subcommand =>
                    subcommand
                        .setName('set')
                        .setDescription('Write your own announcement for a record')
                        .addStringOption(recordOption)
                        .addStringOption(option =>
                            option.setName('template')
                                .setDescription('Placeholders: {user} {game} {new} {old} {diff} {oldHolder} {oldGame} {server}. \\n for a new line.')
                                .setMaxLength(MAX_TEMPLATE_LENGTH)
                                .setRequired(true)))
                .addSubcommand(subcommand =>
                    subcommand
                        .setName('reset')
                        .setDescription('Go back to Ali\'s own words for a record')
                        .addStringOption(recordOption))
                .addSubcommand(subcommand =>
                    subcommand
                        .setName('preview')
                        .setDescription('See what Ali would say when a record is broken')
                        .addStringOption(recordOption))
                .addSubcommand(subcommand =>
                    subcommand
                        .setName('list')
                        .setDescription('Every record and its announcement')))
        .addSubcommand(subcommand =>
            subcommand
                .setName('announce')
                .setDescription('Turn record announcements on or off (records are kept either way)')
                .addBooleanOption(option =>
                    option.setName('enabled')
                        .setDescription('Announce broken records?')
                        .setRequired(true)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('channel')
                .setDescription('Where records are announced (leave empty for under the finish summary)')
                .addChannelOption(option =>
                    option.setName('channel')
                        .setDescription('The channel for announcements')
                        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                        .setRequired(false)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('timezone')
                .setDescription('Where the busiest day starts and ends')
                .addStringOption(option =>
                    option.setName('zone')
                        .setDescription('A timezone, like Europe/London')
                        .setAutocomplete(true)
                        .setRequired(true)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('void')
                .setDescription('Strike a bogus game from the record book (the scoreboard and purses stay)')
                .addStringOption(gameOption)
                .addStringOption(entryOption)
                .addStringOption(option =>
                    option.setName('reason')
                        .setDescription('Why it doesn\'t count')
                        .setMaxLength(200)
                        .setRequired(false)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('unvoid')
                .setDescription('Put a struck game back in the record book')
                .addStringOption(gameOption)
                .addStringOption(entryOption))
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setContexts(InteractionContextType.Guild),
    async autocomplete(interaction) {
        try {
            const focused = interaction.options.getFocused(true);
            if (focused.name === 'zone') return await respondWithTimezones(interaction);
            if (focused.name === 'game') return await respondWithGames(interaction);
            if (focused.name === 'entry') return await respondWithEntries(interaction);
        } catch (error) {
            console.error('Could not autocomplete /recordadmin:', error);
        }
    },
    async execute(interaction) {
        const group = interaction.options.getSubcommandGroup(false);
        const subcommand = interaction.options.getSubcommand();
        try {
            if (group === 'message') return await handleMessage(interaction, subcommand);
            if (['announce', 'channel', 'timezone'].includes(subcommand)) return await handleSettings(interaction, subcommand);
            if (subcommand === 'void' || subcommand === 'unvoid') return await handleVoid(interaction, subcommand);
        } catch (error) {
            console.error(`/recordadmin ${group ?? ''} ${subcommand} failed in ${interaction.guild.id}:`, error);
            const content = '-# error: my record book caught fire. Ali apologizes, my friend.';
            const reply = interaction.deferred || interaction.replied
                ? interaction.editReply({ content })
                : interaction.reply({ content, flags: MessageFlags.Ephemeral });
            await reply.catch(replyError => console.error('Could not send the error reply:', replyError));
        }
    },
};
