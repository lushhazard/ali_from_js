// /profile: gathers everything Ali knows about one member in one server.
// No Discord here, and requiring this file doesn't connect to MongoDB.
const Wallet = require('../models/walletSchema');
const Bet = require('../models/betSchema');
const GameDetails = require('../models/gameDetailsSchema');
const User = require('../models/userSchema');
const getGameModel = require('../models/scoreboardSchema');
const { getWallet } = require('./smooches');
const { getPlayerSummary } = require('./gameStats');
const { getRecordsHeldBy, MIN_HISTORY } = require('./records');
const { getMilestoneProgress } = require('./milestones');
const { getBalanceSeries } = require('./smoochHistory');

const TOP_GAMES = 5; // lines in the "Top games" field
const HISTORY_DAYS = 30; // window of the purse graph
const DAY_MS = 24 * 60 * 60 * 1000;

// all of a bettor's bets in a round settle together, but if a round ever holds more than one
// status (a crash halfway through settling), the first one here wins
const BET_STATUSES = ['won', 'lost', 'refunded', 'open'];

// ---- pure helpers (no database) ----

function roundStatus(statuses) {
    return BET_STATUSES.find(status => statuses?.includes(status)) ?? null;
}

// rounds: output of the betting aggregation, one row per round: [{ _id: roundId, statuses, staked, payout }]
function summarizeBets(rounds) {
    const summary = { rounds: 0, won: 0, lost: 0, refunded: 0, open: 0, staked: 0, bestPayout: 0 };
    for (const round of rounds ?? []) {
        const status = roundStatus(round.statuses);
        if (!status) continue;
        summary[status] += 1;
        summary.rounds += 1;
        summary.staked += round.staked ?? 0;
        if (status === 'won') summary.bestPayout = Math.max(summary.bestPayout, round.payout ?? 0);
    }
    return summary;
}

// rows: [{ gameName, played, won }] for one member, one per game
function summarizeGames(rows) {
    const perGame = (rows ?? [])
        .filter(row => row && row.played > 0)
        .map(({ gameName, played, won }) => ({ gameName, played, won: won ?? 0 }))
        .sort((a, b) => b.played - a.played || b.won - a.won || a.gameName.localeCompare(b.gameName));
    return {
        played: perGame.reduce((sum, game) => sum + game.played, 0),
        won: perGame.reduce((sum, game) => sum + game.won, 0),
        distinct: perGame.length,
        perGame,
    };
}

// a record worth a line: its scope is past the warm-up /records shows (so one game of chess doesn't
// hand out its longest, quickest and biggest-table records), and a winning streak is at least 2
function isNotableRecord(record) {
    if (!record || (record.sampleSize ?? 0) < MIN_HISTORY) return false;
    return record.type !== 'winStreak' || record.value >= 2;
}

// nothing on file at all. A section that failed to load might have had data, so that's never "empty".
function isEmptyProfile(profile) {
    if (profile.failed?.length) return false;
    return !profile.wallet
        && profile.games.played === 0
        && !profile.global
        && profile.bets.rounds === 0;
}

// ---- sections ----

async function getWalletSection(guildId, userId, createWallet) {
    const wallet = createWallet
        ? await getWallet(guildId, userId)
        : await Wallet.findOne({ guildId, userId }).lean();
    if (!wallet) return null;
    const { balance, totalAwarded, totalBetWon, totalBetLost, createdAt } = wallet;
    return { balance, totalAwarded, totalBetWon, totalBetLost, createdAt };
}

// ties share a rank: two purses of 50 behind one of 100 are both #2
async function getRank(guildId, balance) {
    const [richer, total] = await Promise.all([
        Wallet.countDocuments({ guildId, balance: { $gt: balance } }),
        Wallet.countDocuments({ guildId }),
    ]);
    return { position: richer + 1, total };
}

// placing twice on one pick makes two Bet documents, so group by round:
// a round is what a person thinks of as one bet
async function getBetSection(guildId, userId) {
    const rounds = await Bet.aggregate([
        { $match: { guildId, bettorId: userId } },
        { $group: { _id: '$roundId', statuses: { $addToSet: '$status' }, staked: { $sum: '$amount' }, payout: { $sum: '$payout' } } },
    ]);
    return summarizeBets(rounds);
}

// played/won come from the scoreboards, so they match /scoreboard and include migrated history
async function getGameSection(guildId, userId) {
    const games = await GameDetails.find({ guildId }, { gameName: 1 }).lean();
    const rows = await Promise.all(games.map(async ({ gameName }) => {
        const row = await getGameModel(guildId, gameName)
            .findOne({ playerId: userId }, { gamesPlayed: 1, gamesWon: 1 })
            .lean();
        return row ? { gameName, played: row.gamesPlayed ?? 0, won: row.gamesWon ?? 0 } : null;
    }));
    return summarizeGames(rows);
}

async function getGlobalSection(userId) {
    return User.findOne(
        { userId },
        { _id: 0, gamesPlayed: 1, gamesWon: 1, currentWinStreak: 1, longestGameName: 1, longestGameDuration: 1 },
    ).lean();
}

// ---- sibling adapters ----
// Each maps a sibling's result to the shape lib/profileEmbed.js reads. null leaves that part out.

// game-records: from GameLog, so it only goes back to when logging started.
// → { totalSeconds, lastPlayedAt, lastGameName }, or null with no logged games here
async function loadExtras(guildId, userId) {
    const summary = await getPlayerSummary(guildId, userId);
    if (!summary?.gamesPlayed) return null;
    const { totalSeconds, lastPlayedAt, lastGameName } = summary;
    return { totalSeconds, lastPlayedAt, lastGameName };
}

// game-records: the notable records this member holds in this server, most newsworthy first.
// → [{ emoji, label, value, gameName }], value already formatted
async function loadRecords(guildId, userId) {
    const records = await getRecordsHeldBy(guildId, userId);
    return records.filter(isNotableRecord).map(({ emoji, label, formatted, gameName }) => ({ emoji, label, value: formatted, gameName }));
}

// milestones: null when the server has celebrations switched off.
// → { reached: [{ amount, label, reachedAt }], next: { amount, label, remaining, progress } | null }
// progress (0 to 1) is how much of next the purse holds; next is always above the balance.
// sync: false on someone else's page, so peeking never records a milestone (see getMilestoneProgress)
async function loadMilestones(guildId, userId, { sync = true } = {}) {
    const milestones = await getMilestoneProgress(guildId, userId, { sync });
    if (!milestones) return null;
    const { next } = milestones;
    return {
        reached: milestones.reached ?? [],
        next: next ? { ...next, progress: next.amount > 0 ? 1 - next.remaining / next.amount : 1 } : null,
    };
}

// smooch-graphs: the member's purse over the last HISTORY_DAYS days.
// → { from, to, points: [{ t, balance }] }, or null when there's nothing worth drawing:
// no purse, or a line that never moves (the purse field already says that much)
async function loadHistory(guildId, userId, now = new Date()) {
    const to = new Date(now);
    const from = new Date(to.getTime() - HISTORY_DAYS * DAY_MS);
    const [series] = await getBalanceSeries(guildId, [userId], { from, to });
    const points = series?.points ?? [];
    if (points.length < 2 || points.every(point => point.balance === points[0].balance)) return null;
    return { from, to, points };
}

// smooch-graphs: a compact chart for the embed. Returns a PNG Buffer or null, never throws.
// smoochChart only loads canvas when it draws, and that happens in here.
function renderProfileChart(history, name) {
    if (!history?.points?.length) return null;
    try {
        const { renderBalanceChart } = require('./smoochChart');
        return renderBalanceChart({
            series: [{ label: String(name ?? ''), points: history.points }],
            from: history.from,
            to: history.to,
            compact: true,
        });
    } catch (error) {
        console.error(`profile: could not draw the purse graph for ${name}:`, error);
        return null;
    }
}

// ---- the whole page ----

const EMPTY_BETS = { rounds: 0, won: 0, lost: 0, refunded: 0, open: 0, staked: 0, bestPayout: 0 };
const EMPTY_GAMES = { played: 0, won: 0, distinct: 0, perGame: [] };
const CORE_SECTIONS = ['wallet', 'bets', 'games', 'global'];

// createWallet: true for your own page, which hands out the welcome purse like /wallet does, and is
// the only page that quietly records milestones the purse already holds.
// A section that fails is logged and left out; only when every core section fails does this throw.
async function getProfile(guildId, userId, { createWallet = false } = {}) {
    // the wallet goes first, so a purse opened just now is in place before the sections that read it.
    // Opening one awaits the milestone listener, which records an owed celebration for anything the
    // welcome purse reached; index.js announces it after the reply. Run alongside, getMilestoneProgress
    // could quietly mark that milestone reached first, and the celebration would never go out.
    // The Promise.resolve().then keeps a synchronous throw inside allSettled.
    const walletRead = Promise.resolve().then(() => getWalletSection(guildId, userId, createWallet));
    const afterWallet = load => () => walletRead.catch(() => {}).then(load);
    const sections = {
        wallet: () => walletRead,
        bets: () => getBetSection(guildId, userId),
        games: () => getGameSection(guildId, userId),
        global: () => getGlobalSection(userId),
        extras: () => loadExtras(guildId, userId),
        records: () => loadRecords(guildId, userId),
        milestones: afterWallet(() => loadMilestones(guildId, userId, { sync: createWallet })),
        history: afterWallet(() => loadHistory(guildId, userId)),
    };
    const names = Object.keys(sections);
    const results = await Promise.allSettled(names.map(name => Promise.resolve().then(sections[name])));

    const failed = [];
    const values = {};
    results.forEach((result, index) => {
        const name = names[index];
        if (result.status === 'fulfilled') {
            values[name] = result.value ?? null;
            return;
        }
        console.error(`profile: ${name} failed for ${userId} in ${guildId}:`, result.reason);
        failed.push(name);
        values[name] = null;
    });

    if (CORE_SECTIONS.every(name => failed.includes(name))) {
        throw new Error(`profile: every section failed for ${userId} in ${guildId}`);
    }

    let rank = null;
    if (values.wallet) {
        try {
            rank = await getRank(guildId, values.wallet.balance);
        } catch (error) {
            console.error(`profile: rank failed for ${userId} in ${guildId}:`, error);
            failed.push('rank');
        }
    }

    const profile = {
        wallet: values.wallet,
        rank,
        bets: values.bets ?? { ...EMPTY_BETS, failed: true },
        games: values.games ?? { ...EMPTY_GAMES, perGame: [], failed: true },
        global: values.global,
        extras: values.extras,
        records: values.records,
        milestones: values.milestones,
        history: values.history,
        failed,
    };
    profile.isEmpty = isEmptyProfile(profile);
    return profile;
}

module.exports = {
    TOP_GAMES,
    HISTORY_DAYS,
    roundStatus,
    summarizeBets,
    summarizeGames,
    isEmptyProfile,
    isNotableRecord,
    getWalletSection,
    getRank,
    getBetSection,
    getGameSection,
    getGlobalSection,
    loadExtras,
    loadRecords,
    loadMilestones,
    loadHistory,
    renderProfileChart,
    getProfile,
};
