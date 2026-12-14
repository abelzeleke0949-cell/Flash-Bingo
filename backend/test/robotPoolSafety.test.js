// Robots must not be left out of a round: a settings save during the
// countdown must not delete robots picked for it, and the force-fill
// replaces any robot that fails to buy in.
// Run with: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');

const User = require('../models/User');
const Game = require('../models/Game');
const BotRoomConfig = require('../models/BotRoomConfig');
const { BotManager, syncBotPool, markRobotsPending } = require('../services/botManager');

const makePool = (n) => Array.from({ length: n }, (_, i) => ({ telegramId: `bot_${i}`, username: `Robot ${i}` }));

test('force-fill replaces robots that fail to buy in until the room is full', async () => {
    const engine = { currentGameId: 'g1', state: 'COUNTDOWN' };
    const manager = new BotManager({}, {});
    const pool = makePool(35);                       // 7 broken + 28 that can buy
    const realFind = User.find;
    User.find = () => ({ sort: async () => pool });
    const broken = new Set(['bot_0', 'bot_1', 'bot_2', 'bot_3', 'bot_4', 'bot_5', 'bot_6']);
    manager.buyCardsForBot = async (_s, _e, _g, botId, _c, seededSet) => {
        await new Promise(r => setImmediate(r));
        if (broken.has(botId)) return false;          // e.g. "account no longer exists"
        seededSet.add(botId);
        return true;
    };
    const seeded = new Set();
    try {
        await manager.forceFill(10, engine, 'g1', 25, {}, seeded, new Map());
    } finally {
        User.find = realFind;
    }
    assert.equal(seeded.size, 25);
    for (const id of broken) assert.ok(!seeded.has(id));
});

test('force-fill never buys in more robots than the round needs', async () => {
    const engine = { currentGameId: 'g1', state: 'COUNTDOWN' };
    const manager = new BotManager({}, {});
    const realFind = User.find;
    User.find = () => ({ sort: async () => makePool(40) });
    manager.buyCardsForBot = async (_s, _e, _g, botId, _c, seededSet) => {
        await new Promise(r => setImmediate(r));
        seededSet.add(botId);
        return true;
    };
    const seeded = new Set(['bot_0', 'bot_1', 'bot_2']);
    try {
        await manager.forceFill(10, engine, 'g1', 12, {}, seeded, new Map());
    } finally {
        User.find = realFind;
    }
    assert.equal(seeded.size, 12);
});

test('a settings save during the countdown keeps robots picked for it', async () => {
    const pool = makePool(10);
    const deleted = [];
    const real = {
        find: User.find, count: User.countDocuments, del: User.deleteOne,
        cfg: BotRoomConfig.findOne, game: Game.findById
    };
    User.find = () => ({ sort: async () => pool.filter(b => !deleted.includes(b.telegramId)) });
    User.countDocuments = async () => pool.length - deleted.length;
    User.deleteOne = async ({ telegramId }) => { deleted.push(telegramId); };
    BotRoomConfig.findOne = async () => ({ enabled: true, botCount: 5 });   // admin lowered 10 -> 5
    Game.findById = () => ({ select: async () => ({ cards: [] }) });       // nobody has bought yet
    const engine = { currentGameId: 'g7' };
    try {
        // The countdown picked bot_5..bot_9 (the ones a trim removes first)
        markRobotsPending(77, 'g7', ['bot_5', 'bot_6', 'bot_7', 'bot_8', 'bot_9']);
        const result = await syncBotPool(77, engine);
        assert.equal(result.removed, 5);
        assert.deepEqual(deleted.sort(), ['bot_0', 'bot_1', 'bot_2', 'bot_3', 'bot_4']);
    } finally {
        User.find = real.find; User.countDocuments = real.count; User.deleteOne = real.del;
        BotRoomConfig.findOne = real.cfg; Game.findById = real.game;
    }
});

test('robots picked for an earlier game are no longer protected', async () => {
    const pool = makePool(6);
    const deleted = [];
    const real = {
        find: User.find, count: User.countDocuments, del: User.deleteOne,
        cfg: BotRoomConfig.findOne, game: Game.findById
    };
    User.find = () => ({ sort: async () => pool.filter(b => !deleted.includes(b.telegramId)) });
    User.countDocuments = async () => pool.length - deleted.length;
    User.deleteOne = async ({ telegramId }) => { deleted.push(telegramId); };
    BotRoomConfig.findOne = async () => ({ enabled: true, botCount: 4 });
    Game.findById = () => ({ select: async () => ({ cards: [] }) });
    try {
        markRobotsPending(78, 'old-game', ['bot_4', 'bot_5']);
        const result = await syncBotPool(78, { currentGameId: 'new-game' });
        assert.equal(result.removed, 2);
        assert.deepEqual(deleted.sort(), ['bot_4', 'bot_5']);
    } finally {
        User.find = real.find; User.countDocuments = real.count; User.deleteOne = real.del;
        BotRoomConfig.findOne = real.cfg; Game.findById = real.game;
    }
});
