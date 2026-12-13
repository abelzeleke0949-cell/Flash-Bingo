// Per-round robot count range (botCountMin–botCountMax): every round draws a
// random whole count in the range, capped at the pool, so the pot varies.
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    BotManager,
    resolveRoundBotCount,
    hasBotCountRange,
    MIN_BOTS_PER_ROUND
} = require('../services/botManager');

const drawMany = (config, n = 2000) => {
    const seen = new Set();
    for (let i = 0; i < n; i++) seen.add(resolveRoundBotCount(config));
    return seen;
};

test('no range: the fixed pool count is used', () => {
    assert.equal(resolveRoundBotCount({ botCount: 20, botCountMin: null, botCountMax: null }), 20);
    assert.equal(resolveRoundBotCount({ botCount: 20 }), 20);
});

test('only one end set: treated as no range', () => {
    assert.equal(hasBotCountRange({ botCountMin: 12, botCountMax: null }), false);
    assert.equal(resolveRoundBotCount({ botCount: 20, botCountMin: 12, botCountMax: null }), 20);
    assert.equal(resolveRoundBotCount({ botCount: 20, botCountMin: null, botCountMax: 15 }), 20);
});

test('range 12–20: every draw is a whole number in range and all values appear', () => {
    const seen = drawMany({ botCount: 20, botCountMin: 12, botCountMax: 20 });
    for (const v of seen) {
        assert.ok(Number.isInteger(v), `${v} is whole`);
        assert.ok(v >= 12 && v <= 20, `${v} in range`);
    }
    assert.equal(seen.size, 9, 'both ends (12 and 20) are reachable');
});

test('Min equal to Max gives that exact count', () => {
    assert.deepEqual([...drawMany({ botCount: 20, botCountMin: 15, botCountMax: 15 }, 50)], [15]);
});

test('Max above the pool is capped at the pool', () => {
    for (const v of drawMany({ botCount: 10, botCountMin: 8, botCountMax: 30 })) {
        assert.ok(v >= 8 && v <= 10, `${v} within 8–10`);
    }
    // Whole range above the pool collapses to the pool
    assert.deepEqual([...drawMany({ botCount: 5, botCountMin: 12, botCountMax: 20 }, 50)], [5]);
});

test('bad stored values never give NaN or decimals', () => {
    for (const v of drawMany({ botCount: '20', botCountMin: '12.7', botCountMax: '18' }, 500)) {
        assert.ok(Number.isInteger(v) && v >= 12 && v <= 18, `${v}`);
    }
    // Min > Max is swapped rather than ignored
    for (const v of drawMany({ botCount: 20, botCountMin: 18, botCountMax: 12 }, 500)) {
        assert.ok(v >= 12 && v <= 18, `${v}`);
    }
    // Garbage falls back to the pool
    assert.equal(resolveRoundBotCount({ botCount: 20, botCountMin: 'abc', botCountMax: 15 }), 20);
    assert.equal(resolveRoundBotCount({ botCount: 20, botCountMin: -3, botCountMax: 15 }), 20);
    assert.equal(resolveRoundBotCount({ botCount: undefined }), 0);
});

test('a restarted countdown keeps the same count for the same game', () => {
    const mgr = Object.create(BotManager.prototype);
    mgr.roundCountByStake = new Map();
    const config = { botCount: 20, botCountMin: 12, botCountMax: 20 };

    const first = mgr.roundTargetCount(30, 'g1', config, 0);
    for (let i = 0; i < 50; i++) {
        assert.equal(mgr.roundTargetCount(30, 'g1', config, 3), first);
    }
});

test('the count is never below the robots already bought in', () => {
    const mgr = Object.create(BotManager.prototype);
    mgr.roundCountByStake = new Map();
    const config = { botCount: 20, botCountMin: 12, botCountMax: 12 };
    assert.equal(mgr.roundTargetCount(30, 'g1', config, 0), 12);
    // Admin lowers the range mid-countdown; 12 robots are already in
    const lowered = { botCount: 20, botCountMin: 4, botCountMax: 4 };
    assert.equal(mgr.roundTargetCount(30, 'g1', lowered, 12), 12);
});

test('a new game or changed settings draws again', () => {
    const mgr = Object.create(BotManager.prototype);
    mgr.roundCountByStake = new Map();
    assert.equal(mgr.roundTargetCount(30, 'g1', { botCount: 20, botCountMin: 12, botCountMax: 12 }, 0), 12);
    assert.equal(mgr.roundTargetCount(30, 'g1', { botCount: 20, botCountMin: 17, botCountMax: 17 }, 0), 17);
    assert.equal(mgr.roundTargetCount(30, 'g2', { botCount: 20, botCountMin: 9, botCountMax: 9 }, 0), 9);
});

test('the round floor still applies', () => {
    const mgr = Object.create(BotManager.prototype);
    mgr.roundCountByStake = new Map();
    assert.equal(mgr.roundTargetCount(30, 'g1', { botCount: 20, botCountMin: 0, botCountMax: 1 }, 0) >= MIN_BOTS_PER_ROUND, true);
});
