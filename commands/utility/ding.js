const { SlashCommandBuilder, InteractionContextType } = require('discord.js');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('ding')
        .setContexts(InteractionContextType.Guild) // needs a server: reads interaction.member
        .setDescription('Replies with Dong!'),
    async execute(interaction) {
        await interaction.reply(`Dong. Did you want something?\n
-# This command was run by ${interaction.user.username}, who joined on ${interaction.member.joinedAt}.\n
-# Current guild is ${interaction.guild.name} which has ${interaction.guild.memberCount} members.`);
    },
};
