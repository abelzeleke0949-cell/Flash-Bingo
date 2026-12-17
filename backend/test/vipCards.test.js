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

test('0980126415 is a VIP, in any phone format', () => {
    for (const phone of ['0980126415', '980126415', '251980126415', '+251980126415', '+251 98 012 6415']) {
        assert.equal(cardLimitFor({ telegramId: 'other', phoneNumber: phone }), VIP_CARD_LIMIT, phone);
    }
});

test('a VIP may hold 12 cards in every room, the 30 birr room included; others keep 6 / 6 / 4', async () => {
    const { GameEngine, maxCardsPerPlayer } = require('../game/engine');
    for (const stake of [5, 10, 30]) {
        for (const [who, user, expected] of [
            ['VIP by phone', { telegramId: 'vip', phoneNumber: '+251980126415' }, 12],
            ['VIP by Telegram ID', { telegramId: '1005788559' }, 12],
            ['normal player', { telegramId: 'p1', phoneNumber: '0911223344' }, maxCardsPerPlayer(stake)],
        ]) {
            // The same steps as the 'reserve-card' socket event in index.js
            const engine = Object.create(GameEngine.prototype);
            Object.assign(engine, {
                stake, state: 'COUNTDOWN', softLocks: new Map(), lockedCards: new Set(), revealedLocks: new Set(),
                io: { to: () => ({ emit: () => {} }) }, getGameState: async () => ({})
            });
            const limit = cardLimitFor(user) ?? null;
            let reserved = 0;
            for (let card = 1; card <= 15; card++) {
                if (await engine.reserveCard(card, String(user.telegramId), limit)) reserved++;
            }
            assert.equal(reserved, expected, `${stake} birr, ${who}`);
        }
    }
    assert.equal(maxCardsPerPlayer(30), 4);
});
