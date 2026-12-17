// VIP players may hold up to 12 cards per round in every room.
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cardLimitFor, VIP_CARD_LIMIT } = require('../services/vipCards');

test('a VIP is recognised by Telegram ID, even with no phone saved', () => {
    assert.equal(cardLimitFor({ telegramId: '1005788559' }), VIP_CARD_LIMIT);
    assert.equal(cardLimitFor({ telegramId: 653440963 }), VIP_CARD_LIMIT); // number form too
});

test('a VIP is recognised by phone in any format', () => {
    for (const phone of ['0949981512', '251949981512', '+251949981512', '+251 94 998 1512']) {
        assert.equal(cardLimitFor({ telegramId: 'other', phoneNumber: phone }), VIP_CARD_LIMIT, phone);
    }
});

test('the lookup used before the fix (phone only, no telegramId) missed VIPs without a matching phone', () => {
    // What /api/buy-cards and reserve-card used to pass: .select('phoneNumber')
    assert.equal(cardLimitFor({ phoneNumber: '0911000000' }), null);
    // With telegramId loaded, the same player is recognised
    assert.equal(cardLimitFor({ telegramId: '8998275331', phoneNumber: '0911000000' }), VIP_CARD_LIMIT);
});

test('everyone else keeps the room limit', () => {
    assert.equal(cardLimitFor({ telegramId: '123', phoneNumber: '0911223344' }), null);
    assert.equal(cardLimitFor({ telegramId: '123' }), null);
    assert.equal(cardLimitFor({ telegramId: '123', phoneNumber: '1512' }), null); // too short to match
    assert.equal(cardLimitFor(null), null);
});
