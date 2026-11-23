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

// ---------- broadcast with an image ----------
const { parseImageDataUrl, MAX_IMAGE_BYTES } = require('../services/broadcastService');

test('an image is uploaded once, then every other player gets the same file, with the text as caption', async () => {
    const sent = [];
    const telegram = {
        sendMessage: async () => { throw new Error('a photo broadcast must not send plain text'); },
        sendPhoto: async (chatId, photo, extra) => {
            sent.push({ chatId, photo, caption: extra.caption, markup: extra.reply_markup });
            return { photo: [{ file_id: 'small' }, { file_id: 'FILE_BIG' }] };
        }
    };
    const image = Buffer.from('img');
    const users = Array.from({ length: 5 }, (_, i) => ({ telegramId: `u${i}`, username: `P${i}` }));
    const stats = await sendBroadcast(telegram, users, u => `hi ${u.username}`, { reply_markup: 'kb' }, image);
    assert.deepEqual(stats, { sent: 5, failed: 0, blocked: 0 });
    assert.deepEqual(sent[0].photo, { source: image });                    // uploaded once
    assert.ok(sent.slice(1).every(s => s.photo === 'FILE_BIG'));           // then reused
    assert.ok(sent.every(s => s.caption === `hi ${s.chatId.replace('u', 'P')}` && s.markup === 'kb'));
});

test('if the first player blocked the bot, the image is uploaded with the next one', async () => {
    const photos = [];
    const telegram = {
        sendPhoto: async (chatId, photo) => {
            photos.push(photo);
            if (chatId === 'blocked') throw telegramError(403, 'Forbidden: bot was blocked by the user');
            return { photo: [{ file_id: 'F' }] };
        }
    };
    const image = Buffer.from('img');
    const stats = await sendBroadcast(telegram, [{ telegramId: 'blocked' }, { telegramId: 'a' }, { telegramId: 'b' }], () => 'x', {}, image);
    assert.deepEqual(stats, { sent: 2, failed: 0, blocked: 1 });
    assert.deepEqual(photos, [{ source: image }, { source: image }, 'F']);
});

test('only JPG, PNG and WebP images up to 10 MB are accepted', () => {
    const b64 = Buffer.from('hello').toString('base64');
    assert.equal(parseImageDataUrl(`data:image/png;base64,${b64}`).buffer.toString(), 'hello');
    assert.ok(parseImageDataUrl(`data:image/jpeg;base64,${b64}`).buffer);
    assert.ok(parseImageDataUrl(`data:image/webp;base64,${b64}`).buffer);
    assert.ok(parseImageDataUrl(`data:image/gif;base64,${b64}`).error);
    assert.ok(parseImageDataUrl(`data:text/html;base64,${b64}`).error);
    assert.ok(parseImageDataUrl('not a data url').error);
    const big = Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64');
    assert.match(parseImageDataUrl(`data:image/png;base64,${big}`).error, /10 MB/);
});
