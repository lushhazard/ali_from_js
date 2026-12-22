const { Schema, model } = require('mongoose');

// per-server settings; each feature owns one sub-document
const guildConfigSchema = new Schema({
    guildId: { type: String, required: true, unique: true },
});

module.exports = model('GuildConfig', guildConfigSchema);
