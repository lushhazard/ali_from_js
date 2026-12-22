const { Schema, model } = require('mongoose');

// isBot: another bot picked in the menus. It stays on the scoreboard, but records and awards skip it.
// Old logs have no isBot, voidedAt etc.: read them with `?? null` / `=== true` (lean skips defaults).
const gameLogSchema = new Schema({
    guildId: { type: String, required: true }, // Links to a specific server
    gameName: { type: String, required: true }, // Game name
    losers: [
        {
            playerId: { type: String, required: true }, // Player's Discord ID
            playerName: { type: String, required: true }, // Player's Discord username
            isBot: { type: Boolean, default: false },
        }
    ],
    winners: [
        {
            playerId: { type: String, required: true }, // Winner's Discord ID
            playerName: { type: String, required: true }, // Winner's Discord username
            isBot: { type: Boolean, default: false },
        }
    ],
    gameDuration: { type: Number, required: true }, // Duration of the game in seconds
    roundId: { type: String, default: null }, // betting round this game settled, if any
    awards: [
        {
            _id: false,
            playerId: { type: String, required: true },
            amount: { type: Number, required: true }, // Smooches paid for this game
        }
    ],
    timestamp: { type: Date, default: Date.now }, // when the game ended (Done was pressed)
    startedAt: { type: Date, default: null }, // the timer's start, if one was running; never made up
    startedBy: { type: String, default: null }, // who ran /startgame
    finishedBy: { type: String, default: null }, // who ran /finishgame and pressed Done
    channelId: { type: String, default: null }, // where /finishgame was run
    durationSource: { type: String, enum: ['timer', 'manual', null], default: null }, // null on old logs
    // struck from the record book by an admin: left out of records, profile stats and the auto range
    voidedAt: { type: Date, default: null },
    voidedBy: { type: String, default: null },
    voidReason: { type: String, default: null, maxlength: 200 },
});

// records, the auto range, the award cooldown and the void autocomplete
gameLogSchema.index({ guildId: 1, gameName: 1, timestamp: -1 });
// a player's games, for profiles
gameLogSchema.index({ guildId: 1, 'winners.playerId': 1 });
gameLogSchema.index({ guildId: 1, 'losers.playerId': 1 });

module.exports = model('GameLog', gameLogSchema);
