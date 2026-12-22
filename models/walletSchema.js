const { Schema, model } = require('mongoose');

// one purse of Smooches per user per server
const walletSchema = new Schema({
    guildId: { type: String, required: true },
    userId: { type: String, required: true },
    balance: { type: Number, default: 0, min: 0 },
    totalAwarded: { type: Number, default: 0 }, // earned from finished games
    totalBetWon: { type: Number, default: 0 }, // net winnings on winning bets (payout minus stake)
    totalBetLost: { type: Number, default: 0 }, // stakes lost on losing bets
    milestonePings: { type: Boolean, default: true }, // false: milestone announcements mention without pinging; missing on old wallets means true
    createdAt: { type: Date, default: Date.now },
});

walletSchema.index({ guildId: 1, userId: 1 }, { unique: true });
walletSchema.index({ guildId: 1, balance: -1 }); // richest purses first, for charts and leaderboards

module.exports = model('Wallet', walletSchema);
