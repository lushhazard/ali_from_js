const {
    SlashCommandBuilder, InteractionContextType, MessageFlags, PermissionFlagsBits,
    ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const reminders = require('../../lib/reminders');
const { parseWhen, isValidZone } = require('../../lib/reminderTime');
const { wake } = require('../../lib/reminderScheduler');
const UserPrefs = require('../../models/userPrefsSchema');

const { MAX_MESSAGE, MAX_TARGETS, MAX_PENDING_PER_USER, MAX_PENDING_PER_GUILD, noPings } = reminders;

const PARSE_ERRORS = {
    empty: "Ali can't read that time, my friend. Try `10m`, `2h30m`, `3d`, `18:30` or `2027-01-05 18:30`.",
    unrecognised: "Ali can't read that time, my friend. Try `10m`, `2h30m`, `3d`, `18:30` or `2027-01-05 18:30`.",
    bare_number: '10 what, my friend? Minutes? Camels? Try `10m`.',
    long_unit: 'Months and years are too slippery for my notebook, my friend. Use days (`30d`) or a date (`2027-01-05 18:30`).',
    ambiguous_date: "Is that the 5th of January or the 1st of May? Ali won't guess. Use `2027-01-05`.",
    no_time: 'What time on that day, my friend? Try `2027-01-05 18:30`.',
    bad_date: "That date isn't on any calendar Ali sells, my friend.",
    past: "That moment has already passed, my friend. Even Ali can't sell you yesterday.",
    too_soon: 'Give Ali at least a minute, my friend. Even the fastest camel needs a head start.',
    too_far: 'A year is as far as my notebook goes, my friend.',
    bad_timezone: 'Ali has lost track of your timezone, my friend. Set it again with `/remind timezone`.',
};

const LIMIT_ERRORS = {
    user_limit: `Your page is full, my friend: ${MAX_PENDING_PER_USER} reminders waiting. Cancel one with \`/remind cancel\` first.`,
    guild_limit: `This bazaar has ${MAX_PENDING_PER_GUILD} reminders waiting already. Ali's notebook needs a rest.`,
    too_many_targets: `That's more than ${MAX_TARGETS} people, my friend. Ali's voice only carries so far.`,
};

const whenOption = option =>
    option.setName('when')
        .setDescription('When: 10m, 2h30m, 3d, 18:30, tomorrow 9am, 2027-01-05 18:30')
        .setMaxLength(100)
        .setRequired(true);
const messageOption = option =>
    option.setName('message')
        .setDescription('What Ali should remind you about')
        .setMaxLength(MAX_MESSAGE)
        .setRequired(true);

module.exports = {
    data: new SlashCommandBuilder()
        .setName('remind')
        .setDescription('Ali writes it in her notebook and rings when it comes due.')
        .addSubcommand(subcommand =>
            subcommand
                .setName('me')
                .setDescription('Remind yourself about something')
                .addStringOption(whenOption)
                .addStringOption(messageOption)
                .addBooleanOption(option =>
                    option.setName('private')
                        .setDescription('Deliver it by DM, and keep the confirmation to yourself')))
        .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM),
    async execute(interaction) {
        try {
            const subcommand = interaction.options.getSubcommand();
            if (subcommand === 'me') return await remindMe(interaction);
        } catch (error) {
            console.error(error);
            const content = '-# error:\nAli dropped her notebook... try again in a moment, my friend.';
            try {
                if (interaction.replied || interaction.deferred) {
                    await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
                } else {
                    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
                }
            } catch (replyError) {
                console.error('Could not send the error reply:', replyError);
            }
        }
    },
};

// ---- replies ----

// an ephemeral refusal. After a public deferReply, the "thinking" message is swapped for it.
async function refuse(interaction, text) {
    const payload = { content: `-# error:\n${text}`, flags: MessageFlags.Ephemeral, allowedMentions: noPings };
    if (interaction.deferred) {
        await interaction.deleteReply().catch(err => console.error('Could not delete the deferred reply:', err.message));
        return interaction.followUp(payload);
    }
    return interaction.reply(payload);
}

const seconds = date => Math.floor(new Date(date).getTime() / 1000);
const dueText = date => `<t:${seconds(date)}:R> (<t:${seconds(date)}:F>)`;

// one line, at most `max` characters
function shortText(text, max) {
    const line = String(text).replace(/\s+/g, ' ').trim();
    return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

function joinAnd(items) {
    if (items.length <= 1) return items.join('');
    return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function buttonsFor(reminder, { leave }) {
    const id = String(reminder._id);
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`remind_join_${id}`).setLabel('Remind me too').setEmoji('🔔').setStyle(ButtonStyle.Secondary),
    );
    if (leave) {
        row.addComponents(new ButtonBuilder().setCustomId(`remind_leave_${id}`).setLabel('Count me out').setStyle(ButtonStyle.Secondary));
    }
    row.addComponents(new ButtonBuilder().setCustomId(`remind_cancel_${id}`).setLabel('Cancel').setStyle(ButtonStyle.Danger));
    return [row];
}

// send the confirmation. The reminder already exists (its _id is in the buttons), so if
// the reply fails, delete it again rather than leave a reminder nobody was told about.
async function confirm(interaction, reminder, { content, components = [], ephemeral = false }) {
    let messageId = null;
    try {
        if (interaction.deferred) {
            const message = await interaction.editReply({ content, components, allowedMentions: noPings });
            messageId = message.id;
        } else {
            const response = await interaction.reply({
                content,
                components,
                allowedMentions: noPings,
                withResponse: true,
                ...(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
            });
            messageId = response?.resource?.message?.id ?? null;
        }
    } catch (err) {
        await reminders.deleteReminder(reminder._id).catch(deleteErr => console.error('Could not undo the reminder:', deleteErr));
        throw err;
    }
    if (messageId && components.length) {
        await reminders.setMessageId(reminder._id, messageId)
            .catch(err => console.error(`Could not save the message of reminder ${reminder._id}:`, err));
    }
    wake(reminder.dueAt);
}

// ---- shared checks ----

// the zone for this reminder: the option, else the saved one, else UTC
async function resolveZone(interaction) {
    const prefs = await UserPrefs.findOne({ userId: interaction.user.id }).lean();
    if (!prefs?.timezone) return { zone: 'UTC' };
    if (!isValidZone(prefs.timezone)) {
        return { zone: 'UTC', note: "-# Ali couldn't use your saved timezone, so this is UTC." };
    }
    return { zone: prefs.timezone };
}

// -> { dueAt, note } or { error: text }
async function readWhen(interaction) {
    const zone = await resolveZone(interaction);
    if (zone.error) return zone;
    const parsed = parseWhen(interaction.options.getString('when', true), { timeZone: zone.zone });
    if (parsed.error) return { error: PARSE_ERRORS[parsed.error] ?? PARSE_ERRORS.unrecognised };
    return { dueAt: parsed.dueAt, note: zone.note ?? null };
}

function readMessage(interaction) {
    return interaction.options.getString('message', true).trim();
}

// can Ali post in this channel later? (a normal message, not an interaction reply)
function botCanPost(interaction) {
    const perms = interaction.appPermissions;
    if (!perms) return true;
    const send = interaction.channel?.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
    return perms.has([PermissionFlagsBits.ViewChannel, send]);
}

const CANT_POST = "Ali can't speak in this channel. Try `private:true`, or ask a mod for my permissions.";
const EMPTY_MESSAGE = 'Remind you about what, my friend? The message is empty.';

// ---- /remind me ----

async function remindMe(interaction) {
    const message = readMessage(interaction);
    if (!message) return refuse(interaction, EMPTY_MESSAGE);
    const when = await readWhen(interaction);
    if (when.error) return refuse(interaction, when.error);

    const inGuild = interaction.inGuild();
    const isPrivate = interaction.options.getBoolean('private') ?? false;
    const delivery = isPrivate || !inGuild ? 'dm' : 'channel';
    if (delivery === 'channel' && !botCanPost(interaction)) return refuse(interaction, CANT_POST);

    const created = await reminders.createReminder({
        guildId: interaction.guildId ?? null,
        channelId: interaction.channelId,
        creatorId: interaction.user.id,
        targets: [interaction.user.id],
        message,
        whenInput: interaction.options.getString('when', true),
        delivery,
        dueAt: when.dueAt,
    });
    if (created.error) return refuse(interaction, LIMIT_ERRORS[created.error]);
    const { reminder } = created;

    let content;
    if (!inGuild) content = `I'll find you here <t:${seconds(reminder.dueAt)}:R>, my friend.`;
    else if (isPrivate) content = `Ali will slip a note under your door ${dueText(reminder.dueAt)}. Nobody else needs to know.`;
    else content = `Noted in my little book, my friend: **${shortText(message, 200)}**, ${dueText(reminder.dueAt)}.`;
    if (when.note) content += `\n${when.note}`;

    await confirm(interaction, reminder, {
        content,
        components: delivery === 'channel' ? buttonsFor(reminder, { leave: false }) : [],
        ephemeral: isPrivate && inGuild,
    });
}
