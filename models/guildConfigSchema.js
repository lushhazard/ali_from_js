const { Schema, model } = require('mongoose');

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
    records: { type: recordsConfigSchema, default: () => ({}) },
});

module.exports = model('GuildConfig', guildConfigSchema);
