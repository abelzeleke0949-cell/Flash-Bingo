const mongoose = require('mongoose');

// One "gift bonus" sent from the admin dashboard (Players & Wallets): every
// real depositor got `amount` birr of bonus money at `createdAt`, with
// `message` sent to them on Telegram. See services/giftBonusService.js.
const giftBatchSchema = new mongoose.Schema({
    amount: { type: Number, required: true },
    message: { type: String, default: '' },
    recipients: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now }
});

// One player's gift from a batch. 'pending' until the hour is up, then
// 'kept' (they played a round in that hour) or 'expired' (taken back;
// `reclaimed` is how much of it was still there to take).
const giftBonusSchema = new mongoose.Schema({
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'GiftBatch', required: true },
    telegramId: { type: String, required: true },
    amount: { type: Number, required: true },
    grantedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    status: { type: String, enum: ['pending', 'kept', 'expired'], default: 'pending' },
    reclaimed: { type: Number, default: 0 },
    decidedAt: { type: Date }
});

giftBonusSchema.index({ status: 1, expiresAt: 1 });
giftBonusSchema.index({ batchId: 1, status: 1 });

module.exports = {
    GiftBatch: mongoose.model('GiftBatch', giftBatchSchema),
    GiftBonus: mongoose.model('GiftBonus', giftBonusSchema)
};
