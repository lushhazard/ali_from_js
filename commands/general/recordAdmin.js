const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, MessageFlags } = require('discord.js');
const {
    RECORD_TYPES, PLACEHOLDERS, MAX_TEMPLATE_LENGTH,
    getRecordsConfig, setRecordsSetting, validateRecordTemplate, renderTemplate, pickTemplate, sampleVars,
} = require('../../lib/records');

const MAX_MESSAGE_LENGTH = 2000;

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
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setContexts(InteractionContextType.Guild),
    async execute(interaction) {
        const group = interaction.options.getSubcommandGroup(false);
        const subcommand = interaction.options.getSubcommand();
        try {
            if (group === 'message') return await handleMessage(interaction, subcommand);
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
