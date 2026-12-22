// A player's game statistics in one server, from GameLog (voided games left out). Read-only.
// /stats reads the global User document instead, so profiles should label these "in this server".
const GameLog = require('../models/gameLogSchema');
const { streakTracker } = require('./records');

const LOG_FIELDS = { gameName: 1, gameDuration: 1, winners: 1, losers: 1, timestamp: 1 };

const isIn = (entries, userId) => (entries ?? []).some(entry => entry.playerId === userId);

// logs: the player's own logs, oldest first. Pure, so it can be tested without a database.
function summarize(logs, userId) {
    const id = String(userId);
    const streaks = streakTracker(); // across every game, the same walk the record book uses
    const games = new Map(); // gameName -> { played, won, last }
    let gamesPlayed = 0;
    let gamesWon = 0;
    let totalSeconds = 0;
    let bestStreak = 0;
    let longestGame = null;
    let lastPlayedAt = null;
    let lastGameName = null;

    logs.forEach((log, index) => {
        const won = isIn(log.winners, id);
        if (!won && !isIn(log.losers, id)) return;

        gamesPlayed++;
        if (won) gamesWon++;
        totalSeconds += log.gameDuration ?? 0;
        lastPlayedAt = log.timestamp ?? lastPlayedAt;
        lastGameName = log.gameName;

        const mine = streaks.add(log).find(entry => entry.playerId === id);
        if (mine) bestStreak = Math.max(bestStreak, mine.streak);

        // the player's own fact, not a record, so no 24 h cap
        if (!longestGame || log.gameDuration > longestGame.seconds) {
            longestGame = { gameName: log.gameName, seconds: log.gameDuration, at: log.timestamp };
        }

        const game = games.get(log.gameName) ?? { played: 0, won: 0, last: -1 };
        games.set(log.gameName, { played: game.played + 1, won: game.won + (won ? 1 : 0), last: index });
    });

    // most played first; a tie goes to the game played most recently
    const perGame = [...games]
        .map(([gameName, game]) => ({ gameName, ...game }))
        .sort((a, b) => b.played - a.played || b.last - a.last);
    const favourite = perGame[0] ?? null;
    const best = perGame
        .filter(game => game.won > 0)
        .sort((a, b) => b.won - a.won || b.last - a.last)[0] ?? null;

    return {
        gamesPlayed,
        gamesWon,
        winRate: gamesPlayed ? gamesWon / gamesPlayed : null,
        totalSeconds,
        currentStreak: streaks.get(id),
        bestStreak,
        longestGame,
        favouriteGame: favourite && { gameName: favourite.gameName, played: favourite.played },
        bestGame: best && { gameName: best.gameName, won: best.won, played: best.played },
        lastPlayedAt,
        lastGameName,
        perGame: perGame.map(({ gameName, played, won }) => ({ gameName, played, won })),
    };
}

// { gamesPlayed, gamesWon, winRate, totalSeconds, currentStreak, bestStreak, longestGame,
//   favouriteGame, bestGame, lastPlayedAt, lastGameName, perGame }, see summarize
async function getPlayerSummary(guildId, userId) {
    const id = String(userId);
    const logs = await GameLog.find({
        guildId,
        voidedAt: null,
        $or: [{ 'winners.playerId': id }, { 'losers.playerId': id }],
    }, LOG_FIELDS).sort({ timestamp: 1, _id: 1 }).lean();
    return summarize(logs, id);
}

module.exports = { summarize, getPlayerSummary };
