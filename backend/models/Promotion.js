const mongoose = require('mongoose');

// Banner looks the admin can pick; must match PROMO_STYLES in
// frontend/src/components/PromoBanner.jsx
const BANNER_STYLES = ['gold', 'fire', 'neon', 'festive'];

// The deposit-bonus promotion, edited from the admin dashboard's Promotions
// tab. There's only ever one document (key 'current'). It's active while
// `enabled` is on and the current time is inside the optional
// startsAt..endsAt window — see services/promotionService.js.
const promotionSchema = new mongoose.Schema({
    key: { type: String, default: 'current', unique: true },
    enabled: { type: Boolean, default: false },
    // Shown in the mini app header while the promotion is active
    bannerText: { type: String, default: '' },
    // Look of that banner — one of PromoBanner.jsx's PROMO_STYLES
    bannerStyle: { type: String, enum: BANNER_STYLES, default: 'gold' },
    // Added on top of every deposit while active, as real (withdrawable) money
    depositBonusPercent: { type: Number, default: 0 },
    // Most bonus one deposit can get; 0 = no maximum
    maxBonusPerDeposit: { type: Number, default: 0 },
    // Optional window; null = no limit on that side
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    // Goes up by one each time the admin switches the promotion on after it
    // wasn't running (switched off, or its end date had passed). Each player
    // gets the deposit bonus once per campaign — see User.promoBonusCampaign.
    campaign: { type: Number, default: 0 }
}, { timestamps: true });

module.exports = mongoose.model('Promotion', promotionSchema);
module.exports.BANNER_STYLES = BANNER_STYLES;
