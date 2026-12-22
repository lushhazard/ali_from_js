const GameDetails = require('../models/gameDetailsSchema');

// suggests this server's games for a `game` option. filter narrows the games, e.g. to running ones.
async function respondWithGames(interaction, filter = {}) {
    const typed = interaction.options.getFocused().toLowerCase();
    const games = await GameDetails.find({ guildId: interaction.guild.id, ...filter }, { gameName: 1 }).lean();
    const choices = games
        .map(game => game.gameName)
        .filter(name => name.startsWith(typed))
        .slice(0, 25); // Discord allows at most 25 choices
    await interaction.respond(choices.map(name => ({ name, value: name })));
}

module.exports = respondWithGames;
