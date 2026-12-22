// Reminders: creating, joining, leaving, cancelling, and claiming and delivering due ones.
// The database is the queue (see lib/reminderScheduler.js): every change after creation is
// a single conditional update, so two bot instances can't both deliver one reminder.
// Requiring this file connects to nothing and reads no config.
const { PermissionFlagsBits } = require('discord.js');
const Reminder = require('../models/reminderSchema');

// limits
const MAX_MESSAGE = 1000;
const MAX_PENDING_PER_USER = 25;
const MAX_PENDING_PER_GUILD = 200;
const MAX_TARGETS = 25;
const MAX_ROLES = 1;

// delivery
const LATE_NOTE_MS = 2 * 60 * 1000; // later than this gets an apology
const KEEP_FINISHED_MS = 30 * 24 * 3600 * 1000; // finished reminders are deleted after this
const FAILED_LIST_MS = 7 * 24 * 3600 * 1000; // how far back /remind list shows failures
const STALE_MS = 5 * 60 * 1000; // a `sending` claim older than this is taken over
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [60 * 1000, 5 * 60 * 1000];
const MAX_CONTENT = 2000; // Discord's message limit

// Discord error codes that won't go away by trying again
const PERMANENT_CODES = new Set([
    10003, // Unknown Channel
    10008, // Unknown Message
    10013, // Unknown User
    50001, // Missing Access
    50007, // Cannot send messages to this user
    50013, // Missing Permissions
    50083, // Operation on an archived thread
    'not_found', // the fetch returned nothing (see discordAdapter)
]);

const noPings = { parse: [] };

// ---- pure helpers ----

// "<@1> <@!2> <@&3> 4 and noise" -> { userIds: ['1', '2', '4'], roleIds: ['3'] }, each unique
function parseTargets(text) {
    const userIds = new Set();
    const roleIds = new Set();
    for (const match of String(text ?? '').matchAll(/<@&(\d{17,20})>|<@!?(\d{17,20})>|(?<![\d&!@])(\d{17,20})(?!\d)/g)) {
        if (match[1]) roleIds.add(match[1]);
        else userIds.add(match[2] ?? match[3]);
    }
    return { userIds: [...userIds], roleIds: [...roleIds] };
}

function quote(text) {
    return String(text).split('\n').map(line => `> ${line}`).join('\n');
}

const seconds = date => Math.floor(new Date(date).getTime() / 1000);

function isPersonal(reminder) {
    return !reminder.roleId && reminder.targets.length === 1 && reminder.targets[0] === reminder.creatorId;
}

function mentionsFor(reminder) {
    return { parse: [], users: [...reminder.targets], roles: reminder.roleId ? [reminder.roleId] : [] };
}

// the message that rings: { content, allowedMentions }. `intro` goes above it (the DM fallback).
function buildReminderMessage(reminder, { now = Date.now(), intro = null } = {}) {
    let header;
    if (isPersonal(reminder)) {
        header = `⏰ <@${reminder.creatorId}>, you asked Ali to remind you:`;
    } else {
        const pings = [...reminder.targets.map(id => `<@${id}>`), ...(reminder.roleId ? [`<@&${reminder.roleId}>`] : [])];
        header = `⏰ ${pings.join(' ')}, a reminder from <@${reminder.creatorId}>:`;
    }
    if (intro) header = `${intro}\n${header}`;

    let footer = `-# Noted <t:${seconds(reminder.createdAt ?? now)}:R>.`;
    if (now - new Date(reminder.dueAt).getTime() > LATE_NOTE_MS) {
        footer += `\n-# Ali dozed off behind the stall, sorry: this was due <t:${seconds(reminder.dueAt)}:R>.`;
    }

    const room = MAX_CONTENT - header.length - footer.length - 2;
    let body = quote(reminder.message);
    if (body.length > room) {
        let keep = reminder.message.length;
        do {
            keep--;
            body = quote(`${reminder.message.slice(0, keep).trimEnd()}…`);
        } while (body.length > room && keep > 0);
    }
    return { content: `${header}\n${body}\n${footer}`, allowedMentions: mentionsFor(reminder) };
}

function buildFallbackDM(reminder, { now = Date.now() } = {}) {
    return buildReminderMessage(reminder, { now, intro: "Ali couldn't reach the channel, so here's your reminder by post:" });
}

// posted in the channel when a private reminder's DM fails: never contains the text.
// Only says the DMs are shut when Discord said so (50007); otherwise it stays neutral.
function buildPrivateFailureNotice(reminder, { reason = 'unreachable' } = {}) {
    const why = reason === 'dms_closed'
        ? 'but your DMs are shut. Open them and look in'
        : "but Ali couldn't get it to you by post. Look in";
    return {
        content: `<@${reminder.creatorId}>, Ali has a private note for you, ${why} \`/remind list\`.`,
        allowedMentions: { parse: [], users: [reminder.creatorId], roles: [] },
    };
}

// the creator, or a moderator: Manage Messages in the reminder's own server and channel.
// `where` is the interaction's { guildId, channelId }, which memberPermissions belong to.
function canCancel(reminder, userId, memberPermissions, where = {}) {
    if (reminder.creatorId === userId) return true;
    if (!reminder.guildId || reminder.guildId !== where.guildId || reminder.channelId !== where.channelId) return false;
    return Boolean(memberPermissions?.has?.(PermissionFlagsBits.ManageMessages));
}

function classifyError(err) {
    if (!err) return 'permanent';
    return PERMANENT_CODES.has(err.code) ? 'permanent' : 'transient';
}

function errorText(err) {
    return String(err?.message ?? err ?? 'unknown error').slice(0, 500);
}

// which sends to try, in order, and what to do if they fail for good
function planDelivery(reminder) {
    if (reminder.delivery === 'channel') {
        const users = reminder.targets.length ? reminder.targets : [reminder.creatorId];
        return {
            primary: [{ kind: 'channel', channelId: reminder.channelId }],
            fallback: users.map(userId => ({ kind: 'dm', userId })),
            notice: null,
        };
    }
    const users = reminder.targets.length ? reminder.targets : [reminder.creatorId];
    return {
        primary: users.map(userId => ({ kind: 'dm', userId })),
        fallback: [],
        // set in a server channel: say so there (without the text). Set in a DM: nowhere else to go.
        notice: reminder.guildId ? { kind: 'channel', channelId: reminder.channelId } : null,
    };
}

// ---- database: creating and managing ----

const finished = now => ({ finishedAt: new Date(now), expireAt: new Date(now + KEEP_FINISHED_MS) });

// -> { reminder } or { error: 'user_limit' | 'guild_limit' | 'too_many_targets' }
async function createReminder(fields, { limits = {} } = {}) {
    const perUser = limits.perUser ?? MAX_PENDING_PER_USER;
    const perGuild = limits.perGuild ?? MAX_PENDING_PER_GUILD;
    const { guildId = null, creatorId } = fields;

    const targets = [...new Set([creatorId, ...(fields.targets ?? [])])];
    if (targets.length > MAX_TARGETS) return { error: 'too_many_targets' };

    if (await Reminder.countDocuments({ creatorId, status: 'pending' }) >= perUser) {
        return { error: 'user_limit' };
    }
    if (guildId && await Reminder.countDocuments({ guildId, status: 'pending' }) >= perGuild) {
        return { error: 'guild_limit' };
    }

    const reminder = await Reminder.create({
        guildId,
        channelId: fields.channelId,
        creatorId,
        targets,
        roleId: fields.roleId ?? null,
        message: fields.message,
        whenInput: fields.whenInput ?? '',
        delivery: fields.delivery ?? 'channel',
        dueAt: fields.dueAt,
    });
    return { reminder };
}

function setMessageId(id, messageId) {
    return Reminder.updateOne({ _id: id }, { $set: { messageId } });
}

// only for undoing a creation whose confirmation couldn't be sent
function deleteReminder(id) {
    return Reminder.deleteOne({ _id: id });
}

function findReminder(id) {
    return Reminder.findById(id).lean();
}

function pendingCreatedBy(userId, limit = MAX_PENDING_PER_USER) {
    return Reminder.find({ creatorId: userId, status: 'pending' }).sort({ dueAt: 1 }).limit(limit).lean();
}

// what /remind list shows: your pending ones, the ones you're on here, and recent failures
async function listForUser(userId, guildId, { now = Date.now() } = {}) {
    const [created, on, failed] = await Promise.all([
        pendingCreatedBy(userId, 0),
        guildId
            ? Reminder.find({ guildId, targets: userId, creatorId: { $ne: userId }, status: 'pending' }).sort({ dueAt: 1 }).lean()
            : [],
        Reminder.find({ creatorId: userId, status: 'failed', finishedAt: { $gte: new Date(now - FAILED_LIST_MS) } })
            .sort({ finishedAt: -1 }).lean(),
    ]);
    return { created, on, failed };
}

// -> the cancelled reminder, or null if it wasn't pending any more. The caller checks canCancel.
function cancelReminder(id, byUserId, { now = Date.now() } = {}) {
    return Reminder.findOneAndUpdate(
        { _id: id, status: 'pending' },
        { $set: { status: 'cancelled', cancelledBy: byUserId, ...finished(now) } },
        { new: true },
    ).lean();
}

// -> { status: 'joined' | 'already' | 'full' | 'gone' | 'private', reminder }
async function joinReminder(id, userId) {
    const joined = await Reminder.findOneAndUpdate(
        {
            _id: id,
            status: 'pending',
            delivery: 'channel',
            targets: { $ne: userId },
            // the array can't pass MAX_TARGETS, even with joins racing
            [`targets.${MAX_TARGETS - 1}`]: { $exists: false },
        },
        { $addToSet: { targets: userId } },
        { new: true },
    ).lean();
    if (joined) return { status: 'joined', reminder: joined };

    const reminder = await findReminder(id);
    if (!reminder || reminder.status !== 'pending') return { status: 'gone', reminder };
    if (reminder.delivery === 'dm') return { status: 'private', reminder };
    if (reminder.targets.includes(userId)) return { status: 'already', reminder };
    if (reminder.targets.length >= MAX_TARGETS) return { status: 'full', reminder };
    return { status: 'gone', reminder };
}

// -> { status: 'left' | 'left_and_cancelled' | 'not_on' | 'gone', reminder }
async function leaveReminder(id, userId, { now = Date.now() } = {}) {
    const left = await Reminder.findOneAndUpdate(
        { _id: id, status: 'pending', targets: userId },
        { $pull: { targets: userId } },
        { new: true },
    ).lean();
    if (!left) {
        const reminder = await findReminder(id);
        if (!reminder || reminder.status !== 'pending') return { status: 'gone', reminder };
        return { status: 'not_on', reminder };
    }
    // nobody left to remind: tear the page out
    const cancelled = await Reminder.findOneAndUpdate(
        { _id: id, status: 'pending', targets: { $size: 0 }, roleId: null },
        { $set: { status: 'cancelled', cancelledBy: userId, ...finished(now) } },
        { new: true },
    ).lean();
    if (cancelled) return { status: 'left_and_cancelled', reminder: cancelled };
    return { status: 'left', reminder: left };
}

// ---- database: the scheduler's side ----

// atomically take the oldest due reminder (or a stale claim), or null
function claimNext(now, instanceId) {
    return Reminder.findOneAndUpdate(
        {
            $or: [
                { status: 'pending', dueAt: { $lte: new Date(now) } },
                { status: 'sending', claimedAt: { $lte: new Date(now - STALE_MS) }, attempts: { $lt: MAX_ATTEMPTS } },
            ],
        },
        { $set: { status: 'sending', claimedBy: instanceId, claimedAt: new Date(now) }, $inc: { attempts: 1 } },
        { sort: { dueAt: 1 }, new: true },
    ).lean();
}

// every change after a claim is conditional on still holding it
async function updateClaimed(reminder, instanceId, update) {
    const result = await Reminder.updateOne({ _id: reminder._id, status: 'sending', claimedBy: instanceId }, update);
    if (!result.modifiedCount) {
        console.warn(`Reminder ${reminder._id}: claim lost before it could be updated (another instance took it over).`);
    }
    return result.modifiedCount === 1;
}

function markSent(reminder, instanceId, { now = Date.now(), note = null } = {}) {
    return updateClaimed(reminder, instanceId, {
        $set: { status: 'sent', sentAt: new Date(now), lastError: note, ...finished(now) },
    });
}

function markFailed(reminder, instanceId, error, { now = Date.now(), reason = 'unreachable' } = {}) {
    return updateClaimed(reminder, instanceId, {
        $set: { status: 'failed', lastError: errorText(error), failReason: reason, ...finished(now) },
    });
}

function retryLater(reminder, instanceId, error, now = Date.now()) {
    const wait = BACKOFF_MS[Math.min(Math.max(reminder.attempts - 1, 0), BACKOFF_MS.length - 1)];
    return updateClaimed(reminder, instanceId, {
        $set: {
            status: 'pending',
            dueAt: new Date(now + wait),
            claimedBy: null,
            claimedAt: null,
            lastError: errorText(error),
        },
    });
}

// stale claims that have used up their attempts: give up on them. Returns the ones marked failed.
async function sweepExhausted(now = Date.now()) {
    const filter = { status: 'sending', claimedAt: { $lte: new Date(now - STALE_MS) }, attempts: { $gte: MAX_ATTEMPTS } };
    const stuck = await Reminder.find(filter).lean();
    const failed = [];
    for (const reminder of stuck) {
        const result = await Reminder.updateOne({ _id: reminder._id, ...filter }, {
            $set: {
                status: 'failed',
                lastError: `gave up after ${MAX_ATTEMPTS} attempts (the bot kept stopping mid-delivery)`,
                failReason: 'gave_up',
                ...finished(now),
            },
        });
        if (result.modifiedCount) {
            console.error(`Reminder ${reminder._id}: gave up after ${MAX_ATTEMPTS} delivery attempts.`);
            failed.push(reminder);
        }
    }
    return failed;
}

async function earliestPendingDueAt() {
    const next = await Reminder.findOne({ status: 'pending' }).sort({ dueAt: 1 }).select('dueAt').lean();
    return next ? next.dueAt : null;
}

// ---- delivery ----

// try each step; -> { sent: number, transient: Error | null, permanent: Error | null }
async function runSteps(steps, payloadFor, adapter, reminder) {
    const outcome = { sent: 0, transient: null, permanent: null };
    for (const step of steps) {
        try {
            if (step.kind === 'channel') await adapter.sendToChannel(step.channelId, payloadFor(step));
            else await adapter.sendDM(step.userId, payloadFor(step));
            outcome.sent++;
        } catch (err) {
            const kind = classifyError(err);
            const where = step.kind === 'channel' ? `channel ${step.channelId}` : `user ${step.userId}`;
            console.error(`Reminder ${reminder._id}: ${kind} error sending to ${where}:`, err?.message ?? err);
            outcome[kind] = err ?? new Error('not found');
        }
    }
    return outcome;
}

// deliver one claimed reminder -> 'sent' | 'retry' | 'failed' | 'error'. Never throws.
async function deliver(reminder, adapter, { now = Date.now(), instanceId }) {
    try {
        const plan = planDelivery(reminder);
        const message = buildReminderMessage(reminder, { now });

        const primary = await runSteps(plan.primary, () => message, adapter, reminder);
        let result;
        if (primary.sent) {
            await markSent(reminder, instanceId, { now });
            result = 'sent';
        } else if (primary.transient && reminder.attempts < MAX_ATTEMPTS) {
            await retryLater(reminder, instanceId, primary.transient, now);
            return 'retry';
        } else if (plan.fallback.length) {
            const fallbackMessage = buildFallbackDM(reminder, { now });
            const fallback = await runSteps(plan.fallback, () => fallbackMessage, adapter, reminder);
            const reason = errorText(primary.permanent ?? primary.transient);
            if (fallback.sent) {
                await markSent(reminder, instanceId, { now, note: `channel failed (${reason}), sent by DM` });
                result = 'sent';
            } else {
                await markFailed(reminder, instanceId, `channel failed (${reason}) and every DM failed`, { now });
                result = 'failed';
            }
        } else {
            // "DMs shut" only when that's all Discord said, not after transient errors
            const reason = !primary.transient && primary.permanent?.code === 50007 ? 'dms_closed' : 'unreachable';
            if (plan.notice) {
                await runSteps([plan.notice], () => buildPrivateFailureNotice(reminder, { reason }), adapter, reminder);
            }
            await markFailed(reminder, instanceId, primary.permanent ?? primary.transient, { now, reason });
            result = 'failed';
        }

        if (reminder.messageId && adapter.removeButtons) {
            await adapter.removeButtons(reminder.channelId, reminder.messageId);
        }
        return result;
    } catch (err) {
        // most likely the database: the claim goes stale and is retried in 5 minutes
        console.error(`Reminder ${reminder._id}: delivery failed unexpectedly:`, err);
        return 'error';
    }
}

// the real sends, wrapped so tests can swap in a fake
function discordAdapter(client) {
    const notFound = what => Object.assign(new Error(`${what} not found`), { code: 'not_found' });
    return {
        async sendToChannel(channelId, payload) {
            const channel = await client.channels.fetch(channelId);
            if (!channel || !channel.isSendable?.()) throw notFound(`channel ${channelId}`);
            return channel.send(payload);
        },
        async sendDM(userId, payload) {
            const user = await client.users.fetch(userId);
            if (!user) throw notFound(`user ${userId}`);
            return user.send(payload);
        },
        // best effort: a stale button just says the reminder has already rung
        async removeButtons(channelId, messageId) {
            if (!channelId || !messageId) return;
            try {
                const channel = await client.channels.fetch(channelId);
                await channel?.messages?.edit(messageId, { components: [] });
            } catch (err) {
                console.error(`Could not remove the buttons from reminder message ${messageId}:`, err.message);
            }
        },
    };
}

module.exports = {
    MAX_MESSAGE,
    MAX_PENDING_PER_USER,
    MAX_PENDING_PER_GUILD,
    MAX_TARGETS,
    MAX_ROLES,
    LATE_NOTE_MS,
    KEEP_FINISHED_MS,
    FAILED_LIST_MS,
    STALE_MS,
    MAX_ATTEMPTS,
    BACKOFF_MS,
    noPings,
    parseTargets,
    quote,
    isPersonal,
    buildReminderMessage,
    buildFallbackDM,
    buildPrivateFailureNotice,
    canCancel,
    classifyError,
    planDelivery,
    createReminder,
    setMessageId,
    deleteReminder,
    findReminder,
    pendingCreatedBy,
    listForUser,
    cancelReminder,
    joinReminder,
    leaveReminder,
    claimNext,
    markSent,
    markFailed,
    retryLater,
    sweepExhausted,
    earliestPendingDueAt,
    deliver,
    discordAdapter,
};
