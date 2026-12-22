const { SlashCommandBuilder, InteractionContextType } = require('discord.js');
const { getWallet, formatSmooches } = require('../../lib/smooches');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('wallet')
        .setDescription('See how many Smooches are in a purse in this server.')
        .addUserOption(option =>
            option.setName('user')
                .setDescription('Whose purse to peek into')
                .setRequired(false)
        )
        .setContexts(InteractionContextType.Guild),
    async execute(interaction) {
        const user = interaction.options.getUser('user') || interaction.user;
        const self = user.id === interaction.user.id;

        if (user.bot) {
            return interaction.reply(`Ali's purse is none of your business, my friend.`);
        }

        try {
            const wallet = await getWallet(interaction.guild.id, user.id);
            const balance = `**${formatSmooches(wallet.balance)}**`;
            const headline = self
                ? `Your purse holds ${balance}, my friend. Spend them wisely... or don't.`
                : `*${user.displayName}*'s purse holds ${balance}.`;

            let details = `-# Earned from games: ${formatSmooches(wallet.totalAwarded)}`;
            if (wallet.totalBetWon || wallet.totalBetLost) {
                details += ` · Won on bets: ${formatSmooches(wallet.totalBetWon)} · Lost on bets: ${formatSmooches(wallet.totalBetLost)}`;
            }

            await interaction.reply(`${headline}\n${details}`);
        } catch (error) {
            console.error(error);
            await interaction.reply(`-# error:\nI dropped my purse and the Smooches rolled everywhere... Ali apologizes for this inconvenience.`);
        }
    }
};
