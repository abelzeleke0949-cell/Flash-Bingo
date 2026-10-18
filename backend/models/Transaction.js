const mongoose = require('mongoose');

const transactionSchema = new mongoose.Schema({
    txnId: { type: String, required: true, unique: true },
    amount: { type: Number, required: true },
    senderInfo: { type: String }, // Optional extracted info (e.g., name or masked number)
    status: { type: String, enum: ['unclaimed', 'claimed'], default: 'unclaimed' },
    claimedBy: { type: String }, // Telegram ID of the user who claimed it
    claimedAt: { type: Date },
    receivedAt: { type: Date, default: Date.now },
    // Promotion bonus paid on top of this deposit (0 = none). Set once, before
    // the bonus is credited, so a deposit can never get its bonus twice —
    // see promotionService.applyDepositBonus.
    bonusAmount: { type: Number, default: 0 },
    rawSms: { type: String } // Save the raw SMS for auditing
});

module.exports = mongoose.model('Transaction', transactionSchema);
