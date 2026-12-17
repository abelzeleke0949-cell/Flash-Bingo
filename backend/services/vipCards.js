/**
 * VIP card limit
 *
 * These players may hold up to VIP_CARD_LIMIT cards per round in every room,
 * instead of the room's normal limit (6 in 5/10 birr, 4 in 30 birr).
 * A player counts as VIP when their Telegram ID is in VIP_TELEGRAM_IDS, or
 * their saved phone number matches one in VIP_PHONE_NUMBERS (compared by the
 * last 9 digits, so 0949…, 251949… and +251949… all match).
 *
 * To add or remove a player, edit the two lists below and restart the server.
 * Used by index.js: /api/user (tells the app the limit), the 'reserve-card'
 * socket event and /api/buy-cards (the server enforces it).
 */

const VIP_CARD_LIMIT = 12;

const VIP_TELEGRAM_IDS = new Set([
    '1005788559', // Kidan251       - 0949981512
    '8998275331', // jhone11        - 0703431313
    '5180478962', // በፍቅርሽ          - 0902742862
    '653440963',  // semrlaa        - 0973047204
]);

const VIP_PHONE_NUMBERS = new Set([
    '0703431313',
    '0902742862',
    '0973047204',
    '0949981512',
    '0980126415',
]);

function normalizePhone(p) {
    const digits = String(p || '').replace(/\D/g, '');
    return digits.length >= 9 ? digits.slice(-9) : '';
}
const VIP_PHONE_KEYS = new Set([...VIP_PHONE_NUMBERS].map(normalizePhone));

// The player's card limit per round: VIP_CARD_LIMIT for a VIP, otherwise null
// (null = use the room's normal limit). `user` needs telegramId and
// phoneNumber — a lookup that leaves telegramId out can only match by phone.
function cardLimitFor(user) {
    if (!user) return null;
    if (user.telegramId !== undefined && VIP_TELEGRAM_IDS.has(String(user.telegramId))) return VIP_CARD_LIMIT;
    const key = normalizePhone(user.phoneNumber);
    if (key && VIP_PHONE_KEYS.has(key)) return VIP_CARD_LIMIT;
    return null;
}

module.exports = { VIP_CARD_LIMIT, VIP_TELEGRAM_IDS, VIP_PHONE_NUMBERS, normalizePhone, cardLimitFor };
