const { Schema, model } = require('mongoose');

// per-user settings that follow a person across servers
const userPrefsSchema = new Schema({
    userId: { type: String, required: true, unique: true },
    timezone: { type: String, default: null }, // IANA name or '+HH:MM'; null means UTC
});

module.exports = model('UserPrefs', userPrefsSchema);
