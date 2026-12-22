// Smooch milestones: balances a server celebrates the first time a member's purse reaches them.
// The balance-change hook only records what was reached (no Discord calls). Commands announce
// it afterwards with flushMilestones, after their own reply.
const { randomUUID } = require('crypto');
const { escapeMarkdown } = require('discord.js');
const GuildConfig = require('../models/guildConfigSchema');
const MilestoneReached = require('../models/milestoneReachedSchema');
const Wallet = require('../models/walletSchema');
const { formatSmooches, onBalanceChange, getWallet } = require('./smooches');
const { fillTemplate, validateTemplate } = require('./template');

// tuning knobs
const MAX_MILESTONES = 25; // Discord's autocomplete limit
const MAX_AMOUNT = 1000000; // matches MAX_BET
const MAX_LABEL = 40;
const MAX_MESSAGE = 300;
const FLUSH_WINDOW_MS = 10 * 60 * 1000; // older owed celebrations wait for /milestones view
const STRAY_AFTER_MS = 30 * 1000; // a flush for one member also takes anyone's owed celebrations this old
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

// the lowest milestone not reached yet and above the purse, and how much of it the purse holds (0 to 1).
// One at or below the balance counts as reached even without a record (none are made while switched off).
function describeProgress(entries, reachedAmounts, balance) {
    const reached = toSet(reachedAmounts);
    const nextEntry = [...entries].sort(byAmount).find(entry => !reached.has(entry.amount) && entry.amount > balance);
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

// ---- announcing (after a command has replied) ----

// a claim time no other claim in this process shares, so undoing a claim by its stamp only
// touches our own claims
let lastStamp = 0;
function claimStamp() {
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    return new Date(lastStamp);
}

// owed records grouped by member and change: one group per announcement block
function groupByBatch(records) {
    const groups = new Map();
    for (const record of records) {
        const key = `${record.userId}:${record.batch ?? record._id}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(record);
    }
    return groups;
}

// takes owed records for ourselves, one change (batch) at a time, so two flushes never announce
// the same one or split a batch. A batch's lead is its highest milestone that is still configured:
// only the caller that claims the lead claims the rest. If part of a batch can't be claimed, the
// whole batch is handed back for next time. Claims that fail are logged, never thrown.
async function claimBatches(guildId, records, configured) {
    const now = claimStamp();
    const claimOne = id => MilestoneReached.findOneAndUpdate(
        { _id: id, announcedAt: null },
        { $set: { announcedAt: now } },
        { new: true },
    ).lean();

    const results = await Promise.allSettled([...groupByBatch(records).values()].map(async group => {
        const { userId, batch } = group[0];
        const lead = batch
            ? await MilestoneReached.findOne({ guildId, userId, batch, amount: { $in: [...configured] } }, { _id: 1 })
                .sort({ amount: -1 }).lean()
            : group[0];
        if (!lead) return [];
        const others = group.filter(record => String(record._id) !== String(lead._id));
        const ids = [lead._id, ...others.map(record => record._id)];
        try {
            const won = await claimOne(lead._id);
            if (!won) return []; // another flush has this batch
            const settled = await Promise.allSettled(others.map(record => claimOne(record._id)));
            const failed = settled.find(result => result.status === 'rejected');
            if (failed) throw failed.reason;
            return [won, ...settled.filter(result => result.value).map(result => result.value)];
        } catch (error) {
            // a claim can fail after Mongo applied it (a timeout), so undo by our stamp, not by what came back
            await MilestoneReached.updateMany({ _id: { $in: ids }, announcedAt: now }, { $set: { announcedAt: null } });
            throw error;
        }
    }));

    const failed = results.filter(result => result.status === 'rejected');
    if (failed.length) console.error(`Could not claim ${failed.length} owed milestone batch(es) in ${guildId}:`, failed[0].reason);
    return results.filter(result => result.status === 'fulfilled').flatMap(result => result.value);
}

// marks claimed records as owed again, e.g. when the message carrying them never went out
async function unclaim(records) {
    if (!records.length) return;
    await MilestoneReached.updateMany({ _id: { $in: records.map(record => record._id) } }, { $set: { announcedAt: null } });
}

// a member's owed celebrations for milestones that still exist, older than the flush window
// (fresher ones are the flush's to announce). For /milestones view.
async function takeOwedFor(guildId, userId, config = null) {
    const settings = config ?? await getMilestoneConfig(guildId);
    if (!settings.enabled || !settings.entries.length) return [];
    const owed = await MilestoneReached.find({
        guildId, userId, silent: false, announcedAt: null,
        amount: { $in: settings.entries.map(entry => entry.amount) },
        reachedAt: { $lt: new Date(Date.now() - FLUSH_WINDOW_MS) },
    }).sort({ amount: 1 }).lean();
    const claimed = await claimBatches(guildId, owed, new Set(settings.entries.map(entry => entry.amount)));
    const labels = new Map(settings.entries.map(entry => [entry.amount, entry.label]));
    return claimed
        .map(record => ({ ...record, label: labels.get(record.amount) ?? record.label }))
        .sort(byAmount);
}

// where announcements go, best first: the server's milestone channel, then the command's channel
async function resolveTargets(source, config) {
    const targets = [];
    if (config.channelId) {
        try {
            const channel = await source.client.channels.fetch(config.channelId);
            if (channel?.isTextBased?.()) targets.push(channel);
            else console.error(`Milestone channel ${config.channelId} in ${source.guildId} is gone or not a text channel`);
        } catch (error) {
            console.error(`Could not fetch the milestone channel ${config.channelId} in ${source.guildId}:`, error.message);
        }
    }
    try {
        const here = source.channel ?? (source.channelId ? await source.client.channels.fetch(source.channelId) : null);
        if (here && !targets.includes(here)) targets.push(here);
    } catch (error) {
        console.error(`Could not fetch channel ${source.channelId} in ${source.guildId}:`, error.message);
    }
    return targets;
}

async function resolveTarget(source, config) {
    return (await resolveTargets(source, config))[0] ?? null;
}

// a member's display name for {name}, markdown-escaped; the mention if Discord won't say
async function displayNameFor(source, userId) {
    try {
        const member = source.guild?.members?.cache?.get(userId);
        if (member) return escapeMarkdown(member.displayName);
        const user = await source.client.users.fetch(userId);
        return escapeMarkdown(user.displayName ?? user.username);
    } catch (error) {
        return `<@${userId}>`;
    }
}

// members whose announcements may ping them (a missing setting means yes)
async function pingableIds(guildId, userIds) {
    const quiet = await Wallet.find({ guildId, userId: { $in: userIds }, milestonePings: false }, { userId: 1 }).lean();
    const muted = new Set(quiet.map(wallet => wallet.userId));
    return userIds.filter(id => !muted.has(id));
}

// one block per member per change, in the order the records came
async function buildBlocks(source, config, records) {
    const entries = new Map(config.entries.map(entry => [entry.amount, entry]));
    const groups = groupByBatch(records);
    const names = new Map();
    const blocks = [];
    for (const group of groups.values()) {
        const { userId } = group[0];
        if (!names.has(userId)) names.set(userId, await displayNameFor(source, userId));
        const balanceThen = Math.max(...group.map(record => record.balanceThen ?? 0));
        blocks.push({
            userId,
            records: group,
            text: renderBlock(group.map(record => entries.get(record.amount)), {
                user: `<@${userId}>`,
                name: names.get(userId),
                balance: formatSmooches(balanceThen),
            }),
        });
    }
    return blocks;
}

// sends each message to the first target that takes it. Returns the records that never went out.
async function sendBlocks(targets, blocks, pingable) {
    const messages = packBlockIndexes(blocks.map(block => block.text)).map(indexes => indexes.map(i => blocks[i]));
    const unsent = [];
    let targetIndex = 0;
    for (const message of messages) {
        const content = message.map(block => block.text.slice(0, MESSAGE_LIMIT)).join('\n\n');
        const users = [...new Set(message.map(block => block.userId))].filter(id => pingable.has(id));
        let sent = false;
        while (!sent && targetIndex < targets.length) {
            try {
                await targets[targetIndex].send({ content, allowedMentions: { users } });
                sent = true;
            } catch (error) {
                console.error(`Could not announce milestones in channel ${targets[targetIndex].id}:`, error.message);
                targetIndex++; // that channel won't take it, try the next one
            }
        }
        if (!sent) unsent.push(...message.flatMap(block => block.records));
    }
    return unsent;
}

// announces the celebrations owed in this server from the last few minutes.
// source: an interaction, or anything shaped like one ({ guildId, channelId, channel, client, guild? }).
// userId: only that member's celebrations, plus anyone's left over for STRAY_AFTER_MS, so a command
// doesn't take what another command (a /finishgame still running, say) is about to announce.
// Without it, everything owed in the server. Never throws; whatever it can't send stays owed.
async function flushMilestones(source, { userId = null } = {}) {
    const guildId = source?.guildId;
    if (!guildId) return;
    let claimed = [];
    try {
        const now = Date.now();
        const filter = {
            guildId,
            announcedAt: null,
            reachedAt: { $gte: new Date(now - FLUSH_WINDOW_MS) },
            silent: false,
        };
        if (userId) filter.$or = [{ userId }, { reachedAt: { $lt: new Date(now - STRAY_AFTER_MS) } }];
        const owed = await MilestoneReached.find(filter).sort({ reachedAt: 1, _id: 1 }).lean();
        if (!owed.length) return;

        const config = await getMilestoneConfig(guildId);
        if (!config.enabled) return;
        const configured = new Set(config.entries.map(entry => entry.amount));
        // removed milestones aren't celebrated
        claimed = await claimBatches(guildId, owed.filter(record => configured.has(record.amount)), configured);
        if (!claimed.length) return;

        const blocks = await buildBlocks(source, config, claimed);
        const pingable = new Set(await pingableIds(guildId, [...new Set(claimed.map(record => record.userId))]));
        const targets = await resolveTargets(source, config);
        const unsent = await sendBlocks(targets, blocks, pingable);
        claimed = unsent; // what went out stays announced, even if the next step fails
        if (unsent.length) {
            console.error(`${unsent.length} milestone celebration(s) in ${guildId} are still owed: no channel would take them`);
            await unclaim(unsent);
        }
    } catch (error) {
        console.error(`Could not announce milestones in ${guildId}:`, error);
        try {
            await unclaim(claimed);
        } catch (unclaimError) {
            console.error(`Could not mark milestones in ${guildId} as owed again:`, unclaimError);
        }
    }
}

// ---- progress, for /milestones and /profile ----

// quietly records every milestone at or below the balance that has no record yet.
// Usually writes nothing. Returns how many it recorded.
async function syncMilestones(guildId, userId, balance, config = null) {
    const settings = config ?? await getMilestoneConfig(guildId);
    if (!settings.enabled || !settings.entries.length) return 0;
    const reached = await reachedAmountsFor(guildId, userId);
    const missing = settings.entries.filter(entry => entry.amount <= balance && !reached.has(entry.amount));
    const claimed = await Promise.all(missing.map(entry => claim(guildId, userId, entry, {
        balanceThen: balance, reason: 'sync', batch: null, silent: true,
    })));
    return claimed.filter(Boolean).length;
}

// → { enabled, channelId, entries: [{ amount, label, reached, reachedAt }], next, progress }
// sync: false only reads. What the purse holds still shows as reached (without a date), as while switched off.
async function getMilestoneSummary(guildId, userId, balance, config = null, { sync = true } = {}) {
    const settings = config ?? await getMilestoneConfig(guildId);
    if (sync) await syncMilestones(guildId, userId, balance, settings);
    const records = await MilestoneReached.find({ guildId, userId }, { amount: 1, reachedAt: 1 }).lean();
    const reachedAt = new Map(records.map(record => [record.amount, record.reachedAt]));
    const entries = settings.entries.map(entry => ({
        amount: entry.amount,
        label: entry.label,
        // at or below the purse counts as reached even with no record, which only happens while switched off
        reached: reachedAt.has(entry.amount) || entry.amount <= balance,
        reachedAt: reachedAt.get(entry.amount) ?? null,
    }));
    const { next, progress } = describeProgress(settings.entries, new Set(reachedAt.keys()), balance);
    return { enabled: settings.enabled, channelId: settings.channelId, entries, next, progress };
}

// for /profile: null when the server has celebrations switched off, else
// { reached: [{ amount, label, reachedAt }] (ascending, current labels), next: { amount, label, remaining } | null }.
// Never creates a wallet: no wallet counts as a balance of 0.
// sync: false writes nothing, for someone else's page: a quiet sync landing between a balance change
// and the listener's claim would record the milestone first, and its celebration would be lost.
async function getMilestoneProgress(guildId, userId, { sync = true } = {}) {
    const config = await getMilestoneConfig(guildId);
    if (!config.enabled) return null;
    const wallet = await Wallet.findOne({ guildId, userId }, { balance: 1 }).lean();
    const summary = await getMilestoneSummary(guildId, userId, wallet?.balance ?? 0, config, { sync });
    return {
        reached: summary.entries
            .filter(entry => entry.reached)
            .map(({ amount, label, reachedAt }) => ({ amount, label, reachedAt })),
        next: summary.next,
    };
}

// a member's choice to be pinged by their own announcements, per server
async function setMilestonePings(guildId, userId, enabled) {
    await getWallet(guildId, userId); // the wallet may not exist yet
    await Wallet.updateOne({ guildId, userId }, { $set: { milestonePings: Boolean(enabled) } });
}

// ---- admin edits: each one is a single atomic update on GuildConfig ----

// returns { label } or { error: 'label', detail }. A blank label becomes the amount.
function checkLabel(label, amount) {
    const cleaned = String(label ?? '').trim() || formatSmooches(amount);
    if (cleaned.length > MAX_LABEL) return { error: 'label', detail: MAX_LABEL };
    return { label: cleaned };
}

// returns { message } or { error: 'length' | 'placeholder' | 'mention', detail }. Blank means the generic text.
function checkMessage(message) {
    if (message == null || !String(message).trim()) return { message: '' };
    const result = validateTemplate(message, PLACEHOLDERS, { maxLength: MAX_MESSAGE });
    if (!result.ok) return { error: result.reason, detail: result.detail };
    return { message: result.text };
}

// copies Ali's ladder into the server's config, once, before the first edit to the list
async function materializeDefaults(guildId) {
    try {
        await GuildConfig.updateOne(
            { guildId, 'milestones.entries': { $exists: false } },
            { $set: { 'milestones.entries': DEFAULT_MILESTONES.map(entry => ({ ...entry })) } },
            { upsert: true },
        );
    } catch (error) {
        // the document exists and already has its own list
        if (error.code !== 11000) throw error;
    }
}

// records a new milestone quietly for everyone who already carries that much. Returns how many do.
async function backfill(guildId, entry) {
    const wallets = await Wallet.find({ guildId, balance: { $gte: entry.amount } }, { userId: 1, balance: 1 }).lean();
    await Promise.all(wallets.map(wallet => claim(guildId, wallet.userId, entry, {
        balanceThen: wallet.balance, reason: 'backfill', batch: null, silent: true,
    })));
    return wallets.length;
}

// returns { ok, entry, backfilled } or { error }:
// 'amount' | 'label' | 'length' | 'placeholder' | 'mention' (with detail) | 'duplicate' | 'full'
async function addMilestone(guildId, { amount, label, message } = {}) {
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_AMOUNT) return { error: 'amount', detail: MAX_AMOUNT };
    const checkedLabel = checkLabel(label, amount);
    if (checkedLabel.error) return checkedLabel;
    const checkedMessage = checkMessage(message);
    if (checkedMessage.error) return checkedMessage;
    const entry = { amount, label: checkedLabel.label, message: checkedMessage.message, metric: 'balance' };

    // a reset can land between copying the defaults and the push; then copy them again
    for (let attempt = 0; attempt < 3; attempt++) {
        await materializeDefaults(guildId);
        const result = await GuildConfig.updateOne({
            guildId,
            'milestones.entries': { $exists: true },
            'milestones.entries.amount': { $ne: amount },
            $expr: { $lt: [{ $size: { $ifNull: ['$milestones.entries', []] } }, MAX_MILESTONES] },
        }, { $push: { 'milestones.entries': entry } });
        if (result.modifiedCount) {
            return { ok: true, entry, backfilled: await backfill(guildId, entry) };
        }
        const config = await getMilestoneConfig(guildId);
        if (config.isDefault) continue;
        if (config.entries.some(existing => existing.amount === amount)) return { error: 'duplicate' };
        if (config.entries.length >= MAX_MILESTONES) return { error: 'full' };
    }
    throw new Error(`Could not add the ${amount} S milestone in ${guildId}: the list kept changing`);
}

// changes: { label?, message? }, where message '' means the generic text again.
// Returns { ok, entry } or { error: 'nothing' | 'unknown' | 'label' | 'length' | 'placeholder' | 'mention', detail? }
async function editMilestone(guildId, amount, { label, message } = {}) {
    const changes = {};
    if (label != null) {
        const cleaned = String(label).trim();
        if (!cleaned || cleaned.length > MAX_LABEL) return { error: 'label', detail: MAX_LABEL };
        changes['milestones.entries.$.label'] = cleaned;
    }
    if (message != null) {
        if (message === '') {
            changes['milestones.entries.$.message'] = '';
        } else {
            const checked = checkMessage(message);
            if (checked.error) return checked;
            changes['milestones.entries.$.message'] = checked.message;
        }
    }
    if (!Object.keys(changes).length) return { error: 'nothing' };

    // look first, so an unknown amount doesn't copy the defaults for nothing
    const before = await getMilestoneConfig(guildId);
    if (!before.entries.some(entry => entry.amount === amount)) return { error: 'unknown' };
    await materializeDefaults(guildId);
    const result = await GuildConfig.updateOne({ guildId, 'milestones.entries.amount': amount }, { $set: changes });
    if (!result.matchedCount) return { error: 'unknown' };
    const entry = (await getMilestoneConfig(guildId)).entries.find(existing => existing.amount === amount);
    return { ok: true, entry };
}

// the records of who reached it are kept, so adding it back restores them. Returns { ok } or { error: 'unknown' }
async function removeMilestone(guildId, amount) {
    const before = await getMilestoneConfig(guildId);
    if (!before.entries.some(entry => entry.amount === amount)) return { error: 'unknown' };
    await materializeDefaults(guildId);
    const result = await GuildConfig.updateOne({ guildId }, { $pull: { 'milestones.entries': { amount } } });
    if (!result.modifiedCount) return { error: 'unknown' };
    return { ok: true };
}

// back to Ali's ladder; the channel, the on/off switch and every record stay
async function resetMilestones(guildId) {
    await GuildConfig.updateOne({ guildId }, { $unset: { 'milestones.entries': '' } });
}

// null: announce where the Smooches landed
async function setMilestoneChannel(guildId, channelId) {
    await GuildConfig.updateOne({ guildId }, { $set: { 'milestones.channelId': channelId ?? null } }, { upsert: true });
}

async function setMilestonesEnabled(guildId, enabled) {
    await GuildConfig.updateOne({ guildId }, { $set: { 'milestones.enabled': Boolean(enabled) } }, { upsert: true });
}

// Map(amount → how many members reached it)
async function countReached(guildId) {
    const rows = await MilestoneReached.aggregate([
        { $match: { guildId } },
        { $group: { _id: '$amount', count: { $sum: 1 } } },
    ]);
    return new Map(rows.map(row => [row._id, row.count]));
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
    flushMilestones,
    resolveTarget,
    takeOwedFor,
    returnOwed: unclaim,
    addMilestone,
    editMilestone,
    removeMilestone,
    resetMilestones,
    setMilestoneChannel,
    setMilestonesEnabled,
    countReached,
    syncMilestones,
    getMilestoneSummary,
    getMilestoneProgress,
    setMilestonePings,
};

// every balance change in lib/smooches.js reaches the listener from here on
module.exports._unsubscribe = onBalanceChange(handleBalanceChange);
