const { Schema, model } = require('mongoose');

// one milestone: a balance the server celebrates the first time a member's purse reaches it
const milestoneEntrySchema = new Schema({
    amount: { type: Number, required: true, min: 1, max: 1000000 },
    label: { type: String, required: true, maxlength: 40 },
    message: { type: String, default: '', maxlength: 300 }, // '' means the generic template
    metric: { type: String, enum: ['balance'], default: 'balance' }, // reserved for 'earned' later
}, { _id: false });

// records: one custom announcement per record type. null means Ali picks one of his own.
const recordMessagesSchema = new Schema({
    longest: { type: String, default: null },
    shortest: { type: String, default: null },
    mostPlayers: { type: String, default: null },
    winStreak: { type: String, default: null },
    longestOverall: { type: String, default: null },
    busiestDay: { type: String, default: null },
}, { _id: false });

const recordsConfigSchema = new Schema({
    announce: { type: Boolean, default: true }, // false: records are kept but never announced
    channelId: { type: String, default: null }, // null: reply under the finish summary
    timezone: { type: String, default: 'UTC' }, // IANA name, where "busiest day" starts and ends
    messages: { type: recordMessagesSchema, default: () => ({}) },
}, { _id: false });

// per-server settings; each feature owns one sub-document
const guildConfigSchema = new Schema({
    guildId: { type: String, required: true, unique: true },
    milestones: {
        enabled: { type: Boolean, default: true },
        channelId: { type: String, default: null },
        entries: { type: [milestoneEntrySchema], default: undefined }, // unset = Ali's default ladder
    },
    records: { type: recordsConfigSchema, default: () => ({}) },
});

module.exports = model('GuildConfig', guildConfigSchema);
