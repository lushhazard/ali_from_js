const { Schema, model } = require('mongoose');

// append-only record of every change to a wallet, for audits and repairs by hand
const smoochLedgerSchema = new Schema({
    guildId: { type: String, required: true },
    userId: { type: String, required: true },
    delta: { type: Number, required: true }, // positive = credit, negative = debit
    reason: {
        type: String,
        required: true,
        enum: ['welcome', 'award', 'bet_place', 'bet_payout', 'bet_refund', 'admin'],
    },
    ref: { type: String, default: null }, // game log or bet id, when there is one
    balanceAfter: { type: Number, default: null }, // wallet balance right after this change; null on rows from before smooch graphs
    timestamp: { type: Date, default: Date.now },
});

smoochLedgerSchema.index({ guildId: 1, userId: 1, timestamp: -1 });

module.exports = model('SmoochLedger', smoochLedgerSchema);
