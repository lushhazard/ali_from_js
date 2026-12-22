const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, MessageFlags, ChannelType, escapeMarkdown } = require('discord.js');
const GameDetails = require('../../models/gameDetailsSchema');
const respondWithGames = require('../../lib/gameAutocomplete');
const { MAX_RANGE, getRange, describeRange, formatRange, formatSmooches, refundRound } = require('../../lib/smooches');
const milestones = require('../../lib/milestones');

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
        .addSubcommandGroup(milestoneGroup)
        .addSubcommand(subcommand =>
            subcommand
                .setName('refundbets')
                .setDescription('Give back every stake on a round that will never be finished')
                .addStringOption(gameOption))
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setContexts(InteractionContextType.Guild),
    async autocomplete(interaction) {
        if (interaction.options.getFocused(true).name === 'amount') {
            try {
                await respondWithMilestones(interaction);
            } catch (error) {
                // autocomplete can't be replied to
                console.error('Milestone autocomplete failed:', error);
            }
            return;
        }
        await respondWithGames(interaction);
    },
    async execute(interaction) {
        const guildId = interaction.guild.id;
        const group = interaction.options.getSubcommandGroup();
        const subcommand = interaction.options.getSubcommand();

        try {
            if (group === 'milestone') return await runMilestone(interaction, subcommand);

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
            const failure = `-# error:\nMy notebook caught on fire, i'll fetch a new one... Ali apologizes for this inconvenience.`;
            if (interaction.replied || interaction.deferred) await interaction.followUp(failure);
            else await interaction.reply(failure);
        }
    }
};

function replyUnknownGame(interaction, gameName) {
    return interaction.reply(`Im afraid \`${gameName}\` isn't registered in this bazaar yet my friend.`);
}

// ---- /smoochadmin milestone ----

// a function declaration, so the builder at the top of the file can use it
function milestoneAmount(option, { autocomplete = false } = {}) {
    option.setName('amount')
        .setDescription('The milestone, in Smooches')
        .setRequired(true);
    if (autocomplete) return option.setAutocomplete(true);
    return option.setMinValue(1).setMaxValue(milestones.MAX_AMOUNT);
}

function milestoneGroup(group) {
    return group
        .setName('milestone')
        .setDescription('The purse sizes Ali celebrates')
        .addSubcommand(subcommand =>
            subcommand
                .setName('add')
                .setDescription('Add a milestone')
                .addIntegerOption(option => milestoneAmount(option))
                .addStringOption(option =>
                    option.setName('label')
                        .setDescription('A title for whoever reaches it, e.g. Silk Trader')
                        .setMaxLength(milestones.MAX_LABEL))
                .addStringOption(option =>
                    option.setName('message')
                        .setDescription('What Ali says: {user} {name} {amount} {balance} {label}, \\n for a new line')
                        .setMaxLength(milestones.MAX_MESSAGE)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('edit')
                .setDescription("Change a milestone's label or message")
                .addIntegerOption(option => milestoneAmount(option, { autocomplete: true }))
                .addStringOption(option =>
                    option.setName('label')
                        .setDescription('A new title')
                        .setMaxLength(milestones.MAX_LABEL))
                .addStringOption(option =>
                    option.setName('message')
                        .setDescription('A new message: {user} {name} {amount} {balance} {label}, \\n for a new line')
                        .setMaxLength(milestones.MAX_MESSAGE))
                .addBooleanOption(option =>
                    option.setName('default_message')
                        .setDescription("Go back to Ali's generic message")))
        .addSubcommand(subcommand =>
            subcommand
                .setName('remove')
                .setDescription('Remove a milestone (who reached it is remembered)')
                .addIntegerOption(option => milestoneAmount(option, { autocomplete: true })))
        .addSubcommand(subcommand =>
            subcommand
                .setName('list')
                .setDescription("See this server's milestones and their messages"))
        .addSubcommand(subcommand =>
            subcommand
                .setName('channel')
                .setDescription('Where Ali announces milestones (leave empty for wherever they happen)')
                .addChannelOption(option =>
                    option.setName('channel')
                        .setDescription('The announcement channel')
                        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('enable')
                .setDescription('Turn milestone celebrations on or off')
                .addBooleanOption(option =>
                    option.setName('enabled')
                        .setDescription('Celebrate milestones?')
                        .setRequired(true)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('reset')
                .setDescription("Go back to Ali's own ladder (who reached what is remembered)"));
}

// '500 S · Silk Trader' → 500, matched on the amount or the label
async function respondWithMilestones(interaction) {
    const typed = String(interaction.options.getFocused()).trim().toLowerCase();
    const { entries } = await milestones.getMilestoneConfig(interaction.guild.id);
    const choices = entries
        .filter(entry => !typed || String(entry.amount).includes(typed) || entry.label.toLowerCase().includes(typed))
        .slice(0, 25) // Discord allows at most 25 choices
        .map(entry => ({ name: `${formatSmooches(entry.amount)} · ${entry.label}`.slice(0, 100), value: entry.amount }));
    await interaction.respond(choices);
}

const refuse = (interaction, content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

// the reply to a refused add or edit, or null if it wasn't refused
function refusalFor(result, amount) {
    switch (result.error) {
    case 'duplicate': return `There's already a milestone at ${formatSmooches(amount)}, my friend. Use /smoochadmin milestone edit to change it.`;
    case 'full': return `Twenty-five milestones is all my notebook has room for, my friend. Remove one first.`;
    case 'unknown': return `I have no milestone at ${formatSmooches(amount)}, my friend.`;
    case 'placeholder': return `I don't know \`{${result.detail}}\`, my friend. I can fill in: ${milestones.PLACEHOLDERS.map(key => `{${key}}`).join(', ')}.`;
    case 'length': return `That's more of a speech than a cheer, my friend. Keep it under ${milestones.MAX_MESSAGE} characters.`;
    case 'mention': return `Ali won't wake the whole bazaar for one purse, my friend. Leave out @everyone and @here.`;
    case 'label': return `A title needs between 1 and ${milestones.MAX_LABEL} characters, my friend.`;
    case 'amount': return `A milestone has to be between 1 and ${formatSmooches(milestones.MAX_AMOUNT)}, my friend.`;
    case 'nothing': return `Change what, my friend? Give me a label or a message.`;
    default: return null;
    }
}

// the entry's message as the admin would hear it, with themselves as the member
function preview(interaction, entry) {
    return milestones.renderBlock([entry], {
        user: `<@${interaction.user.id}>`,
        name: escapeMarkdown(interaction.member?.displayName ?? interaction.user.displayName),
        balance: formatSmooches(entry.amount),
    });
}

const noPings = { parse: [] };

async function runMilestone(interaction, subcommand) {
    const guildId = interaction.guild.id;
    const amount = interaction.options.getInteger('amount');

    if (subcommand === 'add') {
        const result = await milestones.addMilestone(guildId, {
            amount,
            label: interaction.options.getString('label'),
            message: interaction.options.getString('message'),
        });
        if (result.error) return refuse(interaction, refusalFor(result, amount));
        const { entry, backfilled } = result;
        let content = `Noted in the ledger, my friend: **${formatSmooches(entry.amount)}**, *${escapeMarkdown(entry.label)}*.`;
        if (backfilled) {
            content += ` ${backfilled} merchant${backfilled === 1 ? '' : 's'} already carr${backfilled === 1 ? 'ies' : 'y'} that much, so I've written them in quietly.`;
        }
        content += ` Here's how it'll sound:\n${preview(interaction, entry)}`;
        return interaction.reply({ content, allowedMentions: noPings });
    }

    if (subcommand === 'edit') {
        const message = interaction.options.getString('message');
        const useDefault = interaction.options.getBoolean('default_message');
        if (message != null && useDefault) {
            return refuse(interaction, `A new message or the default one, my friend. Not both.`);
        }
        const result = await milestones.editMilestone(guildId, amount, {
            label: interaction.options.getString('label'),
            message: useDefault ? '' : message,
        });
        if (result.error) return refuse(interaction, refusalFor(result, amount));
        const { entry } = result;
        const content = `Rewritten in the ledger, my friend: **${formatSmooches(entry.amount)}**, *${escapeMarkdown(entry.label)}*. Here's how it'll sound:\n${preview(interaction, entry)}`;
        return interaction.reply({ content, allowedMentions: noPings });
    }

    if (subcommand === 'remove') {
        const result = await milestones.removeMilestone(guildId, amount);
        if (result.error) return refuse(interaction, refusalFor(result, amount));
        return interaction.reply(`Struck out: **${formatSmooches(amount)}**. Those who reached it keep their memories, my friend.`);
    }

    if (subcommand === 'list') {
        const [config, counts] = await Promise.all([milestones.getMilestoneConfig(guildId), milestones.countReached(guildId)]);
        const where = config.channelId ? `announced in <#${config.channelId}>` : 'announced where the Smooches land';
        const header = `**Milestones in this bazaar**${config.isDefault ? " (Ali's own ladder)" : ''}\n`
            + `Celebrations are **${config.enabled ? 'on' : 'off'}**, ${where}.`;
        const blocks = config.entries.map(entry => {
            const count = counts.get(entry.amount) ?? 0;
            const template = entry.message ? escapeMarkdown(entry.message).replace(/\n/g, '\\n') : "*Ali's generic message*";
            return `**${formatSmooches(entry.amount)}** · ${escapeMarkdown(entry.label)} · reached by ${count}\n-# ${template}`;
        });
        if (!blocks.length) blocks.push(`No milestones at all, my friend. Add one with /smoochadmin milestone add.`);
        const [first, ...rest] = milestones.packMessages([header, ...blocks]);
        await interaction.reply({ content: first, flags: MessageFlags.Ephemeral, allowedMentions: noPings });
        for (const content of rest) {
            await interaction.followUp({ content, flags: MessageFlags.Ephemeral, allowedMentions: noPings });
        }
        return;
    }

    if (subcommand === 'channel') {
        const chosen = interaction.options.getChannel('channel');
        if (!chosen) {
            await milestones.setMilestoneChannel(guildId, null);
            return interaction.reply(`I'll celebrate milestones wherever the Smooches land, my friend.`);
        }
        const channel = interaction.guild.channels.cache.get(chosen.id) ?? await interaction.guild.channels.fetch(chosen.id);
        const canSpeak = channel?.permissionsFor(interaction.client.user)
            ?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]);
        if (!canSpeak) {
            return refuse(interaction, `I can't speak in that channel, my friend. Give me a channel where I'm allowed to talk.`);
        }
        await milestones.setMilestoneChannel(guildId, channel.id);
        return interaction.reply(`From now on I'll shout milestones in ${channel}.`);
    }

    if (subcommand === 'enable') {
        const enabled = interaction.options.getBoolean('enabled');
        await milestones.setMilestonesEnabled(guildId, enabled);
        return interaction.reply(enabled
            ? `The fanfare is back, my friend!`
            : `Very well, no more milestone fanfare in this bazaar. Ali will celebrate quietly, in his heart.`);
    }

    if (subcommand === 'reset') {
        await milestones.resetMilestones(guildId);
        return interaction.reply(`Back to Ali's own ladder of milestones, my friend.`);
    }
}
