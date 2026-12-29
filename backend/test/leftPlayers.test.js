// Players who left the bot: detection, the admin list and deleting accounts.
// No database: the model methods used are swapped for a small in-memory store.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.BOT_TOKEN = 'test:token';
const { Telegram } = require('telegraf');
const sent = [];
Telegram.prototype.callApi = async (method, payload) => { sent.push({ method, ...payload }); return {}; };

const User = require('../models/User');
const Game = require('../models/Game');
const Withdrawal = require('../models/Withdrawal');
const DeletedPlayer = require('../models/DeletedPlayer');
const { LudoTable } = require('../models/Ludo');
const leftPlayers = require('../services/leftPlayers');
const bot = require('../bot/index');
bot.botInfo = { id: 1, is_bot: true, username: 'test_bot' };

let users, records, playing, ludo, withdrawing;

function fits(value, cond) {
    if (cond instanceof RegExp) return cond.test(value);
    if (cond === null) return value == null;
    if (typeof cond !== 'object' || cond instanceof Date) return value === cond;
    return Object.entries(cond).every(([op, arg]) => {
        if (op === '$options') return true;
        if (op === '$gt') return value > arg;
        if (op === '$gte') return value >= arg;
        if (op === '$ne') return value !== arg;
        if (op === '$nin') return !arg.some(a => fits(value, a));
        if (op === '$exists') return (value !== undefined) === arg;
        if (op === '$not') return !fits(value, arg);
        if (op === '$regex') return new RegExp(arg, 'i').test(value);
        throw new Error(`unsupported operator ${op}`);
    });
}
const matches = (doc, filter) => Object.entries(filter).every(([k, cond]) =>
    (k === '$or' ? cond.some(f => matches(doc, f)) : fits(doc[k], cond)));
function apply(doc, { $set = {}, $unset = {}, $inc = {} }) {
    Object.assign(doc, $set);
    for (const k of Object.keys($unset)) delete doc[k];
    for (const [k, v] of Object.entries($inc)) doc[k] = (doc[k] || 0) + v;
}
const query = (value) => ({ lean: async () => value, then: (a, b) => Promise.resolve(value).then(a, b) });
const find = (id) => users.find(u => u.telegramId === id);

User.updateOne = async (f, u) => { const d = users.find(x => matches(x, f)); if (d) apply(d, u); };
User.findOne = (f) => query(users.find(x => matches(x, f)) || null);
User.findOneAndUpdate = async (f, u) => { const d = users.find(x => matches(x, f)); if (d) apply(d, u); return d || null; };
User.findOneAndDelete = (f) => {
    const i = users.findIndex(x => matches(x, f));
    return query(i < 0 ? null : users.splice(i, 1)[0]);
};
User.exists = async (f) => users.some(x => matches(x, f));
User.distinct = async (field, f) => users.filter(x => matches(x, f)).map(x => x[field]);
User.countDocuments = async (f) => users.filter(x => matches(x, f)).length;
User.find = (f) => {
    const q = { select: () => q, sort: () => q, skip: () => q, limit: () => q, lean: async () => users.filter(x => matches(x, f)) };
    return q;
};
Game.distinct = async () => playing;
LudoTable.distinct = async () => ludo;
Withdrawal.distinct = async () => withdrawing;
DeletedPlayer.findOne = (f) => query(records.find(x => matches(x, f)) || null);
DeletedPlayer.updateOne = async (f, u) => {
    let d = records.find(x => matches(x, f));
    if (!d) records.push(d = { ...f });
    apply(d, u);
};

beforeEach(() => {
    sent.length = 0;
    records = []; playing = []; ludo = []; withdrawing = [];
    users = [
        { telegramId: '1', username: 'Empty', phoneNumber: '0911', balance: 5, botBlocked: true, botBlockedAt: new Date() },
        { telegramId: '2', username: 'Rich', phoneNumber: '0922', balance: 80, totalDeposited: 100, botBlocked: true, botBlockedAt: new Date(Date.now() - 3 * 86400000) },
        { telegramId: '3', username: 'Agent', balance: 0, agentBalance: 12, botBlocked: true },
        { telegramId: '4', username: 'Here', balance: 0 },
        { telegramId: 'bot_1', isBot: true, balance: 0, botBlocked: true }
    ];
});

const statusUpdate = (id, status, type = 'private') => ({
    update_id: 1,
    my_chat_member: { chat: { id, type }, from: { id }, date: 1790000000, old_chat_member: {}, new_chat_member: { status, user: { id: 1 } } }
});

test('blocking the bot is recorded at once with Telegram\'s time; unblocking clears it', async () => {
    await bot.handleUpdate(statusUpdate(4, 'kicked'));
    assert.equal(find('4').botBlocked, true);
    assert.equal(find('4').botBlockedAt.getTime(), 1790000000 * 1000);
    await bot.handleUpdate(statusUpdate(4, 'member'));
    assert.equal(find('4').botBlocked, undefined);
    assert.equal(find('4').botBlockedAt, undefined);
    // Being removed from a group is not a player leaving
    await bot.handleUpdate(statusUpdate(4, 'kicked', 'group'));
    assert.equal(find('4').botBlocked, undefined);
});

test('the list shows real players who left, with totals and the deposit filter', async () => {
    const all = await leftPlayers.listLeftPlayers();
    assert.deepEqual(all.players.map(p => p.telegramId), ['1', '2', '3']);
    assert.deepEqual(all.summary, { today: 1, week: 2, all: 3 });
    assert.deepEqual((await leftPlayers.listLeftPlayers({ deposit: 'real' })).players.map(p => p.telegramId), ['2']);
    assert.deepEqual((await leftPlayers.listLeftPlayers({ deposit: 'none', search: 'emp' })).players.map(p => p.telegramId), ['1']);
});

test('delete all removes only empty accounts of players who left', async () => {
    const r = await leftPlayers.deleteAllLeft();
    assert.equal(r.deleted, 1);
    assert.equal(r.skipped.money, 2);
    assert.deepEqual(users.map(u => u.telegramId), ['2', '3', '4', 'bot_1']);
    assert.equal(records[0].telegramId, '1');
    assert.equal(records[0].balance, 5);
});

test('delete all follows the list\'s filter', async () => {
    assert.equal((await leftPlayers.deleteAllLeft({ deposit: 'real' })).deleted, 0);
    assert.equal((await leftPlayers.deleteAllLeft({ search: 'nobody' })).deleted, 0);
    assert.equal(users.length, 5);
});

test('chosen players are deleted even with a balance, but never one who is still here or a robot', async () => {
    const r = await leftPlayers.deletePlayers(['2', '4', 'bot_1'], { onlyLeft: true });
    assert.equal(r.deleted, 1);
    assert.equal(find('2'), undefined);
    assert.ok(find('4') && find('bot_1'));
    assert.equal(records[0].balance, 80); // kept, so a mistake can be put right
});

test('players with a pending withdrawal or in an unfinished round are never deleted', async () => {
    withdrawing = ['1']; playing = ['2']; ludo = ['3'];
    const r = await leftPlayers.deletePlayers(['1', '2', '3'], { onlyLeft: true });
    assert.deepEqual(r, { deleted: 0, skipped: { withdrawal: 1, playing: 2, money: 0, returned: 0 } });
    assert.equal(users.length, 5);
});

const contact = (id) => ({
    update_id: 2,
    message: { message_id: 1, date: 1, chat: { id, type: 'private' }, from: { id, first_name: 'X' }, contact: { user_id: id, phone_number: '0911' } }
});

test('a deleted player who registers again gets no second welcome bonus or invite credit', async () => {
    await leftPlayers.deletePlayers(['1'], { onlyLeft: true });
    users.push({ telegramId: '1', balance: 0, referredBy: '4' });
    await bot.handleUpdate(contact(1));
    assert.equal(find('1').balance, 0);
    assert.equal(find('1').firstDepositBonusPending, false);
    assert.equal(find('4').referralCount, undefined);

    // Deleted again before sharing a phone number: still remembered
    delete find('1').phoneNumber;
    await leftPlayers.deletePlayers(['1']);
    assert.equal(records[0].phoneNumber, '0911');
});

test('a new player still gets the welcome bonus and counts as an invite', async () => {
    users.push({ telegramId: '9', balance: 0, referredBy: '4' });
    await bot.handleUpdate(contact(9));
    assert.equal(find('9').balance, 5);
    assert.equal(find('9').firstDepositBonusPending, true);
    assert.equal(find('4').referralCount, 1);
});
