// Smooch balances over time, read from the ledger. Each ledger row stores the balance it left
// behind (balanceAfter), except rows from before smooch graphs, where the reader falls back to
// summing deltas. No Discord and no canvas in here.
//
// Concurrent changes to one purse can land in the ledger in a slightly different
// { timestamp, _id } order from the order they were applied in, so balanceAfter can dip for a
// row or two. That isn't corruption: each row's balanceAfter - delta names the balance it was
// applied to, so rows close together in time are put back into that chain order (orderRows),
// and a series always ends at the live wallet balance.
const SmoochLedger = require('../models/smoochLedgerSchema');
const Wallet = require('../models/walletSchema');

const CLUSTER_MS = 2000; // rows of one purse closer than this may be out of order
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

// rows: one user's ledger rows, sorted by timestamp then _id. Works out balanceAfter for the rows
// missing it, and finds where rows were lost. Returns:
//   filled: [{ _id, balanceAfter }] for the rows that had none
//   gaps:   [{ at, amount }] wherever the balance a row was applied to isn't the balance the row
//           before it left (amount: what the lost rows came to; at: the first row after them)
//   end:    the balance after the last row, by the ledger
// Old rows are anchored backwards from the next row that knows its balance, so recent history is
// exact and a gap among old rows lands at the start of their run (usually the welcome purse).
// Old rows after the last known one run forwards from it.
function fillBalances(rows) {
    const filled = [];
    const gaps = [];
    let previous = 0; // the balance the last row left; a purse starts from 0
    let run = []; // old rows waiting for a known row to anchor them

    const checkGap = (appliedTo, row) => {
        if (appliedTo !== previous) gaps.push({ at: new Date(row.timestamp), amount: appliedTo - previous });
    };

    for (const row of orderRows(rows, 0)) {
        if (row.balanceAfter == null) {
            run.push(row);
            continue;
        }
        let balance = row.balanceAfter - row.delta; // what this row was applied to
        for (let i = run.length - 1; i >= 0; i--) {
            filled.push({ _id: run[i]._id, balanceAfter: balance });
            balance -= run[i].delta;
        }
        checkGap(balance, run[0] ?? row);
        run = [];
        previous = row.balanceAfter;
    }
    for (const row of run) {
        previous += row.delta;
        filled.push({ _id: row._id, balanceAfter: previous });
    }
    return { filled, gaps, end: previous };
}

const timeOf = row => new Date(row.timestamp).getTime();
const knownBefore = row => (row.balanceAfter == null ? null : row.balanceAfter - row.delta);

// rows: one user's ledger rows sorted by timestamp then _id. start: the balance before the first.
// Puts each run of rows less than CLUSTER_MS apart back into the order they were applied in, by
// following balanceAfter - delta from one row to the next. Runs with an old row (no balanceAfter)
// in them keep their order. Returns a new array.
function orderRows(rows, start = 0) {
    const ordered = [];
    let balance = start;
    let i = 0;
    while (i < rows.length) {
        let j = i + 1;
        while (j < rows.length && timeOf(rows[j]) - timeOf(rows[j - 1]) < CLUSTER_MS) j++;
        const run = rows.slice(i, j);
        if (run.length > 1 && run.every(row => row.balanceAfter != null)) {
            while (run.length) {
                // of the rows applied to this balance, prefer one that another row was applied after,
                // so the chain goes on (+50 then -50 before +20, all from 100)
                const fits = run.filter(row => knownBefore(row) === balance);
                const continues = fits.length > 1
                    ? fits.find(row => run.some(other => other !== row && knownBefore(other) === row.balanceAfter))
                    : null;
                let next = run.indexOf(continues ?? fits[0]);
                // nothing fits (a row was lost before this run): start at the row no other row leads to
                if (next < 0) next = run.findIndex(row => !run.some(other => other.balanceAfter === knownBefore(row)));
                const [row] = run.splice(Math.max(0, next), 1);
                ordered.push(row);
                balance = row.balanceAfter;
            }
        } else {
            for (const row of run) {
                ordered.push(row);
                balance = row.balanceAfter ?? (balance ?? 0) + row.delta;
            }
        }
        i = j;
    }
    return ordered;
}

// rows: the last few ledger rows of one purse, sorted by timestamp then _id. The balance they
// leave behind: the one row whose balanceAfter no other row was applied to, or the latest row's
// when that's not clear (no rows: null).
function lastBalance(rows) {
    if (!rows.length) return null;
    const latest = rows[rows.length - 1];
    if (latest.balanceAfter == null) return null;
    const appliedTo = new Set(rows.map(knownBefore).filter(balance => balance !== null));
    const ends = rows.filter(row => row.balanceAfter != null && !appliedTo.has(row.balanceAfter));
    return ends.length === 1 ? ends[0].balanceAfter : latest.balanceAfter;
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
// inside the range, sorted by timestamp then _id. endBalance: the live wallet balance, when to is
// now; it becomes the last point. Otherwise the last row's balance is carried on to to.
// A purse can't hold less than nothing: a negative balance only comes from lost ledger rows
// (the backfill reports those), so points are drawn at 0 instead.
function buildSeries(startBalance, rows, from, to, endBalance = null) {
    const points = [];
    const at = (t, value) => points.push({ t: new Date(t), balance: Math.max(0, value) });
    let balance = startBalance;
    let last = new Date(from).getTime();
    if (startBalance != null) at(from, startBalance);
    for (const row of orderRows(rows, startBalance ?? 0)) {
        balance = row.balanceAfter ?? (balance ?? 0) + row.delta;
        // a row put back in order keeps time moving forwards
        last = Math.max(last, timeOf(row));
        at(last, balance);
    }
    if (points.length) at(to, endBalance ?? balance);
    return points;
}

// { start, now, change, high, low } over a series' points, or null without points.
// start: the balance before the period (a series' start); null when the purse opened inside the
// period, which counts from 0, so the change includes the welcome purse. Defaults to the first point.
function summarize(points, start = points[0]?.balance) {
    if (!points.length) return null;
    const balances = points.map(point => point.balance);
    const from = start ?? 0;
    const now = balances[balances.length - 1];
    return { start: from, now, change: now - from, high: Math.max(...balances), low: Math.min(...balances) };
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

const TAIL_ROWS = 50; // how far back balanceBefore looks for rows that may be out of order

// the balance a user held just before from, or null if they had no purse then
async function balanceBefore(guildId, userId, from) {
    const tail = (await SmoochLedger.find(
        { guildId, userId, timestamp: { $lt: from } },
        { delta: 1, balanceAfter: 1, timestamp: 1 },
    ).sort({ timestamp: -1, _id: -1 }).limit(TAIL_ROWS).lean()).reverse();
    if (!tail.length) return null;
    if (tail[tail.length - 1].balanceAfter != null) {
        // only the last run of rows close together can be out of order
        let first = tail.length - 1;
        while (first > 0 && timeOf(tail[first]) - timeOf(tail[first - 1]) < CLUSTER_MS) first--;
        return lastBalance(tail.slice(first));
    }
    // an old row from before balanceAfter: add up everything before from instead
    const [sum] = await SmoochLedger.aggregate([
        { $match: { guildId, userId, timestamp: { $lt: from } } },
        { $group: { _id: null, total: { $sum: '$delta' } } },
    ]);
    return sum?.total ?? 0;
}

// [{ userId, points, rows, start }] in the order given, for users with anything to draw.
// rows: their ledger rows inside the range, for sumByReason. start: the balance at from, or null
// if the purse opened inside the range (for summarize). When nothing was written after to
// (to is now), the last point is the live wallet balance, so the line ends where /wallet does.
async function getBalanceSeries(guildId, userIds, { from, to }) {
    const wallets = await Wallet.find({ guildId, userId: { $in: userIds } }, { userId: 1, balance: 1 }).lean();
    const walletBalance = new Map(wallets.map(wallet => [wallet.userId, wallet.balance]));
    const all = await Promise.all(userIds.map(async userId => {
        const [start, rows, later] = await Promise.all([
            balanceBefore(guildId, userId, from),
            SmoochLedger.find({ guildId, userId, timestamp: { $gte: from, $lte: to } })
                .sort({ timestamp: 1, _id: 1 })
                .lean(),
            SmoochLedger.exists({ guildId, userId, timestamp: { $gt: to } }),
        ]);
        const live = later ? null : walletBalance.get(userId) ?? null;
        // a purse with no ledger rows at all (its welcome row failed to write): flat at the wallet
        const startBalance = start == null && !rows.length ? live : start;
        return {
            userId,
            points: buildSeries(startBalance, rows, from, to, live),
            rows,
            start: startBalance == null ? null : Math.max(0, startBalance),
        };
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

// how many non-empty purses a server has
async function countWallets(guildId) {
    return Wallet.countDocuments({ guildId, balance: { $gt: 0 } });
}

// never creates a wallet (getWallet would hand out a welcome purse)
async function hasWallet(guildId, userId) {
    return Boolean(await Wallet.exists({ guildId, userId }));
}

module.exports = {
    PERIODS,
    fillBalances,
    orderRows,
    lastBalance,
    periodRange,
    buildSeries,
    summarize,
    sumByReason,
    balanceBefore,
    getBalanceSeries,
    earliestRow,
    topWallets,
    countWallets,
    hasWallet,
};
