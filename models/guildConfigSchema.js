const { Schema, model } = require('mongoose');

// one milestone: a balance the server celebrates the first time a member's purse reaches it
const milestoneEntrySchema = new Schema({
    amount: { type: Number, required: true, min: 1, max: 1000000 },
    label: { type: String, required: true, maxlength: 40 },
    message: { type: String, default: '', maxlength: 300 }, // '' means the generic template
    metric: { type: String, enum: ['balance'], default: 'balance' }, // reserved for 'earned' later
}, { _id: false });

// per-server settings; each feature owns one sub-document
const guildConfigSchema = new Schema({
    guildId: { type: String, required: true, unique: true },
    milestones: {
        enabled: { type: Boolean, default: true },
        channelId: { type: String, default: null },
        entries: { type: [milestoneEntrySchema], default: undefined }, // unset = Ali's default ladder
    },
});

module.exports = model('GuildConfig', guildConfigSchema);
