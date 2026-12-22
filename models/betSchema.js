const { Schema, model } = require('mongoose');

// one stake placed on a round. Placing again on the same player adds another document.
// Only status, payout and settledAt ever change, and only once: open -> won/lost/refunded.
const betSchema = new Schema({
    guildId: { type: String, required: true },
    gameName: { type: String, required: true },
    roundId: { type: String, required: true },
    bettorId: { type: String, required: true },
    pickId: { type: String, required: true }, // the player backed to win
    amount: { type: Number, required: true, min: 1 },
    status: { type: String, enum: ['open', 'won', 'lost', 'refunded'], default: 'open' },
    payout: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now },
    settledAt: { type: Date, default: null },
});

betSchema.index({ roundId: 1, status: 1 });
betSchema.index({ roundId: 1, bettorId: 1 });
betSchema.index({ guildId: 1, bettorId: 1 }); // a member's betting record (/profile)

module.exports = model('Bet', betSchema);
