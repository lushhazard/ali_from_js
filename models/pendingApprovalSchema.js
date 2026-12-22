const { Schema, model } = require('mongoose');

// a /watch request waiting for the owner's approve/deny buttons
const pendingApprovalSchema = new Schema({
    requestId: { type: String, required: true, unique: true },
    userId: { type: String, required: true },
    url: { type: String, required: true },
    intervalHours: { type: Number, required: true },
    // MongoDB deletes ignored requests after 7 days (TTL index)
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 7 },
});

module.exports = model('PendingApproval', pendingApprovalSchema);
