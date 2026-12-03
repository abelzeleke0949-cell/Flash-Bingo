// Gift bonus: one click gives every real depositor bonus money; after an hour
// it's kept by those who played a round and taken back from the rest.
// Run with: npm test
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const User = require('../models/User');
const Game = require('../models/Game');
const { GiftBatch, GiftBonus } = require('../models/GiftBonus');
const walletService = require('../services/walletService');
const gifts = require('../services/giftBonusService');

const HOUR = 60 * 60 * 1000;
const lean = (value) => ({ lean: async () => value, sort() { return this; }, limit() { return this; } });

let users, giftDocs, games, real;
beforeEach(() => {
    real = {
        userFind: User.find, userFindOne: User.findOne, userFou: User.findOneAndUpdate,
        batchCreate: GiftBatch.create, batchUpdate: GiftBatch.updateOne,
        giftCreate: GiftBonus.create, giftFind: GiftBonus.find, giftUpdate: GiftBonus.updateOne, giftFou: GiftBonus.findOneAndUpdate,
        distinct: Game.distinct, addBonus: walletService.addBonusBalance
    };
    users = new Map();
    giftDocs = [];
    games = []; // { status, startTime, owners: [] }

    User.find = (filter) => lean([...users.values()].filter(u =>
        !u.isBot && !String(u.telegramId).startsWith('bot_') && (u.totalDeposited || 0) > filter.totalDeposited.$gt));
    User.findOne = (filter) => lean(users.get(filter.telegramId) ? { ...users.get(filter.telegramId) } : null);
    User.findOneAndUpdate = async (filter, update) => {
        const u = users.get(filter.telegramId);
        if (!u || u.bonusBalance < filter.bonusBalance.$gte || u.balance < filter.balance.$gte) return null;
        u.balance += update.$inc.balance;
        u.bonusBalance += update.$inc.bonusBalance;
        return { ...u };
    };
    walletService.addBonusBalance = async (id, amount) => {
        const u = users.get(id);
        if (!u) return { success: false, error: 'User not found' };
        u.balance += amount;
        u.bonusBalance += amount;
        return { success: true, user: u };
    };
    GiftBatch.create = async (doc) => ({ ...doc, _id: 'batch1', toObject() { return { ...doc, _id: 'batch1' }; } });
    GiftBatch.updateOne = async () => ({});
    GiftBonus.create = async (doc) => { const d = { ...doc, _id: `g${giftDocs.length}`, status: 'pending', reclaimed: 0 }; giftDocs.push(d); return d; };
    GiftBonus.find = (filter) => lean(giftDocs.filter(g => g.status === filter.status && g.expiresAt <= filter.expiresAt.$lte).map(g => ({ ...g })));
    GiftBonus.updateOne = async (filter, update) => {
        const g = giftDocs.find(x => x._id === filter._id && (!filter.status || x.status === filter.status));
        if (!g) return { modifiedCount: 0 };
        Object.assign(g, update.$set);
        return { modifiedCount: 1 };
    };
    GiftBonus.findOneAndUpdate = async (filter, update) => {
        const g = giftDocs.find(x => x._id === filter._id && x.status === filter.status);
        if (!g) return null;
        const before = { ...g };
        Object.assign(g, update.$set);
        return before;
    };
    Game.distinct = async (_field, filter) => {
        const matching = games.filter(g => filter.status === 'waiting'
            ? g.status === 'waiting'
            : filter.status.$in.includes(g.status) && g.startTime >= filter.startTime.$gte);
        return [...new Set(matching.flatMap(g => g.owners))];
    };
});
afterEach(() => {
    User.find = real.userFind; User.findOne = real.userFindOne; User.findOneAndUpdate = real.userFou;
    GiftBatch.create = real.batchCreate; GiftBatch.updateOne = real.batchUpdate;
    GiftBonus.create = real.giftCreate; GiftBonus.find = real.giftFind; GiftBonus.updateOne = real.giftUpdate; GiftBonus.findOneAndUpdate = real.giftFou;
    Game.distinct = real.distinct; walletService.addBonusBalance = real.addBonus;
});

const addUser = (telegramId, fields = {}) => users.set(telegramId, { telegramId, balance: 0, bonusBalance: 0, totalDeposited: 0, ...fields });

test('the gift goes to real depositors only, never to robots or players who never deposited', async () => {
    addUser('dep1', { totalDeposited: 100, balance: 50 });
    addUser('dep2', { totalDeposited: 20 });
    addUser('never', { totalDeposited: 0 });
    addUser('bot_x', { totalDeposited: 500, isBot: true });
    const now = new Date('2026-12-03T10:00:00Z');
    const result = await gifts.giveGiftToDepositors(10, '  ስጦታ  ', now);
    assert.deepEqual(result.credited.map(u => u.telegramId).sort(), ['dep1', 'dep2']);
    assert.equal(users.get('dep1').balance, 60);
    assert.equal(users.get('dep1').bonusBalance, 10);   // bonus money: not withdrawable
    assert.equal(users.get('never').balance, 0);
    assert.equal(users.get('bot_x').balance, 0);
    assert.equal(giftDocs.length, 2);
    assert.equal(giftDocs[0].expiresAt.getTime(), now.getTime() + HOUR);
    assert.equal(result.batch.message, 'ስጦታ');
});

test('amounts outside 1-100 birr are refused', async () => {
    addUser('dep1', { totalDeposited: 100 });
    for (const bad of [0, -5, 101, 'abc', null]) {
        const r = await gifts.giveGiftToDepositors(bad, '');
        assert.ok(r.error, `amount ${bad}`);
    }
    assert.equal(users.get('dep1').balance, 0);
});

test('the Telegram message is the admin text plus the gift line', () => {
    const text = gifts.giftMessage({ telegramId: '123456', username: 'Abel' }, 10, 'ለታማኝ ተጫዋቾቻችን ስጦታ!');
    assert.equal(text, '👋 ሰላም Abel፣\n\nለታማኝ ተጫዋቾቻችን ስጦታ!\n\n' + gifts.giftLine(10));
    assert.match(gifts.giftLine(10), /10 ብር/);
    assert.match(gifts.giftLine(10), /1 ሰዓት/);
    // No admin text: greeting and gift line only
    assert.equal(gifts.giftMessage({ telegramId: '123456' }, 5, ''), '👋 ሰላም Player-3456፣\n\n' + gifts.giftLine(5));
});

test('after an hour: kept by players who played a round, taken back from the rest', async () => {
    addUser('player', { totalDeposited: 100, balance: 30 });
    addUser('idle', { totalDeposited: 100, balance: 30 });
    const granted = new Date('2026-12-03T10:00:00Z');
    await gifts.giveGiftToDepositors(10, '', granted);
    assert.equal(users.get('idle').balance, 40);

    // 'player' held a card in a round that started 20 minutes later
    games.push({ status: 'finished', startTime: new Date(granted.getTime() + 20 * 60 * 1000), owners: ['player', 'bot_y'] });
    // A round that started before the gift doesn't count
    games.push({ status: 'finished', startTime: new Date(granted.getTime() - 60 * 1000), owners: ['idle'] });

    // Before the hour is up nothing happens
    let stats = await gifts.processExpiredGifts(new Date(granted.getTime() + 30 * 60 * 1000));
    assert.deepEqual(stats, { kept: 0, expired: 0, waiting: 0 });

    stats = await gifts.processExpiredGifts(new Date(granted.getTime() + HOUR));
    assert.deepEqual(stats, { kept: 1, expired: 1, waiting: 0 });
    assert.equal(users.get('player').balance, 40);      // kept
    assert.equal(users.get('idle').balance, 30);        // taken back, real money untouched
    assert.equal(users.get('idle').bonusBalance, 0);
    assert.equal(giftDocs.find(g => g.telegramId === 'idle').reclaimed, 10);

    // A second check never takes anything twice
    stats = await gifts.processExpiredGifts(new Date(granted.getTime() + 2 * HOUR));
    assert.deepEqual(stats, { kept: 0, expired: 0, waiting: 0 });
    assert.equal(users.get('idle').balance, 30);
});

test('only bonus money is taken back, never more than the gift or the real balance', async () => {
    addUser('p', { totalDeposited: 100, balance: 100, bonusBalance: 0 });
    const granted = new Date('2026-12-03T10:00:00Z');
    await gifts.giveGiftToDepositors(10, '', granted);
    // Moved 6 of the bonus away (e.g. a transfer) — only 4 is left to take
    users.get('p').balance -= 6;
    users.get('p').bonusBalance -= 6;
    await gifts.processExpiredGifts(new Date(granted.getTime() + HOUR));
    assert.equal(users.get('p').balance, 100);          // the 100 real birr are all still there
    assert.equal(users.get('p').bonusBalance, 0);
    assert.equal(giftDocs[0].reclaimed, 4);
});

test('a player whose round is still counting down gets up to 10 more minutes', async () => {
    addUser('late', { totalDeposited: 100 });
    const granted = new Date('2026-12-03T10:00:00Z');
    await gifts.giveGiftToDepositors(10, '', granted);
    games.push({ status: 'waiting', owners: ['late'] });

    let stats = await gifts.processExpiredGifts(new Date(granted.getTime() + HOUR));
    assert.deepEqual(stats, { kept: 0, expired: 0, waiting: 1 });
    assert.equal(users.get('late').balance, 10);

    // The round starts: they keep it
    games[0].status = 'active';
    games[0].startTime = new Date(granted.getTime() + HOUR + 60 * 1000);
    stats = await gifts.processExpiredGifts(new Date(granted.getTime() + HOUR + 2 * 60 * 1000));
    assert.deepEqual(stats, { kept: 1, expired: 0, waiting: 0 });
    assert.equal(users.get('late').balance, 10);
});

test('a countdown that never starts does not keep the gift past the 10 extra minutes', async () => {
    addUser('stuck', { totalDeposited: 100 });
    const granted = new Date('2026-12-03T10:00:00Z');
    await gifts.giveGiftToDepositors(10, '', granted);
    games.push({ status: 'waiting', owners: ['stuck'] });
    const stats = await gifts.processExpiredGifts(new Date(granted.getTime() + HOUR + 11 * 60 * 1000));
    assert.deepEqual(stats, { kept: 0, expired: 1, waiting: 0 });
    assert.equal(users.get('stuck').balance, 0);
});
