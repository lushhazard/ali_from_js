// Smooches: Ali's currency. Every balance change goes through this file.
// The database is a standalone mongod (no transactions), so each change to a
// wallet is a single atomic update, and every one of them ends in afterBalanceChange:
// a ledger row, then the listeners registered with onBalanceChange.
const Wallet = require('../models/walletSchema');
const SmoochLedger = require('../models/smoochLedgerSchema');
const GameDetails = require('../models/gameDetailsSchema');
const GameLog = require('../models/gameLogSchema');
const Bet = require('../models/betSchema');
const { randomUUID } = require('crypto');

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
const BET_WINDOW_MS = 10 * 60 * 1000;
const MAX_BET = 1000000;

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

// ---- balance-change hook ----

// listeners run after every balance change, awaited in order, so keep them quick
const listeners = [];

// listener(change) with change = { guildId, userId, before, after, delta, reason, ref, timestamp }.
// Returns a function that unsubscribes it.
// Changes to one purse can run at the same time, so their calls (and ledger rows) may interleave:
// a change ending at 57 can arrive before the one ending at 56. Rely only on each change's own
// before/after, never on arrival order or on the highest balance seen so far. Readers of the
// ledger shouldn't assume its {timestamp, _id} order is the order the changes were applied in.
function onBalanceChange(listener) {
    listeners.push(listener);
    return () => {
        const index = listeners.indexOf(listener);
        if (index !== -1) listeners.splice(index, 1);
    };
}

// runs once for every change to a balance: writes the ledger row, then tells the listeners.
// Never throws: the balance has already changed by the time this runs.
// Calls for concurrent changes interleave (see onBalanceChange): the order isn't the apply order.
async function afterBalanceChange({ guildId, userId, before, after, delta, reason, ref, timestamp }) {
    // frozen, so one listener can't change what the next one sees
    const change = Object.freeze({
        guildId, userId, before, after, delta, reason, ref: ref == null ? null : String(ref), timestamp,
    });
    try {
        await SmoochLedger.create({ guildId, userId, delta, reason, ref: change.ref, balanceAfter: after, timestamp });
    } catch (error) {
        // losing the audit row is bad but not worth failing over
        console.error(`Could not write ledger row (${reason} ${delta} for ${userId} in ${guildId}):`, error);
    }
    for (const listener of [...listeners]) {
        try {
            await listener(change);
        } catch (error) {
            console.error(`A balance-change listener failed (${reason} ${delta} for ${userId} in ${guildId}):`, error);
        }
    }
}

// ---- wallets ----

// creates the wallet with its welcome purse the first time we see this user in this server
async function ensureWallet(guildId, userId) {
    try {
        const result = await Wallet.updateOne(
            { guildId, userId },
            { $setOnInsert: { balance: WELCOME_PURSE } },
            { upsert: true },
        );
        if (result.upsertedCount) {
            await afterBalanceChange({
                guildId, userId, before: 0, after: WELCOME_PURSE, delta: WELCOME_PURSE,
                reason: 'welcome', ref: null, timestamp: new Date(),
            });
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
// An amount of 0 only bumps the counters: no ledger row, and no balance-change hook.
async function credit(guildId, userId, amount, reason, ref = null, extraInc = {}) {
    checkAmount(amount);
    await ensureWallet(guildId, userId);
    const wallet = await Wallet.findOneAndUpdate(
        { guildId, userId },
        { $inc: { balance: amount, ...extraInc } },
        { new: true },
    );
    const timestamp = new Date();
    if (amount > 0) {
        const after = wallet.balance;
        await afterBalanceChange({ guildId, userId, before: after - amount, after, delta: amount, reason, ref, timestamp });
    }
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
    const timestamp = new Date();
    const after = wallet.balance;
    await afterBalanceChange({ guildId, userId, before: after + amount, after, delta: -amount, reason, ref, timestamp });
    return wallet.balance;
}

// ---- award ranges ----

// source: 'override' (set by an admin), 'auto' (from history) or 'default' (no history yet)
async function getRange(guildId, gameName, gameDetails = null) {
    const details = gameDetails ?? await GameDetails.findOne({ guildId, gameName }, { smoochRange: 1 }).lean();
    if (details?.smoochRange) {
        return { min: details.smoochRange.min, max: details.smoochRange.max, source: 'override', sampleSize: null };
    }
    // voided games are bogus, so they don't shape the range (voidedAt: null also matches old logs)
    const logs = await GameLog.find({ guildId, gameName, voidedAt: null }, { gameDuration: 1, winners: 1, losers: 1 })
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

// ---- betting ----

// pari-mutuel split of one round's bets. Pure: returns [{ bet, status, payout }] in the order given.
// bets: [{ amount, pickId, createdAt }], oldest first. winners and players are user ids.
function splitPot(bets, winners, players) {
    const playing = new Set(players);
    const winning = new Set(winners);

    // a bet on someone who didn't play goes back to its owner
    const live = bets.filter(bet => playing.has(bet.pickId));
    const pot = live.reduce((sum, bet) => sum + bet.amount, 0);
    const winningBets = live.filter(bet => winning.has(bet.pickId));
    const winningStake = winningBets.reduce((sum, bet) => sum + bet.amount, 0);

    const payouts = new Map();
    if (winningStake > 0) {
        let paid = 0;
        for (const bet of winningBets) {
            const share = Math.floor(bet.amount * pot / winningStake);
            payouts.set(bet, share);
            paid += share;
        }
        // rounding dust goes to the biggest winning stake, the earliest one on a tie
        const biggest = winningBets.reduce((best, bet) => (bet.amount > best.amount ? bet : best));
        payouts.set(biggest, payouts.get(biggest) + pot - paid);
    }

    return bets.map(bet => {
        if (!playing.has(bet.pickId) || winningStake === 0) {
            return { bet, status: 'refunded', payout: bet.amount };
        }
        if (payouts.has(bet)) return { bet, status: 'won', payout: payouts.get(bet) };
        return { bet, status: 'lost', payout: 0 };
    });
}

// close the table for a round, e.g. once results are being entered
async function closeBetting(guildId, gameName, roundId) {
    const now = new Date();
    await GameDetails.updateOne(
        { guildId, gameName, roundId, betsCloseAt: { $gt: now } },
        { $set: { betsCloseAt: now } },
    );
}

async function clearRound(guildId, gameName, roundId) {
    await GameDetails.updateOne({ guildId, gameName, roundId }, { $set: { roundId: null, betsCloseAt: null } });
}

// starts a fresh round for a game that was just started. Returns { roundId, betsCloseAt }.
async function openRound(guildId, gameName) {
    // a round can only be left behind if its settlement failed; give those stakes back first
    await refundRound(guildId, gameName);
    const roundId = randomUUID();
    const betsCloseAt = new Date(Date.now() + BET_WINDOW_MS);
    await GameDetails.updateOne({ guildId, gameName }, { $set: { roundId, betsCloseAt } });
    return { roundId, betsCloseAt };
}

async function openBetsFor(roundId, bettorId) {
    return Bet.find({ roundId, bettorId, status: 'open' }).lean();
}

// returns { ok: true, amount, total, balance } or { error, ... }:
// 'nogame' | 'noround' | 'closed' | 'otherpick' (with pickId) | 'funds' (with balance)
async function placeBet(guildId, gameName, bettorId, pickId, amount) {
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_BET) {
        throw new Error(`Bets must be whole and between 1 and ${MAX_BET}, got ${amount}`);
    }
    const details = await GameDetails.findOne({ guildId, gameName }, { roundId: 1, betsCloseAt: 1 }).lean();
    if (!details) return { error: 'nogame' };
    if (!details.roundId) return { error: 'noround' };
    if (!(details.betsCloseAt > new Date())) return { error: 'closed' };
    const roundId = details.roundId;

    const earlier = await openBetsFor(roundId, bettorId);
    if (earlier.length && earlier[0].pickId !== pickId) {
        return { error: 'otherpick', pickId: earlier[0].pickId };
    }

    const balance = await debit(guildId, bettorId, amount, 'bet_place', roundId);
    if (balance === null) {
        return { error: 'funds', balance: (await getWallet(guildId, bettorId)).balance };
    }

    let bet;
    try {
        bet = await Bet.create({ guildId, gameName, roundId, bettorId, pickId, amount });
    } catch (error) {
        await credit(guildId, bettorId, amount, 'bet_refund', roundId);
        throw error;
    }

    // the table may have closed, or another bet of ours landed, while this one was going down
    const [after, mine] = await Promise.all([
        GameDetails.findOne({ guildId, gameName }, { roundId: 1, betsCloseAt: 1 }).lean(),
        openBetsFor(roundId, bettorId),
    ]);
    let problem = null;
    if (!after || after.roundId !== roundId || !(after.betsCloseAt > new Date())) {
        problem = { error: 'closed' };
    } else {
        const otherPick = mine.find(other => other.pickId !== pickId);
        if (otherPick) problem = { error: 'otherpick', pickId: otherPick.pickId };
    }
    if (problem) {
        // only take the bet back if settlement hasn't already counted it
        const undone = await Bet.findOneAndDelete({ _id: bet._id, status: 'open' });
        if (undone) {
            await credit(guildId, bettorId, amount, 'bet_refund', bet._id);
            return problem;
        }
    }

    const total = mine.filter(other => other.pickId === pickId).reduce((sum, other) => sum + other.amount, 0);
    return { ok: true, amount, total, balance };
}

// pays out one settled bet at a time. The status flip comes first, so a crash can under-pay, never pay twice.
async function applyOutcome(guildId, outcome) {
    const applied = [];
    for (const { bet, status, payout } of outcome) {
        const flipped = await Bet.updateOne(
            { _id: bet._id, status: 'open' },
            { $set: { status, payout, settledAt: new Date() } },
        );
        if (!flipped.modifiedCount) continue; // someone else settled it
        try {
            if (status === 'won') {
                await credit(guildId, bet.bettorId, payout, 'bet_payout', bet._id, { totalBetWon: payout - bet.amount });
            } else if (status === 'lost') {
                await credit(guildId, bet.bettorId, 0, 'bet_payout', bet._id, { totalBetLost: bet.amount });
            } else {
                await credit(guildId, bet.bettorId, payout, 'bet_refund', bet._id);
            }
            applied.push({ bet, status, payout });
        } catch (error) {
            console.error(`UNPAID: bet ${bet._id} was marked ${status} but ${payout} S never reached ${bet.bettorId}:`, error);
        }
    }
    return applied;
}

// one line per bettor: { bettorId, staked, payout, status }, biggest payout first
function summarizeByBettor(applied) {
    const byBettor = new Map();
    for (const { bet, status, payout } of applied) {
        const entry = byBettor.get(bet.bettorId) ?? { bettorId: bet.bettorId, staked: 0, payout: 0, status };
        entry.staked += bet.amount;
        entry.payout += payout;
        byBettor.set(bet.bettorId, entry);
    }
    return [...byBettor.values()].sort((a, b) => b.payout - a.payout);
}

// settles a finished round. Returns null if there was no round, else
// { pot, bettors: [{ bettorId, staked, payout, status }] }
async function settleRound(guildId, gameName, roundId, winners, losers) {
    if (!roundId) return null;
    await closeBetting(guildId, gameName, roundId);
    const bets = await Bet.find({ roundId, status: 'open' }).sort({ createdAt: 1, _id: 1 }).lean();
    const outcome = splitPot(bets, winners, [...winners, ...losers]);
    const applied = await applyOutcome(guildId, outcome);
    await clearRound(guildId, gameName, roundId);

    const pot = applied.filter(a => a.status !== 'refunded').reduce((sum, a) => sum + a.bet.amount, 0);
    return { pot, bettors: summarizeByBettor(applied) };
}

// gives every open stake on a game's round back and clears the round.
// Returns null if there was no round, else { count, total }.
async function refundRound(guildId, gameName) {
    const details = await GameDetails.findOne({ guildId, gameName }, { roundId: 1 }).lean();
    if (!details?.roundId) return null;
    const roundId = details.roundId;
    await closeBetting(guildId, gameName, roundId);
    const bets = await Bet.find({ roundId, status: 'open' }).lean();
    const applied = await applyOutcome(guildId, bets.map(bet => ({ bet, status: 'refunded', payout: bet.amount })));
    await clearRound(guildId, gameName, roundId);
    return { count: applied.length, total: applied.reduce((sum, a) => sum + a.payout, 0) };
}

// open bets on a game's current round, for /bet list. Returns null if there's no round.
async function getRound(guildId, gameName) {
    const details = await GameDetails.findOne({ guildId, gameName }, { roundId: 1, betsCloseAt: 1 }).lean();
    if (!details?.roundId) return null;
    const bets = await Bet.find({ roundId: details.roundId, status: 'open' }).lean();
    return { roundId: details.roundId, betsCloseAt: details.betsCloseAt, bets };
}

module.exports = {
    UNIT,
    MAX_RANGE,
    MAX_BET,
    WELCOME_PURSE,
    formatSmooches,
    formatRange,
    describeRange,
    computeAutoRange,
    rollAward,
    getWallet,
    onBalanceChange,
    credit,
    debit,
    getRange,
    payAwards,
    splitPot,
    openRound,
    closeBetting,
    placeBet,
    settleRound,
    refundRound,
    getRound,
};
