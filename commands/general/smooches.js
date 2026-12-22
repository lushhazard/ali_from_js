const {
    SlashCommandBuilder, InteractionContextType, EmbedBuilder, AttachmentBuilder, escapeMarkdown,
} = require('discord.js');
const { formatSmooches, UNIT } = require('../../lib/smooches');
const history = require('../../lib/smoochHistory');
// smoochChart only loads canvas when it draws, so this file loads without a built canvas
const { renderBalanceChart, cleanLabel, PALETTE, EMBED_COLOUR } = require('../../lib/smoochChart');

const IMAGE_NAME = 'smooch-graph.png';
const MAX_LINES = PALETTE.length; // one colour per line
const TOP_CANDIDATES = 20; // richest purses looked up when nobody is picked
const MEMBER_FETCH_MS = 10000;
const PICK_OPTIONS = ['user1', 'user2', 'user3', 'user4'];

const PERIOD_CHOICES = [
    { name: 'Last 7 days', value: '7d' },
    { name: 'Last 30 days', value: '30d' },
    { name: 'Last 90 days', value: '90d' },
    { name: 'Last year', value: '365d' },
    { name: 'All time', value: 'all' },
];
const DEFAULT_PERIOD = '30d';

const GRAPH_TITLES = {
    '7d': 'Smooches in the last 7 days',
    '30d': 'Smooches over the last 30 days',
    '90d': 'Smooches over the last 90 days',
    '365d': 'Smooches over the last year',
    all: 'Smooches since the bazaar opened',
};

const BOT_REPLY = `Ali's purse is none of your business, my friend.`;
const QUIET = 'Not a single coin changed hands. A quiet stretch at the bazaar.';
const ERROR_REPLY = '-# error:\nMy quill snapped while drawing that chart... Ali apologizes for this inconvenience.';

const HISTORY_PERIODS = {
    '7d': 'last 7 days',
    '30d': 'last 30 days',
    '90d': 'last 90 days',
    '365d': 'last year',
    all: 'all time',
};

// the lines of "Where they came from", in this order
const REASON_LINES = [
    ['games', 'From games'],
    ['bets', 'From bets'],
    ['welcome', 'Welcome purse'],
    ['admin', 'From the house'],
];

const signed = n => `${n >= 0 ? '+' : ''}${n}`;
const signedSmooches = n => `${signed(n)} ${UNIT}`;
const lastBalance = points => points[points.length - 1].balance;

function addPeriodOption(subcommand) {
    return subcommand.addStringOption(option =>
        option.setName('period')
            .setDescription('How far back to look (default: last 30 days)')
            .addChoices(...PERIOD_CHOICES)
            .setRequired(false));
}

// a member's display name. A member Discord sent with the interaction is a raw API object when the
// server isn't cached, which has nick and user instead of displayName.
const memberName = member => member.displayName ?? member.nick ?? member.user?.global_name ?? member.user?.username;

// the members picked in user options, as resolved with the interaction (no extra fetch)
function pickedMembers(interaction, optionNames) {
    const members = new Map();
    for (const name of optionNames) {
        const user = interaction.options.getUser(name);
        const member = interaction.options.getMember(name);
        if (user && member) members.set(user.id, member);
    }
    return members;
}

// Map<userId, GuildMember> for the ids that are members of the server
async function fetchMembers(guild, userIds) {
    if (!userIds.length) return new Map();
    try {
        const members = await guild.members.fetch({ user: userIds, time: MEMBER_FETCH_MS });
        return new Map(members.map(member => [member.id, member]));
    } catch (error) {
        // the gateway lookup failed: ask for each one instead
        console.error('Could not fetch members in one go, fetching one by one:', error);
        const found = await Promise.all(userIds.map(id => guild.members.fetch(id).catch(() => null)));
        return new Map(found.filter(Boolean).map(member => [member.id, member]));
    }
}

// Map<userId, { name, label }>: name for the embed text, label (no emoji, short) for the chart.
// Members go by their display name, others by their username, and failing both someone…1234.
async function resolveNames(client, userIds, members) {
    const names = new Map();
    await Promise.all(userIds.map(async userId => {
        const fallback = `someone…${userId.slice(-4)}`;
        let candidates = [];
        const member = members.get(userId);
        if (member) {
            candidates = [memberName(member), member.user?.username];
        } else {
            const user = await client.users.fetch(userId).catch(() => null);
            if (user) candidates = [user.username];
        }
        const pick = candidates.find(candidate => cleanLabel(candidate)) ?? fallback;
        names.set(userId, { name: pick, label: cleanLabel(pick) || fallback });
    }));
    return names;
}

async function sendChart(interaction, embed, series, range) {
    const buffer = renderBalanceChart({ series, from: range.from, to: range.to });
    embed.setColor(EMBED_COLOUR).setImage(`attachment://${IMAGE_NAME}`);
    await interaction.editReply({ embeds: [embed], files: [new AttachmentBuilder(buffer, { name: IMAGE_NAME })] });
}

// ---- /smooches graph ----

async function graph(interaction) {
    const guild = interaction.guild;
    const period = interaction.options.getString('period') ?? DEFAULT_PERIOD;
    const pickedUsers = new Map();
    for (const name of PICK_OPTIONS) {
        const user = interaction.options.getUser(name);
        if (user) pickedUsers.set(user.id, user);
    }
    const picked = [...pickedUsers.keys()];

    let userIds;
    let members;
    let notShown = 0;
    let emptyPicks = [];
    if (picked.length) {
        const owned = await Promise.all(picked.map(id => history.hasWallet(guild.id, id)));
        userIds = picked.filter((_, i) => owned[i]);
        emptyPicks = picked.filter((_, i) => !owned[i]);
        members = pickedMembers(interaction, PICK_OPTIONS);
        if (!userIds.length) {
            const who = picked.length === 1 ? `*${escapeMarkdown(pickedUsers.get(picked[0]).displayName)}* has` : 'None of them has';
            return interaction.editReply({
                content: `${who} never held a single Smooch in this bazaar. Nothing to draw, my friend.`,
                allowedMentions: { parse: [] }, // a display name could say @everyone
            });
        }
    } else {
        // the richest purses whose owners are still here
        const [top, total] = await Promise.all([
            history.topWallets(guild.id, TOP_CANDIDATES),
            history.countWallets(guild.id),
        ]);
        members = await fetchMembers(guild, top.map(wallet => wallet.userId));
        const present = top.filter(wallet => members.has(wallet.userId));
        userIds = present.slice(0, MAX_LINES).map(wallet => wallet.userId);
        // past the first TOP_CANDIDATES purses nobody is looked up, so all of those count as not shown
        notShown = present.length - userIds.length + Math.max(0, total - top.length);
        if (!userIds.length) {
            return interaction.editReply('My notebook has no Smooches in it yet, my friend. Finish a game and the coins will start flowing.');
        }
    }

    const earliest = period === 'all' ? await history.earliestRow(guild.id, userIds) : null;
    const range = history.periodRange(period, new Date(), earliest);
    const [found, names] = await Promise.all([
        history.getBalanceSeries(guild.id, userIds, range),
        resolveNames(interaction.client, [...userIds, ...emptyPicks], members),
    ]);
    if (!found.length) {
        return interaction.editReply('My notebook has no Smooches in it yet, my friend. Finish a game and the coins will start flowing.');
    }

    // richest first: the legend order, and so the colour order
    found.sort((a, b) => lastBalance(b.points) - lastBalance(a.points));
    const quiet = found.every(entry => !entry.rows.length);
    const lines = [quiet ? QUIET : `Here's how the purses of this bazaar have swelled and shrunk, my friend.`];
    for (const entry of found) {
        const { now, change } = history.summarize(entry.points, entry.start);
        lines.push(`**${escapeMarkdown(names.get(entry.userId).name)}** · ${formatSmooches(now)} (${signed(change)})`);
    }
    if (emptyPicks.length) {
        const who = emptyPicks.map(id => `*${escapeMarkdown(names.get(id).name)}*`).join(', ');
        lines.push(`-# ${who} never held a single Smooch here, so I left them out.`);
    }

    const footer = notShown ? `Times in UTC · ${notShown} more purse${notShown === 1 ? '' : 's'} not shown` : 'Times in UTC';
    const embed = new EmbedBuilder()
        .setTitle(GRAPH_TITLES[period])
        .setDescription(lines.join('\n'))
        .setFooter({ text: footer });
    const series = found.map(entry => ({ label: names.get(entry.userId).label, points: entry.points }));
    await sendChart(interaction, embed, series, range);
}

// ---- /smooches history ----

async function purseHistory(interaction) {
    const guild = interaction.guild;
    const user = interaction.options.getUser('user') ?? interaction.user;
    const self = user.id === interaction.user.id;
    const period = interaction.options.getString('period') ?? DEFAULT_PERIOD;

    // only looks: unlike /wallet, never hands out a welcome purse
    const owned = await history.hasWallet(guild.id, user.id);
    const member = interaction.options.getMember('user') ?? (self ? interaction.member : null);
    const name = (member && memberName(member)) ?? user.displayName;
    const never = self
        ? `You've never held a single Smooch here, my friend. Finish a game first.`
        : `*${escapeMarkdown(name)}* has never held a single Smooch in this bazaar. Nothing to draw, my friend.`;
    if (!owned) return interaction.editReply({ content: never, allowedMentions: { parse: [] } });

    const earliest = period === 'all' ? await history.earliestRow(guild.id, [user.id]) : null;
    const range = history.periodRange(period, new Date(), earliest);
    const [found] = await history.getBalanceSeries(guild.id, [user.id], range);
    if (!found) return interaction.editReply({ content: never, allowedMentions: { parse: [] } });

    const { now, change, high, low } = history.summarize(found.points, found.start);
    const sums = history.sumByReason(found.rows);
    const sources = REASON_LINES
        .filter(([key]) => sums[key] !== 0)
        .map(([key, text]) => `${text} ${signedSmooches(sums[key])}`);

    const owner = self ? 'Your' : `${escapeMarkdown(name)}'s`;
    let description;
    if (!found.rows.length) description = QUIET;
    else if (self) description = 'Every coin that passed through your purse, my friend.';
    else description = `Every coin that passed through *${escapeMarkdown(name)}*'s purse.`;

    const embed = new EmbedBuilder()
        .setTitle(`${owner} purse, ${HISTORY_PERIODS[period]}`)
        .setDescription(description)
        .addFields(
            { name: 'Now', value: formatSmooches(now), inline: true },
            { name: 'Change', value: signedSmooches(change), inline: true },
            { name: 'Highest', value: formatSmooches(high), inline: true },
            { name: 'Lowest', value: formatSmooches(low), inline: true },
        )
        .setFooter({ text: 'Times in UTC' });
    if (sources.length) embed.addFields({ name: 'Where they came from', value: sources.join('\n') });

    const label = cleanLabel(name) || cleanLabel(user.username) || `someone…${user.id.slice(-4)}`;
    await sendChart(interaction, embed, [{ label, points: found.points }], range);
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('smooches')
        .setDescription('Charts of Smooches over time in this server.')
        .addSubcommand(subcommand => {
            addPeriodOption(subcommand
                .setName('graph')
                .setDescription('Draw how the purses of this server have grown and shrunk.'));
            for (const name of PICK_OPTIONS) {
                subcommand.addUserOption(option =>
                    option.setName(name)
                        .setDescription('Someone to draw (default: the richest purses)')
                        .setRequired(false));
            }
            return subcommand;
        })
        .addSubcommand(subcommand => addPeriodOption(subcommand
            .setName('history')
            .setDescription('Draw one purse over time, and where its Smooches came from.')
            .addUserOption(option =>
                option.setName('user')
                    .setDescription('Whose purse to draw (default: yours)')
                    .setRequired(false))))
        .setContexts(InteractionContextType.Guild),
    async execute(interaction) {
        const subcommand = interaction.options.getSubcommand();
        const users = subcommand === 'graph'
            ? PICK_OPTIONS.map(name => interaction.options.getUser(name))
            : [interaction.options.getUser('user')];
        if (users.some(user => user?.bot)) {
            return interaction.reply(BOT_REPLY);
        }

        await interaction.deferReply();
        try {
            if (subcommand === 'graph') await graph(interaction);
            else await purseHistory(interaction);
        } catch (error) {
            console.error(`/smooches ${subcommand} failed:`, error);
            await interaction.editReply({ content: ERROR_REPLY, embeds: [], files: [] }).catch(console.error);
        }
    },
};
