// Admin broadcast tests. Run with: npm test
//
// No database and no Telegram: User/Game are stubbed and `telegram` is a
// fake that records what was sent and can answer with Telegram's errors.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const User = require('../models/User');
const Game = require('../models/Game');
const { broadcastRecipients, sendBroadcast } = require('../services/broadcastService');

const lean = (result) => ({ lean: async () => result });
const telegramError = (code, description, parameters) =>
    Object.assign(new Error(description), { code, description, response: { ok: false, error_code: code, description, parameters } });

let marked;
beforeEach(() => {
    marked = null;
    User.updateMany = async (filter) => { marked = filter.telegramId.$in; };
});

test('recent players come first; robots and players who blocked the bot are never asked for', async () => {
    let userFilter;
    User.find = (filter) => {
        userFilter = filter;
        return lean([{ telegramId: 'old1' }, { telegramId: 'recent1' }, { telegramId: 'old2' }, { telegramId: 'recent2' }]);
    };
    Game.distinct = async () => ['recent2', 'recent1', 'bot_x'];
    const order = (await broadcastRecipients()).map(u => u.telegramId);
    assert.deepEqual(order, ['recent1', 'recent2', 'old1', 'old2']);
    assert.deepEqual(userFilter.isBot, { $ne: true });
    assert.deepEqual(userFilter.botBlocked, { $ne: true });
});

test('every player gets the message, without waiting for slow sends in between', async () => {
    const sent = [];
    const telegram = {
        // Each send takes 200ms; with batches that wait for each other this would take far longer
        sendMessage: async (chatId, text) => { await new Promise(r => setTimeout(r, 200)); sent.push([chatId, text]); }
    };
    const users = Array.from({ length: 10 }, (_, i) => ({ telegramId: `u${i}`, username: `P${i}` }));
    const started = Date.now();
    const stats = await sendBroadcast(telegram, users, u => `hi ${u.username}`, {});
    assert.deepEqual(stats, { sent: 10, failed: 0, blocked: 0 });
    assert.equal(sent.length, 10);
    assert.ok(sent.some(([id, text]) => id === 'u3' && text === 'hi P3'));
    assert.ok(Date.now() - started < 1500, 'sends overlap instead of queueing behind each other');
});

test('a "too many requests" answer is retried after the wait Telegram asks for, not dropped', async () => {
    let calls = 0;
    const telegram = {
        sendMessage: async () => {
            calls++;
            if (calls === 1) throw telegramError(429, 'Too Many Requests: retry after 1', { retry_after: 1 });
        }
    };
    const started = Date.now();
    const stats = await sendBroadcast(telegram, [{ telegramId: 'a' }], () => 'x', {});
    assert.deepEqual(stats, { sent: 1, failed: 0, blocked: 0 });
    assert.ok(Date.now() - started >= 1000, 'waited the retry_after time');
});

test('players who blocked the bot are counted and marked, so later broadcasts skip them', async () => {
    const telegram = {
        sendMessage: async (chatId) => {
            if (chatId === 'blocked') throw telegramError(403, 'Forbidden: bot was blocked by the user');
            if (chatId === 'gone') throw telegramError(400, 'Bad Request: chat not found');
            if (chatId === 'bad') throw telegramError(400, 'Bad Request: message is too long');
        }
    };
    const users = ['ok', 'blocked', 'gone', 'bad'].map(telegramId => ({ telegramId }));
    const stats = await sendBroadcast(telegram, users, () => 'x', {});
    assert.deepEqual(stats, { sent: 1, failed: 1, blocked: 2 });
    assert.deepEqual([...marked].sort(), ['blocked', 'gone']);
});
