const { Schema, model } = require('mongoose');

// admin-set award range in Smooches; null means Ali works it out from the game's history
const smoochRangeSchema = new Schema({
    min: { type: Number, required: true, min: 0 },
    max: { type: Number, required: true, min: 0 },
}, { _id: false });

// Game Details Schema
const gameDetailsSchema = new Schema({
    guildId: { type: String, required: true },
    gameName: { type: String, required: true },
    currentlyActive: { type: Boolean, default: false },
    gameTime: { type: Number, required: false },
    startedBy: { type: String, default: null }, // who ran /startgame; overwritten by the next start
    description: { type: String, default: '' },
    savedInfo: [{ type: String }],
    trackedAt: { type: Date, default: Date.now },
    gamesPlayed: { type: Number, default: 0 },
    smoochRange: { type: smoochRangeSchema, default: null },
    roundId: { type: String, default: null }, // the running betting round, if any
    betsCloseAt: { type: Date, default: null }, // bets are refused after this
});

gameDetailsSchema.index({ guildId: 1 });
gameDetailsSchema.index({ guildId: 1, gameName: 1 }, { unique: true });

const GameDetails = model('GameDetails', gameDetailsSchema);
module.exports = GameDetails;
