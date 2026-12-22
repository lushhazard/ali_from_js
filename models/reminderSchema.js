const { Schema, model } = require('mongoose');

// one note in Ali's reminder book. The scheduler (lib/reminderScheduler.js) claims due ones
// atomically: pending -> sending -> sent / failed, or pending -> cancelled.
// "Group" is just more than one target or a role; personal and group reminders share this model.
const reminderSchema = new Schema({
    guildId: { type: String, default: null }, // null when set in a DM with Ali
    channelId: { type: String, required: true }, // where it was set, and where channel delivery goes
    messageId: { type: String, default: null }, // the public confirmation, to take its buttons off later
    creatorId: { type: String, required: true },
    targets: { type: [String], default: [] }, // user IDs to remind, creator first
    roleId: { type: String, default: null },
    message: { type: String, required: true, maxlength: 1000 },
    whenInput: { type: String, default: '' }, // what the creator typed
    delivery: { type: String, enum: ['channel', 'dm'], default: 'channel' },
    dueAt: { type: Date, required: true }, // moved forward on a transient retry
    status: { type: String, enum: ['pending', 'sending', 'sent', 'failed', 'cancelled'], default: 'pending' },
    claimedBy: { type: String, default: null }, // instance ID of the process delivering it
    claimedAt: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    // why a failed reminder failed, for /remind list: the DMs were shut, it couldn't be
    // reached otherwise (or kept failing), or the bot kept stopping mid-delivery
    failReason: { type: String, enum: ['dms_closed', 'unreachable', 'gave_up', null], default: null },
    sentAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null }, // when it became sent, failed or cancelled
    cancelledBy: { type: String, default: null },
    expireAt: { type: Date, default: null }, // finished reminders are deleted 30 days later
    createdAt: { type: Date, default: Date.now },
});

reminderSchema.index({ status: 1, dueAt: 1 });
reminderSchema.index({ creatorId: 1, status: 1, dueAt: 1 });
reminderSchema.index({ guildId: 1, targets: 1, status: 1 });
reminderSchema.index({ guildId: 1, status: 1 });
// TTL: pending reminders have expireAt null and are never deleted
reminderSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

module.exports = model('Reminder', reminderSchema);
