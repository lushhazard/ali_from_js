const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, MessageFlags, ChannelType } = require('discord.js');
const {
    RECORD_TYPES, PLACEHOLDERS, MAX_TEMPLATE_LENGTH,
    getRecordsConfig, setRecordsSetting, validateRecordTemplate, renderTemplate, pickTemplate, sampleVars,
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
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setContexts(InteractionContextType.Guild),
    async autocomplete(interaction) {
        try {
            const focused = interaction.options.getFocused(true);
            if (focused.name === 'zone') return await respondWithTimezones(interaction);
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
