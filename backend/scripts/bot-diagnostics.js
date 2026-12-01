/**
 * Read-only robot check, per room. Makes NO changes.
 *
 * Usage:
 *   node scripts/bot-diagnostics.js
 *
 * For each stake room prints the saved robot settings, the robot accounts
 * that exist (and their balances), and how many robot vs real-player cards
 * were in the room's recent rounds.
 */

require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
const Game = require('../models/Game');
const BotRoomConfig = require('../models/BotRoomConfig');

const { STAKES } = require('../game/rooms');
const round2 = (n) => Math.round(n * 100) / 100;

async function main() {
    if (!process.env.MONGO_URI) {
        console.error('❌ MONGO_URI not set in environment.');
        process.exit(1);
    }
    await mongoose.connect(process.env.MONGO_URI);
    console.log('✅ Connected — read-only, nothing will be changed\n');

    const allBots = await User.find({ isBot: true }).select('botStake').lean();
    const unassigned = allBots.filter(b => !STAKES.includes(b.botStake)).length;

    for (const stake of STAKES) {
        console.log(`================ ${stake} ብር ROOM ================`);

        const config = await BotRoomConfig.findOne({ stake }).lean();
        if (!config) {
            console.log('Settings: NONE SAVED (robots are off for this room)');
        } else {
            console.log(`Settings: enabled=${config.enabled}  botCount=${config.botCount}  topUpAmount=${config.topUpAmount}`);
            if (config.topUpAmount < stake) {
                console.log(`  ⚠️  Top-up (${config.topUpAmount}) is LESS than the card price (${stake}).`);
            }
        }

        const bots = await User.find({ isBot: true, botStake: stake }).select('username balance bonusBalance').lean();
        const broke = bots.filter(b => (b.balance || 0) < stake).length;
        console.log(`Robot accounts: ${bots.length}  (${broke} can't afford a card right now)`);
        if (bots.length) {
            const bals = bots.map(b => b.balance || 0).sort((a, b) => a - b);
            console.log(`  Balances: lowest ${round2(bals[0])}, highest ${round2(bals[bals.length - 1])}`);
        }

        const current = await Game.findOne({ stakePerCard: stake, status: { $in: ['waiting', 'active', 'settling'] } })
            .sort({ _id: -1 }).lean();
        if (current) {
            const botCards = current.cards.filter(c => c.ownerId.startsWith('bot_')).length;
            console.log(`Current round (${current.status}): ${botCards} robot cards, ${current.cards.length - botCards} real-player cards`);

            // Card totals alone can't tell 3 robots on 2 cards from 1 robot on 3,
            // so group by owner to check the multi-card plan (1-10 robots: 3 robots on 2-4 cards; from 11: per group 3x3, 1x4, 1x2, 1x5, plus 3 two-card robots per 10)
            const byOwner = new Map();
            for (const c of current.cards.filter(x => x.ownerId.startsWith('bot_'))) {
                byOwner.set(c.ownerId, (byOwner.get(c.ownerId) || 0) + 1);
            }
            const multi = [...byOwner.values()].filter(n => n > 1);
            console.log(`  Robots with >1 card: ${multi.length} (cards each: ${multi.join(', ') || 'none'})`);
        } else {
            console.log('Current round: none found');
        }

        const recent = await Game.find({ stakePerCard: stake, status: 'finished' })
            .sort({ _id: -1 }).limit(5).lean();
        console.log(`Last ${recent.length} finished round(s):`);
        for (const g of recent) {
            const botCards = g.cards.filter(c => c.ownerId.startsWith('bot_')).length;
            const when = g.startTime ? new Date(g.startTime).toISOString() : 'never started';
            console.log(`  ${when}  robots ${botCards}, real players ${g.cards.length - botCards}`);
        }
        console.log('');
    }

    if (unassigned) {
        console.log(`⚠️  ${unassigned} robot account(s) have no valid room assigned.`);
    }

    await mongoose.connection.close();
}

main().catch(err => {
    console.error('❌ Diagnostics failed:', err);
    process.exit(1);
});
