const { SlashCommandBuilder, InteractionContextType, MessageFlags } = require('discord.js');
const respondWithGames = require('../../lib/gameAutocomplete');
const { MAX_BET, placeBet, getRound, formatSmooches } = require('../../lib/smooches');

// bets mention players a lot; don't ping them every time
const noPings = { parse: [] };

const gameOption = option =>
    option.setName('game')
        .setDescription('The running game')
        .setAutocomplete(true)
        .setRequired(true);

module.exports = {
    data: new SlashCommandBuilder()
        .setName('bet')
        .setDescription('Bet Smooches on who wins a running game.')
        .addSubcommand(subcommand =>
            subcommand
                .setName('place')
                .setDescription('Back a player to win')
                .addStringOption(gameOption)
                .addUserOption(option =>
                    option.setName('player')
                        .setDescription('Who you think will win')
                        .setRequired(true))
                .addIntegerOption(option =>
                    option.setName('amount')
                        .setDescription('How many Smooches to put down')
                        .setMinValue(1)
                        .setMaxValue(MAX_BET)
                        .setRequired(true)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('list')
                .setDescription("See the pot and who's backing whom")
                .addStringOption(gameOption))
        .setContexts(InteractionContextType.Guild),
    async autocomplete(interaction) {
        // only games with a betting round
        await respondWithGames(interaction, { roundId: { $ne: null } });
    },
    async execute(interaction) {
        const gameName = interaction.options.getString('game').toLowerCase();
        try {
            if (interaction.options.getSubcommand() === 'place') {
                return await place(interaction, gameName);
            }
            return await list(interaction, gameName);
        } catch (error) {
            console.error(error);
            await interaction.reply(`-# error:\nI knocked over the betting table... Ali apologizes for this inconvenience. Check \`/wallet\` before trying again.`);
        }
    }
};

function refuse(interaction, content) {
    return interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: noPings });
}

async function place(interaction, gameName) {
    const player = interaction.options.getUser('player');
    const amount = interaction.options.getInteger('amount');

    if (player.bot) {
        return refuse(interaction, `You can't bet on me, my friend. Or on any of my kind.`);
    }

    const result = await placeBet(interaction.guild.id, gameName, interaction.user.id, player.id, amount);

    if (result.error === 'nogame') {
        return refuse(interaction, `Im afraid \`${gameName}\` isn't registered in this bazaar yet my friend.`);
    }
    if (result.error === 'noround') {
        return refuse(interaction, `There's no game of \`${gameName}\` running, my friend. The betting table opens with \`/startgame\`.`);
    }
    if (result.error === 'closed') {
        return refuse(interaction, `The betting table for \`${gameName}\` is closed, my friend. You'll have to wait for the next round.`);
    }
    if (result.error === 'otherpick') {
        return refuse(interaction, `You've already backed <@${result.pickId}> this round, my friend. Ali doesn't let anyone hedge their bets.`);
    }
    if (result.error === 'funds') {
        return refuse(interaction, `Your purse is too light for that, my friend. You have ${formatSmooches(result.balance)}.`);
    }

    const total = result.total > amount ? ` (${formatSmooches(result.total)} in total)` : '';
    return interaction.reply({
        content: `Done, my friend. ${formatSmooches(amount)} on <@${player.id}> in \`${gameName}\`${total}. Your purse now holds ${formatSmooches(result.balance)}.`,
        allowedMentions: noPings,
    });
}

async function list(interaction, gameName) {
    const round = await getRound(interaction.guild.id, gameName);
    if (!round) {
        return refuse(interaction, `There's no betting round on \`${gameName}\` right now, my friend.`);
    }

    const closes = Math.floor(new Date(round.betsCloseAt).getTime() / 1000);
    const status = new Date(round.betsCloseAt) > new Date()
        ? `Betting closes <t:${closes}:R>.`
        : 'The betting table is closed.';

    if (!round.bets.length) {
        return interaction.reply(`Nobody has put a single Smooch on \`${gameName}\` yet. ${status}`);
    }

    const picks = new Map();
    for (const bet of round.bets) {
        const pick = picks.get(bet.pickId) ?? { total: 0, bettors: new Set() };
        pick.total += bet.amount;
        pick.bettors.add(bet.bettorId);
        picks.set(bet.pickId, pick);
    }
    const pot = round.bets.reduce((sum, bet) => sum + bet.amount, 0);
    const lines = [...picks.entries()]
        .sort((a, b) => b[1].total - a[1].total)
        .map(([pickId, pick]) => {
            const count = pick.bettors.size;
            return `<@${pickId}>: ${formatSmooches(pick.total)} from ${count} bettor${count === 1 ? '' : 's'}`;
        });

    return interaction.reply({
        content: `💋 The pot for \`${gameName}\` holds **${formatSmooches(pot)}**. ${status}\n${lines.join('\n')}`,
        allowedMentions: noPings,
    });
}
