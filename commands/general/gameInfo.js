const { SlashCommandBuilder, InteractionContextType } = require('discord.js');
const GameDetails = require('../../models/gameDetailsSchema');
const { getRange, describeRange } = require('../../lib/smooches');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('info')
        .setContexts(InteractionContextType.Guild) // needs a server: reads interaction.guild
        .setDescription('Get info on a game registered on this server')
        .addStringOption(option =>
            option.setName('game')
                .setDescription('The name of the game')
                .setAutocomplete(true)
                .setRequired(true)
        ),
    async autocomplete(interaction) {
        // autocomplete game suggestions
        const guildId = interaction.guild.id;
        const games = await GameDetails.find({ guildId });
        let choices = games.map(game => game.gameName);
        const focusedOption = interaction.options.getFocused(true);
        const filtered = choices.filter(choice => choice.startsWith(focusedOption.value));
        await interaction.respond(
            filtered.slice(0, 25).map(choice => ({ name: choice, value: choice })),
        );
    },
    async execute(interaction) {
        const gameName = interaction.options.getString('game').toLowerCase();
        const guildId = interaction.guild.id;
        const gameDetails = await GameDetails.findOne({ guildId, gameName });
        if (!gameDetails) {
            return interaction.reply({
                content: `The game \`${gameName}\` is not registered yet my friend. Please register it first.`,
            });
        }
        const pins = gameDetails.savedInfo;
        const pinText = pins.map((pin, index) => `${index + 1}. ${pin}`).join('\n');
        let purse = '';
        try {
            const range = await getRange(guildId, gameName, gameDetails);
            purse = `\n-# Purse: ${describeRange(range)}`;
        } catch (error) {
            // the info is still worth showing without the purse
            console.error(`Could not work out the smooch range for ${gameName}:`, error);
        }
        return interaction.reply({
            content:
                `Here is all the info i have on \`${gameName}\`:
-# Description: ${gameDetails.description}${purse}
${pinText}`,
        });
    }
}
