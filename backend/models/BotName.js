const mongoose = require('mongoose');

// Admin-managed display-name roster new bot players are drawn from.
const botNameSchema = new mongoose.Schema({
    name: { type: String, required: true, unique: true },
    active: { type: Boolean, default: true },
    // Room (stake) whose robots last gave this name up in a name rotation,
    // so the next room in line picks it up (see rotateBotNames)
    lastStake: { type: Number, default: null }
});

module.exports = mongoose.model('BotName', botNameSchema);
