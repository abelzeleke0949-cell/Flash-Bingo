const mongoose = require('mongoose');

// Admin-managed display-name roster new bot players are drawn from.
const botNameSchema = new mongoose.Schema({
    name: { type: String, required: true, unique: true },
    active: { type: Boolean, default: true }
});

module.exports = mongoose.model('BotName', botNameSchema);
