const {
    SlashCommandBuilder, InteractionContextType, MessageFlags, PermissionFlagsBits,
    ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const reminders = require('../../lib/reminders');
const {
    parseWhen, isValidZone, formatDuration, normaliseTimeZone, parseOffset, formatOffset, allTimeZones, wallClock,
} = require('../../lib/reminderTime');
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
const timezoneOption = option =>
    option.setName('timezone')
        .setDescription('Timezone for clock times, just this once (default: yours from /remind timezone, else UTC)')
        .setMaxLength(100)
        .setAutocomplete(true);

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
                        .setDescription('Deliver it by DM, and keep the confirmation to yourself'))
                .addStringOption(timezoneOption))
        .addSubcommand(subcommand =>
            subcommand
                .setName('group')
                .setDescription('Remind several people, and maybe one role, in this channel')
                .addStringOption(whenOption)
                .addStringOption(messageOption)
                .addStringOption(option =>
                    option.setName('who')
                        .setDescription('Mention the people (and at most one role) to remind. You are included.')
                        .setMaxLength(1000)
                        .setRequired(true))
                .addStringOption(timezoneOption))
        .addSubcommand(subcommand =>
            subcommand
                .setName('list')
                .setDescription("See your page in Ali's notebook"))
        .addSubcommand(subcommand =>
            subcommand
                .setName('cancel')
                .setDescription('Tear one of your reminders out of the notebook')
                .addStringOption(option =>
                    option.setName('reminder')
                        .setDescription('Which one')
                        .setAutocomplete(true)
                        .setRequired(true)))
        .addSubcommand(subcommand =>
            subcommand
                .setName('timezone')
                .setDescription('See or set the timezone Ali reads your clock times in')
                .addStringOption(option =>
                    option.setName('zone')
                        .setDescription('e.g. Europe/London, America/New_York, UTC+2. UTC resets it.')
                        .setMaxLength(100)
                        .setAutocomplete(true)))
        .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM),
    handleButton,
    async autocomplete(interaction) {
        const focused = interaction.options.getFocused(true);
        if (focused.name === 'reminder') return autocompleteReminders(interaction, focused.value);
        if (focused.name === 'zone' || focused.name === 'timezone') return autocompleteZones(interaction, focused.value);
        return interaction.respond([]);
    },
    async execute(interaction) {
        try {
            const subcommand = interaction.options.getSubcommand();
            if (subcommand === 'me') return await remindMe(interaction);
            if (subcommand === 'group') return await remindGroup(interaction);
            if (subcommand === 'list') return await list(interaction);
            if (subcommand === 'cancel') return await cancel(interaction);
            if (subcommand === 'timezone') return await timezone(interaction);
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

// every channel reminder gets all three: anyone who joins needs a way back out
function buttonsFor(reminder) {
    const id = String(reminder._id);
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`remind_join_${id}`).setLabel('Remind me too').setEmoji('🔔').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`remind_leave_${id}`).setLabel('Count me out').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`remind_cancel_${id}`).setLabel('Cancel').setStyle(ButtonStyle.Danger),
    )];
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

const unknownZone = text => `Ali has never heard of a place called "${shortText(text, 60)}". Try something like Europe/London or UTC+2.`;

// the zone for this reminder: the option, else the saved one, else UTC
async function resolveZone(interaction) {
    const option = interaction.options.getString('timezone');
    if (option) {
        const normalised = normaliseTimeZone(option);
        return normalised ? { zone: normalised.zone } : { error: unknownZone(option) };
    }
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

const sendFlag = interaction => (interaction.channel?.isThread?.()
    ? PermissionFlagsBits.SendMessagesInThreads
    : PermissionFlagsBits.SendMessages);

// can Ali post in this channel later? (a normal message, not an interaction reply)
function botCanPost(interaction) {
    const perms = interaction.appPermissions;
    if (!perms) return true;
    return perms.has([PermissionFlagsBits.ViewChannel, sendFlag(interaction)]);
}

// slash commands work in channels where you can't talk; Ali shouldn't post for you there
function memberCanPost(interaction) {
    const perms = interaction.memberPermissions;
    if (!perms) return true;
    return perms.has(sendFlag(interaction));
}

// -> a refusal text, or null if a channel reminder may ring here
function channelProblem(interaction, { group }) {
    if (!memberCanPost(interaction)) {
        return group
            ? "You can't speak in this channel yourself, my friend, so Ali won't ring here for you. Try a channel where you can."
            : "You can't speak in this channel yourself, my friend, so Ali won't ring here for you. Try `private:true`.";
    }
    if (!botCanPost(interaction)) return CANT_POST;
    return null;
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
    const problem = delivery === 'channel' ? channelProblem(interaction, { group: false }) : null;
    if (problem) return refuse(interaction, problem);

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
        components: delivery === 'channel' ? buttonsFor(reminder) : [],
        ephemeral: isPrivate && inGuild,
    });
}

// ---- /remind group ----

function skippedLine({ away, blind, bots }) {
    const mention = ids => joinAnd(ids.map(id => `<@${id}>`));
    const parts = [];
    if (blind.length) parts.push(`${mention(blind)} (can't see this channel)`);
    if (away.length) parts.push(`${mention(away)} (not in this bazaar)`);
    if (bots.length) parts.push(`${mention(bots)} (Ali doesn't remind machines)`);
    return parts.length ? `-# Left out ${joinAnd(parts)}.` : '';
}

async function remindGroup(interaction) {
    if (!interaction.inGuild() || !interaction.guild) {
        return refuse(interaction, "Group reminders need a server, my friend. It's just you and me here.");
    }
    const { guild, channel } = interaction;
    const creatorId = interaction.user.id;
    const message = readMessage(interaction);
    if (!message) return refuse(interaction, EMPTY_MESSAGE);

    const who = interaction.options.getString('who', true);
    const everyone = "Ali won't ring the whole bazaar at once, my friend. Mention some people, or one role.";
    if (/@(everyone|here)\b/i.test(who)) return refuse(interaction, everyone);
    const parsed = reminders.parseTargets(who);
    // a bare ID can be a role's as well as a user's
    const isRole = id => guild.roles.cache.has(id);
    const userIds = parsed.userIds.filter(id => !isRole(id));
    const roleIds = [...new Set([...parsed.roleIds, ...parsed.userIds.filter(isRole)])];
    if (roleIds.includes(guild.id)) return refuse(interaction, everyone);
    if (roleIds.length > reminders.MAX_ROLES) {
        return refuse(interaction, 'One role per reminder, my friend. Ali can only shout one name at a time.');
    }
    if (!userIds.length && !roleIds.length) {
        return refuse(interaction, 'Who should Ali remind? Mention some people or a role in `who`.');
    }

    const when = await readWhen(interaction);
    if (when.error) return refuse(interaction, when.error);
    const problem = channelProblem(interaction, { group: true });
    if (problem) return refuse(interaction, problem);

    let role = null;
    if (roleIds.length) {
        role = guild.roles.cache.get(roleIds[0]) ?? await guild.roles.fetch(roleIds[0]).catch(() => null);
        if (!role) return refuse(interaction, "Ali can't find that role in this bazaar, my friend.");
        // Discord's own rule: an unmentionable role pings only for those who may mention everyone
        if (!role.mentionable) {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.MentionEveryone)) {
                return refuse(interaction, `Ali can't ping <@&${role.id}> for you: that role isn't mentionable and you can't mention everyone here.`);
            }
            if (!interaction.appPermissions?.has(PermissionFlagsBits.MentionEveryone)) {
                return refuse(interaction, `Ali can't ping <@&${role.id}>: that role isn't mentionable and Ali isn't allowed to mention everyone here.`);
            }
        }
    }

    // each member not in the cache is a REST call, so take the slow path behind a deferred reply
    const others = userIds.filter(id => id !== creatorId);
    if (others.some(id => !guild.members.cache.has(id))) await interaction.deferReply();
    const members = await Promise.all(others.map(id => guild.members.fetch(id).catch(() => null)));

    const targets = [creatorId];
    const skipped = { away: [], blind: [], bots: [] };
    others.forEach((id, i) => {
        const member = members[i];
        if (!member) skipped.away.push(id);
        else if (member.user.bot) skipped.bots.push(id);
        else if (channel && !channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)) skipped.blind.push(id);
        else targets.push(id);
    });
    const leftOut = skippedLine(skipped);
    if (targets.length === 1 && !role) {
        return refuse(interaction, `Ali couldn't find anyone else to remind, my friend.${leftOut ? `\n${leftOut}` : ''}`);
    }
    if (targets.length > MAX_TARGETS) return refuse(interaction, LIMIT_ERRORS.too_many_targets);

    const created = await reminders.createReminder({
        guildId: guild.id,
        channelId: interaction.channelId,
        creatorId,
        targets,
        roleId: role?.id ?? null,
        message,
        whenInput: interaction.options.getString('when', true),
        delivery: 'channel',
        dueAt: when.dueAt,
    });
    if (created.error) return refuse(interaction, LIMIT_ERRORS[created.error]);
    const { reminder } = created;

    const names = joinAnd([...targets.map(id => `<@${id}>`), ...(role ? [`<@&${role.id}>`] : [])]);
    let content = `Noted for ${names}: **${shortText(message, 200)}**, ${dueText(reminder.dueAt)}. Anyone else can join with the button.`;
    if (leftOut) content += `\n${leftOut}`;
    if (when.note) content += `\n${when.note}`;

    await confirm(interaction, reminder, { content, components: buttonsFor(reminder) });
}

// ---- /remind list ----

const LIST_LIMIT = 1900; // leaves room for the "…and N more" line under Discord's 2000

function describeCreated(reminder) {
    if (reminders.isPersonal(reminder)) return reminder.delivery === 'dm' ? ' (private)' : '';
    const others = reminder.targets.filter(id => id !== reminder.creatorId).length;
    const people = reminder.targets.includes(reminder.creatorId)
        ? (others ? `you + ${others}` : 'you')
        : `${reminder.targets.length} ${reminder.targets.length === 1 ? 'person' : 'people'}`;
    return ` (${[...(reminder.targets.length ? [people] : []), ...(reminder.roleId ? [`<@&${reminder.roleId}>`] : [])].join(', ')})`;
}

function failureReason(reminder) {
    if (reminder.failReason === 'dms_closed') return 'your DMs were shut';
    if (reminder.failReason === 'gave_up') return 'Ali kept dozing off mid-delivery';
    if (reminder.failReason === 'unreachable') {
        return reminder.delivery === 'dm' ? "Ali couldn't get it to you by post" : "Ali couldn't reach the channel or anyone's DMs";
    }
    return "Ali couldn't deliver it";
}

async function list(interaction) {
    const { created, on, failed } = await reminders.listForUser(interaction.user.id, interaction.guildId ?? null);
    if (!created.length && !on.length && !failed.length) {
        return interaction.reply({
            content: 'Your page in my notebook is blank, my friend. Try `/remind me`.',
            flags: MessageFlags.Ephemeral,
        });
    }

    const sections = [];
    if (created.length) {
        sections.push({ title: "📒 Ali's notebook, your page:", lines: created.map((reminder, i) =>
            `${i + 1}. <t:${seconds(reminder.dueAt)}:R> · ${shortText(reminder.message, 80)}${describeCreated(reminder)}`) });
    } else {
        sections.push({ title: "📒 Ali's notebook: nothing of your own waiting.", lines: [] });
    }
    if (on.length) {
        sections.push({ title: "You're also on:", lines: on.map(reminder =>
            `- <t:${seconds(reminder.dueAt)}:R> · ${shortText(reminder.message, 80)} (from <@${reminder.creatorId}>)`) });
    }
    if (failed.length) {
        sections.push({ title: "-# Couldn't deliver:", lines: failed.map(reminder =>
            `-# - <t:${seconds(reminder.dueAt)}:R> · ${shortText(reminder.message, 80)} (${failureReason(reminder)})`) });
    }

    // fill up to the limit, then count what didn't fit
    const out = [];
    let length = 0;
    let hidden = 0;
    for (const section of sections) {
        for (const line of [section.title, ...section.lines]) {
            if (hidden || length + line.length + 1 > LIST_LIMIT) {
                if (line !== section.title) hidden++;
                continue;
            }
            out.push(line);
            length += line.length + 1;
        }
    }
    if (hidden) out.push(`-# …and ${hidden} more`);

    return interaction.reply({ content: out.join('\n'), flags: MessageFlags.Ephemeral, allowedMentions: noPings });
}

// ---- /remind cancel ----

async function autocompleteReminders(interaction, typed) {
    const needle = String(typed ?? '').toLowerCase();
    const now = Date.now();
    const pending = await reminders.pendingCreatedBy(interaction.user.id);
    const choices = pending
        .filter(reminder => reminder.message.toLowerCase().includes(needle))
        .slice(0, 25)
        .map(reminder => ({
            name: shortText(`in ${formatDuration(new Date(reminder.dueAt).getTime() - now)} · ${reminder.message}`, 100),
            value: String(reminder._id),
        }));
    await interaction.respond(choices);
}

const NOT_YOURS = "Ali can't find that reminder in your pages. Pick one from the list, my friend.";

function goneText(reminder) {
    if (reminder?.status === 'cancelled') return 'That page was already torn out, my friend.';
    return 'That reminder has already rung, my friend.';
}

// take the buttons off a confirmation; best effort
function removeButtons(interaction, reminder) {
    return reminders.discordAdapter(interaction.client).removeButtons(reminder.channelId, reminder.messageId);
}

async function cancel(interaction) {
    const id = interaction.options.getString('reminder', true);
    const reminder = /^[a-f\d]{24}$/i.test(id) ? await reminders.findReminder(id) : null;
    if (!reminder || reminder.creatorId !== interaction.user.id) return refuse(interaction, NOT_YOURS);

    const cancelled = reminder.status === 'pending'
        ? await reminders.cancelReminder(reminder._id, interaction.user.id)
        : null;
    if (!cancelled) {
        return interaction.reply({ content: goneText(await reminders.findReminder(id)), flags: MessageFlags.Ephemeral });
    }
    await interaction.reply({
        content: `Torn out of the notebook: **${shortText(reminder.message, 200)}**.`,
        flags: MessageFlags.Ephemeral,
        allowedMentions: noPings,
    });
    await removeButtons(interaction, cancelled);
}

// ---- buttons: remind_join_<id>, remind_leave_<id>, remind_cancel_<id> ----
// routed here from index.js by customId, so they keep working after a restart

function ephemeral(interaction, content) {
    return interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: noPings });
}

// the button's own message, which is the confirmation
async function dropButtons(interaction) {
    try {
        await interaction.message?.edit({ components: [] });
    } catch (err) {
        console.error('Could not remove the reminder buttons:', err.message);
    }
}

// never throws: errors are logged and answered with an ephemeral apology
async function handleButton(interaction) {
    try {
        return await answerButton(interaction);
    } catch (error) {
        console.error(`Reminder button ${interaction.customId} failed:`, error);
        if (interaction.replied || interaction.deferred) return;
        await interaction.reply({
            content: '-# error:\nAli dropped her notebook... try again in a moment, my friend.',
            flags: MessageFlags.Ephemeral,
        }).catch(replyError => console.error('Could not send the error reply:', replyError));
    }
}

async function answerButton(interaction) {
    const match = /^remind_(join|leave|cancel)_([a-f\d]{24})$/.exec(interaction.customId);
    if (!match) return ephemeral(interaction, 'That button has gone stale, my friend.');
    const [, action, id] = match;
    const userId = interaction.user.id;

    if (action === 'join') {
        if (interaction.user.bot) return ephemeral(interaction, "Ali doesn't remind machines.");
        const { status, reminder } = await reminders.joinReminder(id, userId);
        if (status === 'joined') return ephemeral(interaction, `Ali will ring for you too, <t:${seconds(reminder.dueAt)}:R>.`);
        if (status === 'already') return ephemeral(interaction, "You're already in my book for that one, my friend.");
        if (status === 'full') return ephemeral(interaction, `-# error:\nThat reminder is packed tighter than a spice cart. ${MAX_TARGETS} people is my limit.`);
        if (status === 'private') return ephemeral(interaction, 'That reminder is private, my friend.');
        return ephemeral(interaction, goneText(reminder));
    }

    if (action === 'leave') {
        const { status, reminder } = await reminders.leaveReminder(id, userId);
        if (status === 'left') return ephemeral(interaction, "Struck you off that one. Ali won't bother you.");
        if (status === 'left_and_cancelled') {
            await ephemeral(interaction, "Struck you off, and nobody's left, so I tore the page out.");
            return dropButtons(interaction);
        }
        if (status === 'not_on') return ephemeral(interaction, "You're not on that one, my friend. Nothing to strike off.");
        return ephemeral(interaction, goneText(reminder));
    }

    // cancel
    const reminder = await reminders.findReminder(id);
    if (!reminder || reminder.status !== 'pending') return ephemeral(interaction, goneText(reminder));
    const where = { guildId: interaction.guildId, channelId: interaction.channelId };
    if (!reminders.canCancel(reminder, userId, interaction.memberPermissions, where)) {
        return ephemeral(interaction, 'nuh uh! Only the one who set it (or a moderator) can tear that page out.');
    }
    const cancelled = await reminders.cancelReminder(id, userId);
    if (!cancelled) return ephemeral(interaction, goneText(await reminders.findReminder(id)));
    await ephemeral(interaction, `Torn out of the notebook: **${shortText(reminder.message, 200)}**.`);
    return dropButtons(interaction);
}

// ---- /remind timezone ----

const clockIn = zone => {
    const { hour, minute } = wallClock(Date.now(), zone);
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
};

async function timezone(interaction) {
    const userId = interaction.user.id;
    const input = interaction.options.getString('zone');

    if (!input) {
        const prefs = await UserPrefs.findOne({ userId }).lean();
        const saved = prefs?.timezone ?? null;
        if (saved && !isValidZone(saved)) {
            return ephemeral(interaction, `Ali had you down for **${saved}**, but that place has vanished from the maps. Clock times are read as UTC until you set a new one.`);
        }
        const zone = saved ?? 'UTC';
        let content = `Ali has you down for **${zone}** (it's ${clockIn(zone)} there now).`;
        if (!saved) content += '\n-# Set yours with `/remind timezone zone:Europe/London` (or wherever your stall is).';
        return ephemeral(interaction, content);
    }

    const normalised = normaliseTimeZone(input);
    if (!normalised) return refuse(interaction, unknownZone(input));
    const { zone } = normalised;
    await UserPrefs.updateOne({ userId }, { $set: { timezone: zone === 'UTC' ? null : zone } }, { upsert: true });
    return ephemeral(interaction, `Noted: you live by **${zone}** now (it's ${clockIn(zone)} there).`);
}

async function autocompleteZones(interaction, typed) {
    const text = String(typed ?? '').trim();
    const choices = [];
    const offset = text ? parseOffset(text) : null;
    if (offset !== null && Math.abs(offset) <= 14 * 60) choices.push(offset === 0 ? 'UTC' : formatOffset(offset));
    const needle = text.toLowerCase().replace(/\s+/g, '_');
    for (const zone of allTimeZones()) {
        if (choices.length >= 25) break;
        if (zone.toLowerCase().includes(needle) && !choices.includes(zone)) choices.push(zone);
    }
    await interaction.respond(choices.slice(0, 25).map(zone => ({ name: zone, value: zone })));
}
