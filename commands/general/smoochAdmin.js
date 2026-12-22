const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType } = require('discord.js');
const GameDetails = require('../../models/gameDetailsSchema');
const respondWithGames = require('../../lib/gameAutocomplete');
const { MAX_RANGE, getRange, describeRange, formatRange, formatSmooches, refundRound } = require('../../lib/smooches');

const gameOption = option =>
    option.setName('game')
        .setDescription('The game')
        .setAutocomplete(true)
        .setRequired(true);

module.exports = {
    data: new SlashCommandBuilder()
        .setName('smoochadmin')
        .setDescription('Manage Smooches in this server.')
        .addSubcommandGroup(group =>
            group
                .setName('range')
                .setDescription('How many Smooches a game pays out')
                .addSubcommand(subcommand =>
                    subcommand
                        .setName('set')
                        .setDescription('Set the Smooches a game pays a winner (losers get a quarter)')
                        .addStringOption(gameOption)
                        .addIntegerOption(option =>
                            option.setName('min')
                                .setDescription('Smallest award')
                                .setMinValue(0)
                                .setMaxValue(MAX_RANGE)
                                .setRequired(true))
                        .addIntegerOption(option =>
                            option.setName('max')
                                .setDescription('Largest award')
                                .setMinValue(0)
                                .setMaxValue(MAX_RANGE)
                                .setRequired(true)))
                .addSubcommand(subcommand =>
                    subcommand
                        .setName('reset')
                        .setDescription('Let Ali work out the range from how the game is played')
                        .addStringOption(gameOption)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('refundbets')
                .setDescription('Give back every stake on a round that will never be finished')
                .addStringOption(gameOption))
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setContexts(InteractionContextType.Guild),
    async autocomplete(interaction) {
        await respondWithGames(interaction);
    },
    async execute(interaction) {
        const guildId = interaction.guild.id;
        const group = interaction.options.getSubcommandGroup();
        const subcommand = interaction.options.getSubcommand();

        try {
            // every subcommand below this point is about one game
            const gameName = interaction.options.getString('game').toLowerCase();

            if (group === 'range' && subcommand === 'set') {
                const min = interaction.options.getInteger('min');
                const max = interaction.options.getInteger('max');
                if (min > max) {
                    return interaction.reply(`My friend, the smallest purse can't be bigger than the largest. Try again.`);
                }
                const result = await GameDetails.updateOne({ guildId, gameName }, { $set: { smoochRange: { min, max } } });
                if (!result.matchedCount) return replyUnknownGame(interaction, gameName);

                if (max === 0) {
                    return interaction.reply(`Very well. \`${gameName}\` will pay no Smooches from now on.`);
                }
                return interaction.reply(`Very well. From now on, a winner of \`${gameName}\` takes ${formatRange({ min, max })}.`);
            }

            if (group === 'range' && subcommand === 'reset') {
                const result = await GameDetails.updateOne({ guildId, gameName }, { $set: { smoochRange: null } });
                if (!result.matchedCount) return replyUnknownGame(interaction, gameName);

                const range = await getRange(guildId, gameName);
                return interaction.reply(`Back to my own judgement then. \`${gameName}\` pays ${describeRange(range)}.`);
            }

            if (subcommand === 'refundbets') {
                const result = await refundRound(guildId, gameName);
                if (!result) {
                    return interaction.reply(`There's no betting round on \`${gameName}\` to refund, my friend.`);
                }
                return interaction.reply(`I've handed back ${result.count} stake${result.count === 1 ? '' : 's'} (${formatSmooches(result.total)}) on \`${gameName}\`. The betting table is cleared.`);
            }
        } catch (error) {
            console.error(error);
            await interaction.reply(`-# error:\nMy notebook caught on fire, i'll fetch a new one... Ali apologizes for this inconvenience.`);
        }
    }
};

function replyUnknownGame(interaction, gameName) {
    return interaction.reply(`Im afraid \`${gameName}\` isn't registered in this bazaar yet my friend.`);
}
