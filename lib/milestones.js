// Smooch milestones: balances a server celebrates the first time a member's purse reaches them.
// The balance-change hook only records what was reached (no Discord calls). Commands announce
// it afterwards with flushMilestones, after their own reply.
const { randomUUID } = require('crypto');
const GuildConfig = require('../models/guildConfigSchema');
const MilestoneReached = require('../models/milestoneReachedSchema');
const { formatSmooches, onBalanceChange } = require('./smooches');
const { fillTemplate } = require('./template');

// tuning knobs
const MAX_MILESTONES = 25; // Discord's autocomplete limit
const MAX_AMOUNT = 1000000; // matches MAX_BET
const MAX_LABEL = 40;
const MAX_MESSAGE = 300;
const FLUSH_WINDOW_MS = 10 * 60 * 1000; // older owed celebrations wait for /milestones view
const MESSAGE_LIMIT = 2000; // Discord's message length
const BAR_WIDTH = 10;
const PLACEHOLDERS = ['user', 'name', 'amount', 'balance', 'label'];

const GENERIC_MESSAGE = `💋 {user}'s purse just passed **{amount}**! The bazaar takes note, my friend.`;

// Ali's own ladder, used until an admin changes the list
const DEFAULT_MILESTONES = [
    { amount: 100, label: 'A Jingling Pouch', message: `💋 Listen to that jingle! {user}'s purse just passed **{amount}**. Ali names you *{label}*, my friend.` },
    { amount: 250, label: 'Market Regular', message: `💋 {user} now carries **{amount}**. The stallholders are starting to know your face, *{label}*.` },
    { amount: 500, label: 'Silk Trader', message: `💋 **{amount}**! {user}, you are a *{label}* now. Ali expects a discount... no? Worth a try.` },
    { amount: 1000, label: 'Spice Baron', message: `💋 A thousand Smooches! {user} is officially a *{label}*. Mind your pockets in the crowd, my friend.` },
    { amount: 2500, label: 'Caravan Master', message: `💋 {user} has **{amount}** and the camels to carry it. Hail the *{label}*!` },
    { amount: 5000, label: 'Bazaar Royalty', message: `💋 **{amount}**! Make way for {user}, *{label}*! Ali bows. Slightly.` },
    { amount: 10000, label: 'Keeper of the Golden Lamp', message: `💋 Ten thousand Smooches... {user}, I've only heard legends of a *{label}*. Ali is speechless. Almost.` },
];

// ---- pure helpers (no database) ----

const byAmount = (a, b) => a.amount - b.amount;

function cleanEntry(entry) {
    return {
        amount: entry.amount,
        label: String(entry.label ?? '').trim() || formatSmooches(entry.amount),
        message: entry.message ?? '',
    };
}

// a lean GuildConfig (or null) → { enabled, channelId, entries (ascending), isDefault }
function normalizeConfig(doc) {
    const settings = doc?.milestones ?? {};
    const isDefault = !Array.isArray(settings.entries);
    const entries = (isDefault ? DEFAULT_MILESTONES : settings.entries).map(cleanEntry).sort(byAmount);
    return {
        enabled: settings.enabled !== false,
        channelId: settings.channelId ?? null,
        entries,
        isDefault,
    };
}

const toSet = amounts => (amounts instanceof Set ? amounts : new Set(amounts));

// what one balance change reaches, among the milestones not reached yet. Both lists highest first.
//   before < amount <= after  → crossing: a celebration is owed
//   amount <= before          → quiet: recorded without one (missed earlier, or added later)
function planMilestones(entries, reachedAmounts, before, after) {
    const crossings = [];
    const quiet = [];
    if (before === after) return { crossings, quiet };
    const reached = toSet(reachedAmounts);
    for (const entry of [...entries].sort((a, b) => b.amount - a.amount)) {
        if (reached.has(entry.amount)) continue;
        if (before < entry.amount && entry.amount <= after) crossings.push(entry);
        else if (entry.amount <= before) quiet.push(entry);
    }
    return { crossings, quiet };
}

// 'a', 'a and b', 'a, b and c'
function joinAnd(items) {
    if (items.length <= 1) return items.join('');
    return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

// one announcement for the crossings of one change: the highest one's text,
// plus a small line for the others. values: { user, name, balance }
function renderBlock(crossings, values) {
    const sorted = [...crossings].sort((a, b) => b.amount - a.amount);
    const [top, ...others] = sorted;
    let text = fillTemplate(top.message || GENERIC_MESSAGE, {
        ...values,
        amount: formatSmooches(top.amount),
        label: top.label,
    });
    if (others.length) {
        const passed = others.map(entry => entry.amount).sort((a, b) => a - b).map(formatSmooches);
        text += `\n-# On the way there you also passed ${joinAnd(passed)}.`;
    }
    return text;
}

// groups blocks into as few messages as fit the limit. Returns arrays of block indexes.
// A block is never split; one that is too long on its own gets a message to itself.
function packBlockIndexes(blocks, limit = MESSAGE_LIMIT) {
    const chunks = [];
    let current = [];
    let length = 0;
    blocks.forEach((block, index) => {
        const size = Math.min(block.length, limit);
        const added = current.length ? length + 2 + size : size;
        if (current.length && added > limit) {
            chunks.push(current);
            current = [];
            length = 0;
        }
        length = current.length ? length + 2 + size : size;
        current.push(index);
    });
    if (current.length) chunks.push(current);
    return chunks;
}

// blocks joined with a blank line into messages of at most limit characters
function packMessages(blocks, limit = MESSAGE_LIMIT) {
    return packBlockIndexes(blocks, limit).map(indexes => indexes.map(i => blocks[i].slice(0, limit)).join('\n\n'));
}

// '▰▰▰▰▰▰▰▰▱▱' for 0.76
function progressBar(fraction, width = BAR_WIDTH) {
    const clamped = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
    const filled = Math.round(clamped * width);
    return '▰'.repeat(filled) + '▱'.repeat(width - filled);
}

// the lowest milestone not reached yet, and how much of it the purse holds (0 to 1)
function describeProgress(entries, reachedAmounts, balance) {
    const reached = toSet(reachedAmounts);
    const nextEntry = [...entries].sort(byAmount).find(entry => !reached.has(entry.amount));
    if (!nextEntry) return { next: null, progress: entries.length ? 1 : 0 };
    return {
        next: {
            amount: nextEntry.amount,
            label: nextEntry.label,
            remaining: Math.max(0, nextEntry.amount - balance),
        },
        progress: Math.min(1, Math.max(0, balance / nextEntry.amount)),
    };
}

// ---- detection (the balance-change listener: database only, no Discord calls) ----

async function getMilestoneConfig(guildId) {
    return normalizeConfig(await GuildConfig.findOne({ guildId }, { milestones: 1 }).lean());
}

async function reachedAmountsFor(guildId, userId) {
    const records = await MilestoneReached.find({ guildId, userId }, { amount: 1 }).lean();
    return new Set(records.map(record => record.amount));
}

// records one milestone for one member, once. True only for the call that created the record.
async function claim(guildId, userId, entry, fields) {
    try {
        const result = await MilestoneReached.updateOne(
            { guildId, userId, amount: entry.amount },
            { $setOnInsert: { label: entry.label, reachedAt: new Date(), ...fields } },
            { upsert: true },
        );
        return result.upsertedCount === 1;
    } catch (error) {
        // two upserts raced and the other one claimed it
        if (error.code === 11000) return false;
        throw error;
    }
}

// records what one balance change reached. Crossings are owed a celebration, the rest are quiet.
// Errors are logged by the hook, and the money change has already happened.
async function handleBalanceChange(change) {
    const { guildId, userId, before, after } = change;
    if (before === after) return;
    const config = await getMilestoneConfig(guildId);
    if (!config.enabled || !config.entries.length) return;
    const reached = await reachedAmountsFor(guildId, userId);
    const { crossings, quiet } = planMilestones(config.entries, reached, before, after);
    if (!crossings.length && !quiet.length) return;

    const batch = randomUUID(); // the crossings of one change are announced as one block
    const reachedAt = change.timestamp ?? new Date();
    await Promise.all([
        ...crossings.map(entry => claim(guildId, userId, entry, {
            reachedAt, balanceThen: after, reason: change.reason, batch, silent: false,
        })),
        ...quiet.map(entry => claim(guildId, userId, entry, {
            reachedAt, balanceThen: after, reason: 'sync', batch: null, silent: true,
        })),
    ]);
}

module.exports = {
    DEFAULT_MILESTONES,
    GENERIC_MESSAGE,
    MAX_MILESTONES,
    MAX_AMOUNT,
    MAX_LABEL,
    MAX_MESSAGE,
    FLUSH_WINDOW_MS,
    PLACEHOLDERS,
    normalizeConfig,
    planMilestones,
    renderBlock,
    packMessages,
    progressBar,
    describeProgress,
    getMilestoneConfig,
    handleBalanceChange,
};

// every balance change in lib/smooches.js reaches the listener from here on
module.exports._unsubscribe = onBalanceChange(handleBalanceChange);
