// Everything a GameLog document gets, from what /finishgame knows on Done.
// Pure: no database, no Discord, so it can be tested on its own.

// winners, losers: user ids, Ali already removed. playerNames: Map id -> name. botIds: Set of other bots.
// durationSource: 'timer' or 'manual'. startedAt, startedBy: from GameDetails when its timer was running, else null.
// Returns a plain object for new GameLog(...).
function buildGameLog({
    guildId, gameName, winners, losers,
    playerNames = new Map(), botIds = new Set(),
    gameTimeSeconds, durationSource,
    startedAt = null, startedBy = null,
    finishedBy = null, channelId = null, roundId = null, now = new Date(),
}) {
    const toDetails = userId => ({
        playerId: String(userId),
        playerName: playerNames.get(userId) ?? 'Unknown',
        isBot: botIds.has(userId),
    });
    return {
        guildId,
        gameName,
        winners: winners.map(toDetails),
        losers: losers.map(toDetails),
        gameDuration: gameTimeSeconds,
        roundId: roundId ?? null,
        timestamp: now,
        startedAt: startedAt ?? null,
        startedBy: startedBy ?? null,
        finishedBy: finishedBy ?? null,
        channelId: channelId ?? null,
        durationSource: durationSource ?? null,
    };
}

module.exports = { buildGameLog };
