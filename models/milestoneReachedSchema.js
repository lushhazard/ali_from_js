const { Schema, model } = require('mongoose');

// the first time a member's purse reached one milestone in one server. Kept forever.
const milestoneReachedSchema = new Schema({
    guildId: { type: String, required: true },
    userId: { type: String, required: true },
    amount: { type: Number, required: true }, // amounts identify milestones
    label: { type: String, default: null }, // the label back then, in case it's renamed or removed
    reachedAt: { type: Date, default: Date.now }, // for quiet records: when Ali noticed
    balanceThen: { type: Number, default: null }, // the balance right after the change that reached it
    reason: { type: String, default: null }, // the ledger reason, or 'sync' / 'backfill' for quiet records
    batch: { type: String, default: null }, // shared by the crossings of one change; null when quiet
    silent: { type: Boolean, default: false }, // true: recorded without a celebration, none owed
    announcedAt: { type: Date, default: null }, // silent false + announcedAt null = a celebration is owed
});

milestoneReachedSchema.index({ guildId: 1, userId: 1, amount: 1 }, { unique: true }); // the first-claim guard
milestoneReachedSchema.index({ guildId: 1, amount: 1 }); // "reached by N members"
milestoneReachedSchema.index({ guildId: 1, announcedAt: 1, reachedAt: 1 }); // the flush

module.exports = model('MilestoneReached', milestoneReachedSchema);
