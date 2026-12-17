// Robots per round: the fixed robot count, or — when both range Min and Max
// are set — a random whole number from Min to Max, drawn again every round.
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { BotManager, resolveRoundBotCount, botCountRange, botPoolSize, MIN_BOTS_PER_ROUND } = require('../services/botManager');

const draws = (config, n = 3000) => {
    const seen = new Set();
    for (let i = 0; i < n; i++) seen.add(resolveRoundBotCount(config));
    return [...seen].sort((a, b) => a - b);
};

test('no range: every round uses exactly the fixed count', () => {
    assert.deepEqual(draws({ botCount: 19 }), [19]);
    // Blank Min/Max are stored as null — they used to count as the range 0–0
    // and give every round 0 robots
    assert.deepEqual(draws({ botCount: 19, botCountMin: null, botCountMax: null }), [19]);
    assert.deepEqual(draws({ botCount: 19, botCountMin: '', botCountMax: '' }), [19]);
});

test('range 12–20: every value from 12 to 20 comes up, nothing else', () => {
    assert.deepEqual(draws({ botCount: 19, botCountMin: 12, botCountMax: 20 }), [12, 13, 14, 15, 16, 17, 18, 19, 20]);
});

test('Min equal to Max gives that exact count; Min above Max is swapped', () => {
    assert.deepEqual(draws({ botCount: 5, botCountMin: 9, botCountMax: 9 }, 50), [9]);
    assert.deepEqual(draws({ botCount: 5, botCountMin: 8, botCountMax: 6 }), [6, 7, 8]);
});

test('only one end filled in: the range is ignored, the fixed count is used', () => {
    assert.equal(botCountRange({ botCountMin: null, botCountMax: 22 }), null);
    assert.deepEqual(draws({ botCount: 19, botCountMin: null, botCountMax: 22 }), [19]);
    assert.deepEqual(draws({ botCount: 19, botCountMin: 12, botCountMax: null }), [19]);
});

test('bad stored values never give NaN or a decimal', () => {
    assert.deepEqual(draws({ botCount: '15' }, 20), [15]);
    assert.deepEqual(draws({ botCount: 12.7 }, 20), [12]);
    assert.deepEqual(draws({ botCount: 'abc' }, 20), [0]);
    assert.deepEqual(draws({ botCount: 10, botCountMin: 'x', botCountMax: 5 }, 20), [10]);
    assert.deepEqual(draws({ botCount: 10, botCountMin: 0, botCountMax: 0 }, 20), [10]); // Max 0 is no range
});

test('the robot account pool is big enough for the biggest round', () => {
    assert.equal(botPoolSize({ botCount: 7, botCountMin: 3, botCountMax: 10 }), 10);
    assert.equal(botPoolSize({ botCount: 19, botCountMin: 12, botCountMax: 15 }), 19);
    assert.equal(botPoolSize({ botCount: 19 }), 19);
    assert.equal(botPoolSize({ botCount: 1 }), MIN_BOTS_PER_ROUND);
});

const manager = () => {
    const mgr = Object.create(BotManager.prototype);
    mgr.roundCountByStake = new Map();
    return mgr;
};

test('a restarted countdown keeps its drawn count; a changed range draws again', () => {
    const mgr = manager();
    const config = { botCount: 19, botCountMin: 12, botCountMax: 20 };
    const first = mgr.roundTargetCount(10, 'g1', config, 0);
    for (let i = 0; i < 50; i++) assert.equal(mgr.roundTargetCount(10, 'g1', config, 3), first);
    assert.equal(mgr.roundTargetCount(10, 'g1', { botCount: 19, botCountMin: 7, botCountMax: 7 }, 3), 7);
    assert.equal(mgr.roundTargetCount(10, 'g2', { botCount: 9 }, 0), 9);
});

test('the count is never below the robots already bought in', () => {
    const mgr = manager();
    assert.equal(mgr.roundTargetCount(30, 'g1', { botCount: 12 }, 0), 12);
    assert.equal(mgr.roundTargetCount(30, 'g1', { botCount: 4 }, 12), 12); // lowered mid-countdown
});

test('the round floor still applies', () => {
    assert.equal(manager().roundTargetCount(30, 'g1', { botCount: 1 }, 0), MIN_BOTS_PER_ROUND);
    assert.ok(manager().roundTargetCount(30, 'g1', { botCount: 5, botCountMin: 0, botCountMax: 1 }, 0) >= MIN_BOTS_PER_ROUND);
});
