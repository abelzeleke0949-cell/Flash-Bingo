/**
 * Checks the VIP card-limit players. Read-only — makes NO changes.
 *
 * Usage (from the backend folder):
 *   node scripts/vip-check.js
 *
 * For each Telegram ID and phone number in services/vipCards.js, shows the
 * player account it matches, and whether that player gets 12 cards.
 * Also lists their cards in recent rounds, so you can see whether any of
 * them has actually held more than the normal room limit.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const Game = require('../models/Game');
const { VIP_CARD_LIMIT, VIP_TELEGRAM_IDS, VIP_PHONE_NUMBERS, normalizePhone, cardLimitFor } = require('../services/vipCards');
const { maxCardsPerPlayer } = require('../game/engine');

async function main() {
    if (!process.env.MONGO_URI) { console.error('❌ MONGO_URI not set in environment.'); process.exit(1); }
    await mongoose.connect(process.env.MONGO_URI);
    console.log(`VIP card check — ${new Date().toLocaleString()} — read-only\n`);

    const found = new Map();
    console.log(`By Telegram ID (${VIP_TELEGRAM_IDS.size}):`);
    for (const id of VIP_TELEGRAM_IDS) {
        const u = await User.findOne({ telegramId: id }).select('telegramId username phoneNumber').lean();
        if (!u) { console.log(`  ❌ ${id}: no player with this Telegram ID — typo, or they never started the bot`); continue; }
        found.set(u.telegramId, u);
        console.log(`  ${cardLimitFor(u) === VIP_CARD_LIMIT ? '✅' : '❌'} ${id} ${u.username || '(no username)'} — phone ${u.phoneNumber || 'not saved'} — limit ${cardLimitFor(u) ?? 'normal'}`);
    }

    console.log(`\nBy phone number (${VIP_PHONE_NUMBERS.size}):`);
    for (const phone of VIP_PHONE_NUMBERS) {
        const key = normalizePhone(phone);
        const matches = key ? await User.find({ phoneNumber: new RegExp(`${key}$`) }).select('telegramId username phoneNumber').lean() : [];
        if (matches.length === 0) { console.log(`  ⚠️  ${phone}: no player has this phone saved (fine if they're matched by Telegram ID above)`); continue; }
        for (const u of matches) {
            found.set(u.telegramId, u);
            const inIds = VIP_TELEGRAM_IDS.has(String(u.telegramId));
            console.log(`  ✅ ${phone}: ${u.telegramId} ${u.username || '(no username)'} (saved as ${u.phoneNumber})${inIds ? '' : ' — matched by phone only'}`);
        }
    }

    console.log('\nCards held in their last 200 rounds (normal limit: 6 in 5/10 birr, 4 in 30 birr):');
    const ids = [...found.keys()];
    const games = await Game.find({ 'cards.ownerId': { $in: ids } })
        .sort({ _id: -1 }).limit(200).select('stakePerCard status cards.ownerId').lean();
    for (const id of ids) {
        const u = found.get(id);
        let rounds = 0, most = 0, above = 0;
        for (const g of games) {
            const n = g.cards.filter(c => c.ownerId === id).length;
            if (!n) continue;
            rounds++;
            most = Math.max(most, n);
            if (n > maxCardsPerPlayer(g.stakePerCard)) above++;
        }
        console.log(`  ${id} ${u.username || ''}: ${rounds} round(s), most cards in one round ${most}${above ? `, ${above} round(s) above the normal limit ✅ (12-card limit is working)` : rounds ? ' — never above the normal limit yet' : ''}`);
    }

    console.log('\nIf a player shows ✅ above but still can\'t pick more than 6/4 cards:');
    console.log('  1. the server was not restarted after the change (pm2 restart Flash-Bingo-backend)');
    console.log('  2. the player app was not rebuilt (cd ../frontend && npm run build)');
    console.log('  3. the player has the old app open — close the mini app completely and reopen it');
    await mongoose.connection.close();
}

main().catch(err => { console.error('❌ VIP check failed:', err); process.exit(1); });
