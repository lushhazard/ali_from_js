const { SlashCommandBuilder, InteractionContextType, EmbedBuilder } = require('discord.js');
const respondWithGames = require('../../lib/gameAutocomplete');
const { RECORD_TYPES, MIN_HISTORY, getRecords, formatDay, joinNames } = require('../../lib/records');

const RECORD_COLOUR = 0xC9A227; // gold
// Discord's limits. Game names can be as long as a slash option allows, so cut anything that holds one.
const MAX_TITLE = 256;
const MAX_DESCRIPTION = 4096;
const MAX_MESSAGE = 2000;

const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// one line of the book: the value, who holds it and when
function describeEntry({ type, record }, showGame) {
    const { emoji, label, format } = RECORD_TYPES[type];
    if (!record) return `${emoji} ${label}\n-# not yet set`;
    let line = `${emoji} ${label}: **${format(record.value)}**`;
    if (type === 'busiestDay') return `${line}, ${formatDay(record.day)}`;
    if (showGame) line += ` of \`${record.gameName}\``;
    const holders = joinNames(record.holders.map(id => `<@${id}>`));
    const when = Math.floor(new Date(record.at).getTime() / 1000);
    return `${line}, ${holders} (<t:${when}:d>)`;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('records')
        .setContexts(InteractionContextType.Guild) // needs a server: reads interaction.guild
        .setDescription('Open the record book: the longest games, biggest tables and best streaks.')
        .addStringOption(option =>
            option.setName('game')
                .setDescription('A game\'s own records (leave empty for the whole server\'s)')
                .setAutocomplete(true)
                .setRequired(false)
        ),
    async autocomplete(interaction) {
        try {
            await respondWithGames(interaction);
        } catch (error) {
            console.error('Could not suggest games for /records:', error);
        }
    },
    async execute(interaction) {
        const guildId = interaction.guild.id;
        const gameName = interaction.options.getString('game')?.toLowerCase() ?? null;
        await interaction.deferReply();
        try {
            const book = await getRecords(guildId, gameName);
            if (!book.logCount) {
                const blank = gameName ? `My record book for \`${gameName}\` is still blank` : 'My record book is still blank';
                return interaction.editReply(cut(`${blank}, my friend. Go play!`, MAX_MESSAGE));
            }

            const lines = book.entries.map(entry => describeEntry(entry, gameName == null));
            if (gameName == null && book.topGame) {
                lines.push(`-# Try /records game:${book.topGame.gameName} for a game's own book.`);
            }
            const embed = new EmbedBuilder()
                .setColor(RECORD_COLOUR)
                .setTitle(cut(gameName ? `📜 The record book: ${gameName}` : '📜 The record book of the bazaar', MAX_TITLE))
                .setDescription(cut(lines.join('\n'), MAX_DESCRIPTION));
            if (book.entries.some(entry => entry.warmingUp)) {
                embed.setFooter({ text: `Records are announced once a game has been played ${MIN_HISTORY} times.` });
            }
            return interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
        } catch (error) {
            console.error(`Could not open the record book for ${gameName ?? 'the server'} in ${guildId}:`, error);
            return interaction.editReply('-# error: the record book is stuck shut. Ali apologizes, my friend.')
                .catch(replyError => console.error('Could not send the error reply:', replyError));
        }
    },
};
