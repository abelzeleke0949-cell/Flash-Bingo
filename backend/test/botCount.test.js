// Robots per round: always the room's saved robot count, the same every
// round. (The old Min–Max range is ignored even if still stored.)
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { BotManager, resolveRoundBotCount, MIN_BOTS_PER_ROUND } = require('../services/botManager');

test('every round uses exactly the saved robot count', () => {
    for (let i = 0; i < 200; i++) assert.equal(resolveRoundBotCount({ botCount: 20 }), 20);
});

test('an old Min–Max range still stored in the database is ignored', () => {
    for (let i = 0; i < 200; i++) {
        assert.equal(resolveRoundBotCount({ botCount: 22, botCountMin: 12, botCountMax: 20 }), 22);
    }
});

test('bad stored values give 0, never NaN or a decimal', () => {
    assert.equal(resolveRoundBotCount({ botCount: '15' }), 15);
    assert.equal(resolveRoundBotCount({ botCount: 12.7 }), 12);
    assert.equal(resolveRoundBotCount({ botCount: 'abc' }), 0);
    assert.equal(resolveRoundBotCount({ botCount: -3 }), 0);
    assert.equal(resolveRoundBotCount({}), 0);
});

const manager = () => {
    const mgr = Object.create(BotManager.prototype);
    mgr.roundCountByStake = new Map();
    return mgr;
};

test('a restarted countdown keeps the same count; a changed setting applies', () => {
    const mgr = manager();
    assert.equal(mgr.roundTargetCount(30, 'g1', { botCount: 12 }, 0), 12);
    assert.equal(mgr.roundTargetCount(30, 'g1', { botCount: 12 }, 5), 12);
    assert.equal(mgr.roundTargetCount(30, 'g1', { botCount: 17 }, 5), 17);
    assert.equal(mgr.roundTargetCount(30, 'g2', { botCount: 9 }, 0), 9);
});

test('the count is never below the robots already bought in', () => {
    const mgr = manager();
    assert.equal(mgr.roundTargetCount(30, 'g1', { botCount: 12 }, 0), 12);
    assert.equal(mgr.roundTargetCount(30, 'g1', { botCount: 4 }, 12), 12); // lowered mid-countdown
});

test('the round floor still applies', () => {
    assert.equal(manager().roundTargetCount(30, 'g1', { botCount: 1 }, 0), MIN_BOTS_PER_ROUND);
});
