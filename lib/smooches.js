// Smooches: Ali's currency. Every balance change goes through this file.
// The database is a standalone mongod (no transactions), so each change to a
// wallet is a single atomic update, followed by a ledger row.
const Wallet = require('../models/walletSchema');
const SmoochLedger = require('../models/smoochLedgerSchema');
const GameDetails = require('../models/gameDetailsSchema');
const GameLog = require('../models/gameLogSchema');

// tuning knobs
const UNIT = 'S';
const BASE_AWARD = 10; // minimum award for a 30-minute, 2-player game
const HISTORY_SIZE = 20; // how many recent games the auto range looks at
const DEFAULT_MINUTES = 30; // assumed for a game with no history yet
const DEFAULT_PLAYERS = 2;
const MAX_RANGE = 10000;
const WELCOME_PURSE = 50;
const LOSER_SHARE = 0.25;
const MIN_PLAYERS_FOR_AWARD = 2;
const AWARD_COOLDOWN_MS = 10 * 60 * 1000;

// ---- pure helpers (no database) ----

function formatSmooches(amount) {
    return `${amount} ${UNIT}`;
}

function formatRange(range) {
    if (range.min === range.max) return formatSmooches(range.min);
    return `${range.min}–${formatSmooches(range.max)}`;
}

function clamp(value, low, high) {
    return Math.min(high, Math.max(low, value));
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// longer games and bigger tables pay more
function rangeFor(minutes, players) {
    const timeFactor = clamp(minutes / 30, 0.5, 4);
    const playerFactor = clamp(1 + (players - 2) * 0.25, 1, 2);
    const min = Math.round(BASE_AWARD * timeFactor * playerFactor);
    return { min, max: 2 * min };
}

// logs: recent GameLog entries for one game. The median keeps one bogus duration from skewing it.
function computeAutoRange(logs) {
    if (!logs.length) {
        return { ...rangeFor(DEFAULT_MINUTES, DEFAULT_PLAYERS), sampleSize: 0 };
    }
    const minutes = median(logs.map(log => log.gameDuration / 60));
    const players = median(logs.map(log => (log.winners?.length ?? 0) + (log.losers?.length ?? 0)));
    return { ...rangeFor(minutes, players), sampleSize: logs.length };
}

// winners get the whole roll, losers a consolation share of their own roll
function rollAward(range, isWinner) {
    const roll = range.min + Math.floor(Math.random() * (range.max - range.min + 1));
    if (roll <= 0) return 0;
    if (isWinner) return roll;
    return Math.max(1, Math.floor(roll * LOSER_SHARE));
}

// ---- wallets ----

async function writeLedger(guildId, userId, delta, reason, ref) {
    try {
        await SmoochLedger.create({ guildId, userId, delta, reason, ref: ref == null ? null : String(ref) });
    } catch (error) {
        // the balance already changed; losing the audit row is bad but not worth failing over
        console.error(`Could not write ledger row (${reason} ${delta} for ${userId} in ${guildId}):`, error);
    }
}

// creates the wallet with its welcome purse the first time we see this user in this server
async function ensureWallet(guildId, userId) {
    try {
        const result = await Wallet.updateOne(
            { guildId, userId },
            { $setOnInsert: { balance: WELCOME_PURSE } },
            { upsert: true },
        );
        if (result.upsertedCount) {
            await writeLedger(guildId, userId, WELCOME_PURSE, 'welcome', null);
        }
    } catch (error) {
        // two upserts raced and the other one created it
        if (error.code !== 11000) throw error;
    }
}

async function getWallet(guildId, userId) {
    await ensureWallet(guildId, userId);
    return Wallet.findOne({ guildId, userId }).lean();
}

function checkAmount(amount) {
    if (!Number.isInteger(amount) || amount < 0) {
        throw new Error(`Smooch amounts must be whole and non-negative, got ${amount}`);
    }
}

// returns the new balance. extraInc bumps stat counters in the same update.
async function credit(guildId, userId, amount, reason, ref = null, extraInc = {}) {
    checkAmount(amount);
    await ensureWallet(guildId, userId);
    const wallet = await Wallet.findOneAndUpdate(
        { guildId, userId },
        { $inc: { balance: amount, ...extraInc } },
        { new: true },
    );
    await writeLedger(guildId, userId, amount, reason, ref);
    return wallet.balance;
}

// returns the new balance, or null if the purse is too light (and then nothing changes)
async function debit(guildId, userId, amount, reason, ref = null, extraInc = {}) {
    checkAmount(amount);
    await ensureWallet(guildId, userId);
    const wallet = await Wallet.findOneAndUpdate(
        { guildId, userId, balance: { $gte: amount } },
        { $inc: { balance: -amount, ...extraInc } },
        { new: true },
    );
    if (!wallet) return null;
    await writeLedger(guildId, userId, -amount, reason, ref);
    return wallet.balance;
}

// ---- award ranges ----

// source: 'override' (set by an admin), 'auto' (from history) or 'default' (no history yet)
async function getRange(guildId, gameName, gameDetails = null) {
    const details = gameDetails ?? await GameDetails.findOne({ guildId, gameName }, { smoochRange: 1 }).lean();
    if (details?.smoochRange) {
        return { min: details.smoochRange.min, max: details.smoochRange.max, source: 'override', sampleSize: null };
    }
    const logs = await GameLog.find({ guildId, gameName }, { gameDuration: 1, winners: 1, losers: 1 })
        .sort({ timestamp: -1 })
        .limit(HISTORY_SIZE)
        .lean();
    const range = computeAutoRange(logs);
    return { ...range, source: logs.length ? 'auto' : 'default' };
}

function describeRange(range) {
    if (range.max <= 0) return 'none, this game pays no Smooches';
    if (range.source === 'override') return `${formatRange(range)} (set by the house)`;
    if (range.source === 'auto') {
        return `${formatRange(range)} (auto, from ${range.sampleSize} game${range.sampleSize === 1 ? '' : 's'})`;
    }
    return `${formatRange(range)} (until I've seen a game played)`;
}

// ---- game awards ----

// pays everyone in a finished game. gameLogId is the game's own log, already saved.
// returns { awards: [{playerId, amount}], cooldown: [playerId], skipped: null | 'players' | 'disabled' }
async function payAwards(guildId, gameName, gameLogId, winners, losers) {
    const players = [...winners, ...losers];
    const result = { awards: [], cooldown: [], skipped: null };

    if (players.length < MIN_PLAYERS_FOR_AWARD) {
        result.skipped = 'players';
        return result;
    }
    const range = await getRange(guildId, gameName);
    if (range.max <= 0) {
        result.skipped = 'disabled';
        return result;
    }

    // anyone paid for this same game in the last few minutes sits this one out
    const recentLogs = await GameLog.find({
        guildId,
        gameName,
        _id: { $ne: gameLogId },
        timestamp: { $gte: new Date(Date.now() - AWARD_COOLDOWN_MS) },
        'awards.amount': { $gt: 0 },
    }, { awards: 1 }).lean();
    const recentlyPaid = new Set(
        recentLogs.flatMap(log => log.awards.filter(a => a.amount > 0).map(a => a.playerId)),
    );

    for (const playerId of players) {
        if (recentlyPaid.has(playerId)) {
            result.cooldown.push(playerId);
            continue;
        }
        const amount = rollAward(range, winners.includes(playerId));
        if (amount <= 0) continue;
        try {
            await credit(guildId, playerId, amount, 'award', gameLogId, { totalAwarded: amount });
            result.awards.push({ playerId, amount });
        } catch (error) {
            console.error(`Could not award ${amount} S to ${playerId} for ${gameName}:`, error);
        }
    }

    await GameLog.updateOne({ _id: gameLogId }, { $set: { awards: result.awards } });
    return result;
}

module.exports = {
    UNIT,
    MAX_RANGE,
    WELCOME_PURSE,
    formatSmooches,
    formatRange,
    describeRange,
    computeAutoRange,
    rollAward,
    getWallet,
    credit,
    debit,
    getRange,
    payAwards,
};
