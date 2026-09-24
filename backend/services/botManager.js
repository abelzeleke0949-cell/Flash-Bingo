/**
 * Robot Players
 *
 * Bots are ordinary User docs (isBot: true) with a synthetic
 * `bot_<hex>` telegramId. They buy cards, mark numbers, and claim bingo
 * through the exact same GameEngine/walletService functions real players
 * use, so payout and commission math never diverges between a human and a
 * bot. This module only decides WHEN a bot acts — every DB write it makes
 * reuses the engine's own atomic operations.
 */

const crypto = require('crypto');
const Game = require('../models/Game');
const User = require('../models/User');
const BotRoomConfig = require('../models/BotRoomConfig');
const BotName = require('../models/BotName');
const walletService = require('../services/walletService');
const { generateCard } = require('../game/engine');

const FORCE_FILL_AT_SECONDS = 40; // countdown is 45s — guarantee the room is full by here
const MIN_BOTS_PER_ROUND = 2; // floor so a misconfigured botCount can never strand the countdown

// Bot reaction speed after a number is called. Kept small so a bot that
// completes a line hits BINGO almost instantly; the small random spread stops
// several bots from all firing on the exact same millisecond.
const BOT_MARK_DELAY_MS = [150, 600];
const BOT_CLAIM_DELAY_MS = [50, 250];

function cardRangeForStake(stake) {
    if (stake === 100) return 50;
    if (stake === 50) return 100;
    return 500; // stake 10 and 30
}

// Uniform-random subset of `count` distinct free card IDs out of 1..total,
// via a front-based partial Fisher-Yates shuffle (picks spread across the
// whole range instead of clustering near 1).
function pickFreeCardIds(total, count, takenIds) {
    const taken = new Set(takenIds);
    const pool = [];
    for (let n = 1; n <= total; n++) {
        if (!taken.has(String(n))) pool.push(n);
    }
    const limit = Math.min(count, pool.length);
    for (let i = 0; i < limit; i++) {
        const j = i + Math.floor(Math.random() * (pool.length - i));
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, limit).map(String);
}

function randomDelayMs(minMs, maxMs) {
    return minMs + Math.floor(Math.random() * (maxMs - minMs));
}

async function pickBotName() {
    const names = await BotName.find({ active: true });
    if (names.length === 0) return `Player${crypto.randomInt(1000, 9999)}`;
    return names[Math.floor(Math.random() * names.length)].name;
}

// Bot pools are dedicated per stake room and persisted (not recreated on
// every server restart) by looking them up via botStake before creating
// new ones.
async function ensureBotPool(stake, targetCount) {
    const bots = await User.find({ isBot: true, botStake: stake });
    const needed = targetCount - bots.length;
    for (let i = 0; i < needed; i++) {
        const username = await pickBotName();
        const telegramId = `bot_${crypto.randomBytes(6).toString('hex')}`;
        const bot = await User.create({ telegramId, username, isBot: true, botStake: stake, balance: 0 });
        bots.push(bot);
    }
    return bots;
}

class BotManager {
    constructor(io, engines) {
        this.io = io;
        this.engines = engines;
        // stake -> Map<gameId, Set<botTelegramId>> already bought-in this round
        this.seededByStake = new Map();
        for (const stakeKey of Object.keys(engines)) {
            const stake = Number(stakeKey);
            this.seededByStake.set(stake, new Map());
            this.attach(stake, engines[stakeKey]);
        }
    }

    attach(stake, engine) {
        engine.on('countdownStarted', ({ gameId }) => {
            this.handleCountdownStarted(stake, engine, gameId).catch(err =>
                console.error(`[BotManager] countdownStarted error (stake ${stake}):`, err.message)
            );
        });
        engine.on('numberCalled', ({ gameId, number }) => {
            this.handleNumberCalled(stake, engine, gameId, number).catch(err =>
                console.error(`[BotManager] numberCalled error (stake ${stake}):`, err.message)
            );
        });
        engine.on('gameEnded', ({ gameId }) => {
            this.seededByStake.get(stake)?.delete(String(gameId));
        });
    }

    async handleCountdownStarted(stake, engine, gameId) {
        const config = await BotRoomConfig.findOne({ stake });
        if (!config || !config.enabled || config.botCount <= 0) return;

        const targetCount = Math.max(config.botCount, MIN_BOTS_PER_ROUND);
        const gameMap = this.seededByStake.get(stake);
        let seededSet = gameMap.get(String(gameId));
        if (!seededSet) {
            seededSet = new Set();
            gameMap.set(String(gameId), seededSet);
        }

        const bots = await ensureBotPool(stake, targetCount);
        const candidates = bots
            .filter(b => !seededSet.has(b.telegramId))
            .slice(0, targetCount - seededSet.size);

        // Staggered, human-like buy-in timing across the countdown window
        for (const bot of candidates) {
            const delay = randomDelayMs(2000, (FORCE_FILL_AT_SECONDS - 2) * 1000);
            setTimeout(() => {
                this.buyCardsForBot(stake, engine, gameId, bot.telegramId, config, seededSet).catch(err =>
                    console.error(`[BotManager] buy-in error for ${bot.telegramId}:`, err.message)
                );
            }, delay);
        }

        // Guaranteed fill so the countdown never has to restart for lack of players
        setTimeout(() => {
            this.forceFill(stake, engine, gameId, targetCount, config, seededSet).catch(err =>
                console.error(`[BotManager] force-fill error (stake ${stake}):`, err.message)
            );
        }, FORCE_FILL_AT_SECONDS * 1000);
    }

    async forceFill(stake, engine, gameId, targetCount, config, seededSet) {
        if (String(engine.currentGameId) !== String(gameId) || engine.state !== 'COUNTDOWN') return;
        if (seededSet.size >= targetCount) return;

        const bots = await ensureBotPool(stake, targetCount);
        const remaining = bots
            .filter(b => !seededSet.has(b.telegramId))
            .slice(0, targetCount - seededSet.size);
        for (const bot of remaining) {
            await this.buyCardsForBot(stake, engine, gameId, bot.telegramId, config, seededSet);
        }
    }

    async buyCardsForBot(stake, engine, gameId, botId, config, seededSet) {
        // Defensive re-checks — the round may have moved on since this was scheduled
        if (String(engine.currentGameId) !== String(gameId) || engine.state !== 'COUNTDOWN') return;
        if (seededSet.has(botId)) return;

        const game = await Game.findById(gameId);
        if (!game || game.status !== 'waiting') return;
        if (game.cards.some(c => c.ownerId === botId)) {
            seededSet.add(botId); // already bought (race with an earlier timer) — just record it
            return;
        }

        // Rule: a bot may only ever hold exactly 1 card per room — never more.
        const cardIds = pickFreeCardIds(cardRangeForStake(stake), 1, game.cards.map(c => c.cardId));
        if (cardIds.length === 0) return;

        const totalCost = game.stakePerCard * cardIds.length;

        let bot = await User.findOne({ telegramId: botId });
        if (!bot) return;
        if ((bot.balance || 0) < totalCost) {
            await walletService.topUpBotBalance(botId, config.topUpAmount);
        }

        const result = await walletService.deductBalance(botId, totalCost);
        if (!result.success) {
            console.warn(`[BotManager] bot ${botId} could not afford ${totalCost} even after top-up`);
            return;
        }
        bot = result.user;

        const newCards = cardIds.map(cardId => {
            const c = generateCard(botId, bot.username || 'Player', cardId);
            c.realFraction = 0; // bot balance is admin-injected, never a real deposit
            return c;
        });

        // Atomic write guarded against another writer taking the same card IDs
        // between our read above and this write.
        const updated = await Game.findOneAndUpdate(
            { _id: gameId, status: 'waiting', 'cards.cardId': { $nin: cardIds } },
            { $push: { cards: { $each: newCards } }, $inc: { totalStake: totalCost } },
            { returnDocument: 'after' }
        );

        if (!updated) {
            await walletService.addBalance(botId, totalCost); // lost the race — refund and skip this round
            return;
        }

        seededSet.add(botId);
        engine.io.to(`room-${stake}`).emit('gameState', await engine.getGameState());
    }

    async handleNumberCalled(stake, engine, gameId, number) {
        if (String(engine.currentGameId) !== String(gameId)) return;
        const game = await Game.findById(gameId);
        if (!game || game.status !== 'active') return;

        const botCards = game.cards.filter(c =>
            c.ownerId.startsWith('bot_') &&
            c.numbers.includes(number) &&
            !c.markedNumbers.includes(number)
        );

        for (const card of botCards) {
            const delay = randomDelayMs(...BOT_MARK_DELAY_MS);
            setTimeout(() => {
                this.markAndMaybeClaim(engine, gameId, card.ownerId, card.cardId, number).catch(err =>
                    console.error(`[BotManager] mark error for ${card.ownerId}:`, err.message)
                );
            }, delay);
        }
    }

    async markAndMaybeClaim(engine, gameId, botId, cardId, number) {
        if (String(engine.currentGameId) !== String(gameId)) return;
        const game = await Game.findById(gameId);
        if (!game || game.status !== 'active') return;
        if (!game.drawnNumbers.includes(number)) return;

        const updated = await Game.findOneAndUpdate(
            { _id: gameId },
            { $addToSet: { 'cards.$[c].markedNumbers': number } },
            { arrayFilters: [{ 'c.ownerId': botId, 'c.numbers': number }], returnDocument: 'after' }
        );
        if (!updated) return;

        const card = updated.cards.find(c => c.cardId === cardId && c.ownerId === botId);
        if (!card) return;

        // Anti-stalling rule applies to bots too — same fullCheckWin/window
        // functions real players go through (engine.js).
        await engine.openWinWindowIfEligible(gameId, cardId, botId);
        if (!engine.fullCheckWin(card.numbers, card.markedNumbers, card.extraLinesRequired || 0)) return;

        setTimeout(() => {
            engine.claimBingoCorrect(gameId, cardId, botId).catch(err =>
                console.error(`[BotManager] claim error for ${botId}:`, err.message)
            );
        }, randomDelayMs(...BOT_CLAIM_DELAY_MS));
    }
}

function initBotManager(io, engines) {
    return new BotManager(io, engines);
}

module.exports = { initBotManager };
