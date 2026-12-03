const mongoose = require('mongoose');

// A deposit sender the admin has matched to a player by claiming one of their
// deposits by hand. Later deposits from the same sender (same provider, same
// last 4 digits, same name in the SMS) are credited to that player
// automatically. See services/depositLinks.js.
const depositLinkSchema = new mongoose.Schema({
    key: { type: String, required: true, unique: true }, // provider:last4:name
    provider: { type: String, enum: ['telebirr', 'cbe'], required: true },
    last4: { type: String, required: true },
    senderName: { type: String, required: true },
    telegramId: { type: String, required: true },
    createdAt: { type: Date, default: Date.now },
    lastUsedAt: { type: Date },
    uses: { type: Number, default: 0 }
});

module.exports = mongoose.model('DepositLink', depositLinkSchema);
