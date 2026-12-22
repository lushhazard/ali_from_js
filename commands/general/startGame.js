const { SlashCommandBuilder, InteractionContextType } = require('discord.js');
const GameDetails = require('../../models/gameDetailsSchema');
const { openRound } = require('../../lib/smooches');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('startgame')
        .setContexts(InteractionContextType.Guild) // needs a server: reads interaction.guild
        .setDescription('Start a timer for a game in this server.')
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

        if (gameDetails.currentlyActive) {
            return interaction.reply({
                content: `A \`${gameName}\` game is already in progress!`,
            });
        }

        // Update game details in the database
        gameDetails.currentlyActive = true;
        gameDetails.gameTime = new Date();
        gameDetails.startedBy = interaction.user.id;
        await gameDetails.save();

        // the timer matters more than the betting table, so a failure here only costs the bets
        try {
            const { betsCloseAt } = await openRound(guildId, gameName);
            const closes = Math.floor(betsCloseAt.getTime() / 1000);
            return interaction.reply(`My pocket watch is ticking. The betting table is open until <t:${closes}:t>, my friend: \`/bet place\` to back a winner.`);
        } catch (error) {
            console.error(`Could not open a betting round for ${gameName} in ${guildId}:`, error);
            return interaction.reply(`My pocket watch is ticking.\n-# error: the betting table is stuck shut this round. Ali apologizes.`);
        }
    },
};
