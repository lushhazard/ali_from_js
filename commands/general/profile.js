const { SlashCommandBuilder, InteractionContextType, MessageFlags, AttachmentBuilder, escapeMarkdown } = require('discord.js');
// called through the module, so tests can replace them
const profiles = require('../../lib/profile');
const { buildProfileEmbed, PROFILE_IMAGE } = require('../../lib/profileEmbed');

const ERROR_LINE = `-# error:\nMy notebook fell into the spice barrel... Ali apologizes, my friend. Try again in a moment.`;

module.exports = {
    data: new SlashCommandBuilder()
        .setName('profile')
        .setDescription('Open Ali\'s notebook to a member\'s page in this server.')
        .addUserOption(option =>
            option.setName('user')
                .setDescription('Whose page to read (you, by default)')
                .setRequired(false)
        )
        .addBooleanOption(option =>
            option.setName('private')
                .setDescription('Only you can see it')
                .setRequired(false)
        )
        .setContexts(InteractionContextType.Guild),
    async execute(interaction) {
        const user = interaction.options.getUser('user') ?? interaction.user;
        const self = user.id === interaction.user.id;
        const hidden = interaction.options.getBoolean('private') ?? false;

        if (user.id === interaction.client.user.id) {
            return interaction.reply({ content: `Ali's own page? A merchant never shows his ledger, my friend.`, flags: MessageFlags.Ephemeral });
        }
        if (user.bot) {
            return interaction.reply({ content: `Bots don't get a page in my notebook, my friend. They never pay for their tea.`, flags: MessageFlags.Ephemeral });
        }

        // null when they've left the server. It can also be the raw API member, so read it defensively.
        const member = self ? interaction.member : interaction.options.getMember('user');
        const name = member?.displayName ?? member?.nick ?? user.displayName;
        const joined = member?.joinedAt ?? member?.joined_at ?? null;
        const avatarURL = member?.displayAvatarURL?.({ size: 128 }) ?? user.displayAvatarURL({ size: 128 });

        try {
            // the queries (and later the graph) can take longer than Discord's 3 seconds
            await interaction.deferReply(hidden ? { flags: MessageFlags.Ephemeral } : {});

            const profile = await profiles.getProfile(interaction.guild.id, user.id, { createWallet: self });
            if (profile.isEmpty) {
                return await interaction.editReply(`I have no notes on *${escapeMarkdown(name)}* in this bazaar yet, my friend. Perhaps they're shy.`);
            }

            // a graph that fails to draw only costs the image
            const image = await Promise.resolve()
                .then(() => profiles.renderProfileChart(profile.history, name))
                .catch(error => {
                    console.error('profile: chart failed', error);
                    return null;
                });
            const { embed } = buildProfileEmbed(profile, {
                name,
                avatarURL,
                color: member?.displayColor ?? 0,
                joinedAt: joined ? new Date(joined) : null,
                inGuild: !!member,
                self,
                hasImage: !!image,
            });

            await interaction.editReply({
                embeds: [embed],
                files: image ? [new AttachmentBuilder(image, { name: PROFILE_IMAGE })] : [],
            });
        } catch (error) {
            console.error(`profile: could not show ${user.id} in ${interaction.guild?.id}:`, error);
            const send = interaction.deferred || interaction.replied
                ? interaction.editReply({ content: ERROR_LINE, embeds: [], files: [] })
                : interaction.reply({ content: ERROR_LINE, flags: MessageFlags.Ephemeral });
            await send.catch(replyError => console.error('profile: could not send the error reply:', replyError));
        }
    },
};
