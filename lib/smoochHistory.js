// Smooch balances over time, read from the ledger. Each ledger row stores the balance it left
// behind (balanceAfter), except rows from before smooch graphs, where the reader falls back to
// summing deltas. No Discord and no canvas in here.
const SmoochLedger = require('../models/smoochLedgerSchema');
const Wallet = require('../models/walletSchema');

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_RANGE_MS = 60 * 1000; // a narrower range is widened to an hour, so the axis has width
const WIDENED_RANGE_MS = 60 * 60 * 1000;

// period choices, in days. all: from the earliest ledger row
const PERIODS = { '7d': 7, '30d': 30, '90d': 90, '365d': 365, all: null };

// which reasons count towards which line of /smooches history
const REASON_GROUPS = {
    award: 'games',
    bet_place: 'bets',
    bet_payout: 'bets',
    bet_refund: 'bets',
    welcome: 'welcome',
    admin: 'admin',
};

// ---- pure helpers (no database) ----

// rows: one user's ledger rows, sorted by timestamp then _id. Returns [{ _id, balanceAfter }] for
// the rows missing balanceAfter, keeping a running balance from 0. A row that already has
// balanceAfter resets the running balance to it.
function fillBalances(rows) {
    const filled = [];
    let running = 0;
    for (const row of rows) {
        if (row.balanceAfter == null) {
            running += row.delta;
            filled.push({ _id: row._id, balanceAfter: running });
        } else {
            running = row.balanceAfter;
        }
    }
    return filled;
}

// { from, to } for a period counted back from now. earliest: the first ledger row, used by 'all'.
function periodRange(period, now = new Date(), earliest = null) {
    if (!(period in PERIODS)) throw new Error(`Unknown period ${period}`);
    const to = new Date(now);
    const days = PERIODS[period];
    let from = days === null ? new Date(earliest ?? to) : new Date(to.getTime() - days * DAY_MS);
    if (to - from < MIN_RANGE_MS) from = new Date(to.getTime() - WIDENED_RANGE_MS);
    return { from, to };
}

// [{ t, balance }] for one user from from to to. startBalance: the balance at from, or null
// if they had no purse yet (then the line starts at their first row). rows: their ledger rows
// inside the range, oldest first. The last balance is carried on to to.
function buildSeries(startBalance, rows, from, to) {
    const points = [];
    let balance = startBalance;
    if (startBalance != null) points.push({ t: new Date(from), balance: startBalance });
    for (const row of rows) {
        balance = row.balanceAfter ?? (balance ?? 0) + row.delta;
        points.push({ t: new Date(row.timestamp), balance });
    }
    if (points.length) points.push({ t: new Date(to), balance });
    return points;
}

// { start, now, change, high, low } over a series' points, or null without points
function summarize(points) {
    if (!points.length) return null;
    const balances = points.map(point => point.balance);
    const start = balances[0];
    const now = balances[balances.length - 1];
    return { start, now, change: now - start, high: Math.max(...balances), low: Math.min(...balances) };
}

// the deltas of some ledger rows, summed into { games, bets, welcome, admin }
function sumByReason(rows) {
    const sums = { games: 0, bets: 0, welcome: 0, admin: 0 };
    for (const row of rows) {
        const group = REASON_GROUPS[row.reason];
        if (group) sums[group] += row.delta;
    }
    return sums;
}

// ---- database ----

// the balance a user held just before from, or null if they had no purse then
async function balanceBefore(guildId, userId, from) {
    const latest = await SmoochLedger.findOne(
        { guildId, userId, timestamp: { $lt: from } },
        { balanceAfter: 1 },
    ).sort({ timestamp: -1, _id: -1 }).lean();
    if (!latest) return null;
    if (latest.balanceAfter != null) return latest.balanceAfter;
    // an old row from before balanceAfter: add up everything before from instead
    const [sum] = await SmoochLedger.aggregate([
        { $match: { guildId, userId, timestamp: { $lt: from } } },
        { $group: { _id: null, total: { $sum: '$delta' } } },
    ]);
    return sum?.total ?? 0;
}

// [{ userId, points, rows }] in the order given, for users with anything to draw.
// rows: their ledger rows inside the range, for sumByReason.
async function getBalanceSeries(guildId, userIds, { from, to }) {
    const all = await Promise.all(userIds.map(async userId => {
        const [start, rows] = await Promise.all([
            balanceBefore(guildId, userId, from),
            SmoochLedger.find({ guildId, userId, timestamp: { $gte: from, $lte: to } })
                .sort({ timestamp: 1, _id: 1 })
                .lean(),
        ]);
        return { userId, points: buildSeries(start, rows, from, to), rows };
    }));
    return all.filter(series => series.points.length);
}

// the time of the earliest ledger row among these users, or null
async function earliestRow(guildId, userIds) {
    const first = await SmoochLedger.findOne({ guildId, userId: { $in: userIds } }, { timestamp: 1 })
        .sort({ timestamp: 1 })
        .lean();
    return first?.timestamp ?? null;
}

// the richest non-empty purses in a server, richest first
async function topWallets(guildId, limit = 20) {
    return Wallet.find({ guildId, balance: { $gt: 0 } }, { userId: 1, balance: 1 })
        .sort({ balance: -1, userId: 1 })
        .limit(limit)
        .lean();
}

// never creates a wallet (getWallet would hand out a welcome purse)
async function hasWallet(guildId, userId) {
    return Boolean(await Wallet.exists({ guildId, userId }));
}

module.exports = {
    PERIODS,
    fillBalances,
    periodRange,
    buildSeries,
    summarize,
    sumByReason,
    balanceBefore,
    getBalanceSeries,
    earliestRow,
    topWallets,
    hasWallet,
};
