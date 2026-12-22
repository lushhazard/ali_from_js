const { SlashCommandBuilder, InteractionContextType, EmbedBuilder, MessageFlags, escapeMarkdown } = require('discord.js');
const { getWallet, formatSmooches } = require('../../lib/smooches');
const {
    getMilestoneConfig, getMilestoneSummary, takeOwedFor, returnOwed, setMilestonePings, progressBar,
} = require('../../lib/milestones');

const COLOUR = 0xC9A227; // bazaar gold

// summary: from getMilestoneSummary. self: viewing your own (adds the pings footer).
function buildMilestonesEmbed(summary, { displayName, self, pings, balance }) {
    const embed = new EmbedBuilder()
        .setColor(COLOUR)
        .setTitle(`💋 Smooch milestones for ${escapeMarkdown(displayName)}`.slice(0, 256));

    if (!summary.entries.length) {
        embed.setDescription(`This bazaar has no milestones yet, my friend. An admin can add some with /smoochadmin milestone add.`);
    } else {
        const lines = summary.entries.map(entry => {
            const label = escapeMarkdown(entry.label);
            if (!entry.reached) return `▫️ **${formatSmooches(entry.amount)}** · ${label}`;
            const date = entry.reachedAt ? ` · <t:${Math.floor(new Date(entry.reachedAt).getTime() / 1000)}:d>` : '';
            return `✅ **${formatSmooches(entry.amount)}** · ${label}${date}`;
        });
        embed.setDescription(lines.join('\n'));
        if (summary.next) {
            embed.addFields({
                name: `Next up: ${escapeMarkdown(summary.next.label)}`.slice(0, 256),
                value: `${progressBar(summary.progress)}  ${balance} / ${formatSmooches(summary.next.amount)} · ${formatSmooches(summary.next.remaining)} to go`,
            });
        } else {
            embed.addFields({ name: 'Next up', value: 'Every milestone reached. Ali is impressed.' });
        }
    }
    if (!summary.enabled) {
        embed.setDescription(`${embed.data.description}\n-# Milestone celebrations are switched off in this bazaar.`);
    }
    if (self) {
        embed.setFooter({ text: `Pings are ${pings ? 'on' : 'off'} · /milestones pings to change` });
    }
    return embed;
}

const OWED_LIMIT = 1900; // the reply's content, under Discord's 2000
const OWED_MORE_ROOM = 100; // kept free for the "and N more" line

// celebrations nobody announced yet, delivered on the member's own /milestones view.
// Returns { content, shown, rest }: the ones that didn't fit are in rest, to stay owed for next time.
function owedLines(owed, limit = OWED_LIMIT) {
    const lines = owed.map(record =>
        `🎉 You passed **${formatSmooches(record.amount)}** while Ali was looking the other way. Consider yourself celebrated, *${escapeMarkdown(record.label)}*!`);
    if (lines.join('\n').length <= limit) return { content: lines.join('\n'), shown: owed, rest: [] };

    let length = 0;
    let count = 0;
    while (count < lines.length && length + (count ? 1 : 0) + lines[count].length <= limit - OWED_MORE_ROOM) {
        length += (count ? 1 : 0) + lines[count].length;
        count++;
    }
    const rest = owed.slice(count);
    const more = `-# ...and ${rest.length} more. Ali will cheer for those next time you look, my friend.`;
    return { content: [...lines.slice(0, count), more].join('\n'), shown: owed.slice(0, count), rest };
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('milestones')
        .setDescription('Smooch milestones: the purse sizes Ali celebrates.')
        .addSubcommand(subcommand =>
            subcommand
                .setName('view')
                .setDescription('See which milestones a purse has reached, and how far the next one is')
                .addUserOption(option =>
                    option.setName('user')
                        .setDescription('Whose milestones to look at')
                        .setRequired(false)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('pings')
                .setDescription('Whether your own milestone announcements ping you, in this server')
                .addBooleanOption(option =>
                    option.setName('enabled')
                        .setDescription('Ping me?')
                        .setRequired(true)))
        .setContexts(InteractionContextType.Guild),
    buildMilestonesEmbed,
    owedLines,
    async execute(interaction) {
        const guildId = interaction.guild.id;
        const subcommand = interaction.options.getSubcommand();

        if (subcommand === 'pings') {
            const enabled = interaction.options.getBoolean('enabled');
            try {
                await setMilestonePings(guildId, interaction.user.id, enabled);
                return await interaction.reply({
                    content: enabled
                        ? `I'll make sure you hear the cheering, my friend.`
                        : `Very well, I'll still cheer for you, just without poking you.`,
                    flags: MessageFlags.Ephemeral,
                });
            } catch (error) {
                console.error(error);
                return interaction.reply(`-# error:\nI dropped my notebook of milestones... Ali apologizes for this inconvenience.`);
            }
        }

        const user = interaction.options.getUser('user') || interaction.user;
        const self = user.id === interaction.user.id;
        if (user.bot) {
            return interaction.reply({ content: `Ali doesn't count the purses of machines, my friend.`, flags: MessageFlags.Ephemeral });
        }

        let owed = [];
        try {
            const wallet = await getWallet(guildId, user.id);
            const config = await getMilestoneConfig(guildId);
            if (self) owed = await takeOwedFor(guildId, user.id, config);
            const summary = await getMilestoneSummary(guildId, user.id, wallet.balance, config);
            const member = self ? interaction.member : interaction.options.getMember('user');
            const embed = buildMilestonesEmbed(summary, {
                displayName: member?.displayName ?? user.displayName,
                self,
                pings: wallet.milestonePings !== false,
                balance: wallet.balance,
            });
            const { content, shown, rest } = owedLines(owed);
            owed = shown;
            // what doesn't fit in this reply stays owed for the next look
            await returnOwed(rest).catch(returnError => console.error('Could not keep the milestones owed:', returnError));
            await interaction.reply({ ...(content && { content }), embeds: [embed], allowedMentions: { parse: [] } });
        } catch (error) {
            console.error(error);
            // they were never celebrated, so keep them owed
            await returnOwed(owed).catch(returnError => console.error('Could not keep the milestones owed:', returnError));
            await interaction.reply(`-# error:\nI dropped my notebook of milestones... Ali apologizes for this inconvenience.`);
        }
    }
};
