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

// One robot per complete block of this many robots buys more than one card
// (rounded down, never fewer than 1): 10 bots -> 1, 20 -> 2, 30 -> 3.
const BOTS_PER_MULTI_CARD_BOT = 10;
// Most cards any robot may hold in one round
const MAX_BOT_CARDS = 3;
// When a bot gets multiple cards, minimum number of cards
const MIN_MULTI_CARDS = 2;

// Every room has 500 cards
function cardRangeForStake() {
    return 500;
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

// Random order copy — so each round different robots join, in a mixed order
function shuffled(list) {
    const arr = [...list];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function randomDelayMs(minMs, maxMs) {
    return minMs + Math.floor(Math.random() * (maxMs - minMs));
}

const normName = (n) => String(n || '').trim().toLowerCase();

// Pool changes (naming, creating, trimming) run one at a time. Two rooms
// starting their countdown together would otherwise both pick "the free name"
// at once and hand out the same one.
let poolLock = Promise.resolve();
function withPoolLock(fn) {
    const run = poolLock.then(() => fn());
    poolLock = run.catch(() => {});
    return run;
}

// Picks a roster name no other robot uses (across ALL rooms) and reserves it
// in `usedNames`. Once the roster runs out, it makes a unique variant like
// "Abebe K. 42" so every robot still gets its own name.
async function pickUniqueBotName(usedNames) {
    const roster = (await BotName.find({ active: true })).map(n => n.name);
    const free = roster.filter(n => !usedNames.has(normName(n)));

    let name;
    if (free.length > 0) {
        name = free[Math.floor(Math.random() * free.length)];
    } else {
        const base = roster.length > 0 ? roster[Math.floor(Math.random() * roster.length)] : 'Player';
        for (let i = 0; i < 100 && !name; i++) {
            const candidate = `${base} ${crypto.randomInt(2, 100)}`;
            if (!usedNames.has(normName(candidate))) name = candidate;
        }
        while (!name || usedNames.has(normName(name))) {
            name = `Player${crypto.randomInt(1000, 99999)}`;
        }
    }

    usedNames.add(normName(name));
    return name;
}

// Renames robots that share a name (or have none) so every robot is unique.
async function dedupeBotNamesUnlocked() {
    const bots = await User.find({ isBot: true }).sort({ _id: 1 });
    const seen = new Set();
    const dupes = [];
    for (const b of bots) {
        if (!b.username || seen.has(normName(b.username))) dupes.push(b);
        else seen.add(normName(b.username));
    }
    for (const b of dupes) {
        b.username = await pickUniqueBotName(seen);
        await b.save();
    }
    return dupes.length;
}

function dedupeBotNames() {
    return withPoolLock(dedupeBotNamesUnlocked);
}

// Creates missing robots for a room, each with its own unique name.
async function fillBotPoolUnlocked(stake, targetCount) {
    const bots = await User.find({ isBot: true, botStake: stake }).sort({ _id: 1 });
    const needed = targetCount - bots.length;
    if (needed <= 0) return bots;

    const all = await User.find({ isBot: true }).select('username');
    const used = new Set(all.map(b => normName(b.username)));

    for (let i = 0; i < needed; i++) {
        const username = await pickUniqueBotName(used);
        const telegramId = `bot_${crypto.randomBytes(6).toString('hex')}`;
        const bot = await User.create({ telegramId, username, isBot: true, botStake: stake, balance: 0 });
        bots.push(bot);
    }
    return bots;
}

// Bot pools are dedicated per stake room and persisted (not recreated on
// every server restart) by looking them up via botStake before creating
// new ones.
function ensureBotPool(stake, targetCount) {
    return withPoolLock(async () => {
        await dedupeBotNamesUnlocked();
        return fillBotPoolUnlocked(stake, targetCount);
    });
}

// Makes a room's robot accounts match its saved settings right away: exactly
// the configured count (same floor as the round logic), all uniquely named.
// Extra robots are removed, but never one holding a card in a round that has
// already started. Does nothing for a disabled room.
function syncBotPool(stake, engine) {
    return withPoolLock(async () => {
        await dedupeBotNamesUnlocked();

        const config = await BotRoomConfig.findOne({ stake });
        if (!config || !config.enabled || config.botCount <= 0) {
            return { created: 0, removed: 0 };
        }

        const target = Math.max(config.botCount, MIN_BOTS_PER_ROUND);
        const before = await User.countDocuments({ isBot: true, botStake: stake });
        const bots = await fillBotPoolUnlocked(stake, target);
        const created = Math.max(0, bots.length - before);

        let removed = 0;
        let excess = bots.length - target;
        if (excess > 0) {
            const game = engine && engine.currentGameId
                ? await Game.findById(engine.currentGameId).select('status cards.ownerId')
                : null;
            const started = game && game.status !== 'waiting' ? game : null;
            const busy = new Set(started ? started.cards.map(c => c.ownerId) : []);
            const inWaitingRound = game && game.status === 'waiting'
                ? new Set(game.cards.map(c => c.ownerId))
                : new Set();

            for (const b of [...bots].reverse()) {
                if (excess <= 0) break;
                if (busy.has(b.telegramId)) continue;
                if (inWaitingRound.has(b.telegramId)) await engine.removeBotCard(b.telegramId);
                await User.deleteOne({ telegramId: b.telegramId });
                excess--;
                removed++;
            }
        }

        return { created, removed };
    });
}

class BotManager {
    constructor(io, engines) {
        this.io = io;
        this.engines = engines;
        // stake -> Map<gameId, Set<botTelegramId>> already bought-in this round
        this.seededByStake = new Map();
        // stake -> Map<gameId, Set<botTelegramId>> chosen to buy multiple cards.
        // Kept per game, not per countdown, so a restart tops the set up instead
        // of drawing a fresh one over quota.
        this.multiCardByStake = new Map();
        for (const stakeKey of Object.keys(engines)) {
            const stake = Number(stakeKey);
            this.seededByStake.set(stake, new Map());
            this.multiCardByStake.set(stake, new Map());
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
            this.multiCardByStake.get(stake)?.delete(String(gameId));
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
        const candidates = shuffled(bots.filter(b => !seededSet.has(b.telegramId)))
            .slice(0, targetCount - seededSet.size);

        // Multi-card quota scales with the room's robot count: one multi-card
        // robot per complete block of BOTS_PER_MULTI_CARD_BOT, rounded down,
        // always >= 1. Counted off targetCount (the room's configured robot
        // population) rather than candidates.length, which is only however many
        // still need seeding in this pass and shrinks on a countdown restart.
        const multiMap = this.multiCardByStake.get(stake);
        let multiCardBotIds = multiMap.get(String(gameId));
        if (!multiCardBotIds) {
            multiCardBotIds = new Set();
            multiMap.set(String(gameId), multiCardBotIds);
        }
        const multiQuota = Math.max(1, Math.floor(targetCount / BOTS_PER_MULTI_CARD_BOT));
        const extraMultiNeeded = Math.min(
            Math.max(0, multiQuota - multiCardBotIds.size),
            candidates.length
        );
        // `candidates` is already shuffled above, so its first N are a uniform
        // random distinct subset — no second shuffle, no duplicate picks.
        for (const bot of candidates.slice(0, extraMultiNeeded)) {
            multiCardBotIds.add(bot.telegramId);
        }

        // Staggered, human-like buy-in timing across the countdown window
        for (let i = 0; i < candidates.length; i++) {
            const bot = candidates[i];
            const isMultiCardBot = multiCardBotIds.has(bot.telegramId);
            const delay = randomDelayMs(2000, (FORCE_FILL_AT_SECONDS - 2) * 1000);
            setTimeout(() => {
                this.buyCardsForBot(stake, engine, gameId, bot.telegramId, config, seededSet, isMultiCardBot).catch(err =>
                    console.error(`[BotManager] buy-in error for ${bot.telegramId}:`, err.message)
                );
            }, delay);
        }

        // Guaranteed fill so the countdown never has to restart for lack of players
        setTimeout(() => {
            this.forceFill(stake, engine, gameId, targetCount, config, seededSet, multiCardBotIds).catch(err =>
                console.error(`[BotManager] force-fill error (stake ${stake}):`, err.message)
            );
        }, FORCE_FILL_AT_SECONDS * 1000);
    }

    async forceFill(stake, engine, gameId, targetCount, config, seededSet, multiCardBotIds) {
        if (String(engine.currentGameId) !== String(gameId) || engine.state !== 'COUNTDOWN') return;
        if (seededSet.size >= targetCount) return;

        const bots = await ensureBotPool(stake, targetCount);
        const remaining = shuffled(bots.filter(b => !seededSet.has(b.telegramId)))
            .slice(0, targetCount - seededSet.size);
        for (const bot of remaining) {
            const isMultiCardBot = multiCardBotIds.has(bot.telegramId);
            await this.buyCardsForBot(stake, engine, gameId, bot.telegramId, config, seededSet, isMultiCardBot);
        }
    }

    async buyCardsForBot(stake, engine, gameId, botId, config, seededSet, isMultiCardBot = false) {
        // Defensive re-checks — the round may have moved on since this was scheduled
        if (String(engine.currentGameId) !== String(gameId) || engine.state !== 'COUNTDOWN') return;
        if (seededSet.has(botId)) return;

        const game = await Game.findById(gameId);
        if (!game || game.status !== 'waiting') return;
        if (game.cards.some(c => c.ownerId === botId)) {
            seededSet.add(botId); // already bought (race with an earlier timer) — just record it
            return;
        }

        // The round's multi-card robots take 2-3 cards; every other robot takes exactly 1
        const cardCount = isMultiCardBot 
            ? MIN_MULTI_CARDS + Math.floor(Math.random() * (MAX_BOT_CARDS - MIN_MULTI_CARDS + 1))
            : 1;
        
        // Skip cards already bought AND cards a player has selected but not yet
        // paid for (those only live in the engine's softLocks, not the game doc).
        const takenIds = [...game.cards.map(c => c.cardId), ...engine.softLocks.keys()];
        const cardIds = pickFreeCardIds(cardRangeForStake(stake), cardCount, takenIds);
        if (cardIds.length === 0) {
            console.warn(`[BotManager] ${stake} birr room is full (${cardRangeForStake(stake)} cards) — bot ${botId} sits this round out`);
            return;
        }

        // Hold the picked cards (same tick as the pick, so nothing can slip in
        // between) while the robot pays, so a player can't select one mid-purchase.
        for (const cardId of cardIds) engine.softLocks.set(cardId, { userId: botId, timeout: null });
        try {
            await this.purchaseBotCards(stake, engine, gameId, botId, config, seededSet, game, cardIds);
        } finally {
            for (const cardId of cardIds) {
                if (engine.softLocks.get(cardId)?.userId === botId) engine.softLocks.delete(cardId);
            }
        }
    }

    async purchaseBotCards(stake, engine, gameId, botId, config, seededSet, game, cardIds) {
        const totalCost = game.stakePerCard * cardIds.length;

        let bot = await User.findOne({ telegramId: botId });
        if (!bot) return;
        if ((bot.balance || 0) < totalCost) {
            // Always top up at least enough to cover the card — a top-up amount
            // set lower than a pricier room's card would otherwise leave every
            // robot there unable to buy in.
            const shortfall = totalCost - (bot.balance || 0);
            await walletService.topUpBotBalance(botId, Math.max(config.topUpAmount || 0, shortfall));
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

        // Anti-stalling rule applies to bots too — same fullCheckWin and
        // claim path real players go through (engine.js).
        if (!engine.fullCheckWin(card.numbers, card.markedNumbers, card.extraLinesRequired || 0)) return;

        setTimeout(() => {
            engine.claimBingoCorrect(gameId, cardId, botId).catch(err =>
                console.error(`[BotManager] claim error for ${botId}:`, err.message)
            );
        }, randomDelayMs(...BOT_CLAIM_DELAY_MS));
    }
}

function initBotManager(io, engines) {
    const manager = new BotManager(io, engines);

    // On every start: give any robots that share a name their own, and top
    // each enabled room up to its configured count so the accounts list
    // matches the settings without waiting for a round to begin.
    (async () => {
        const renamed = await dedupeBotNames();
        if (renamed > 0) console.log(`[BotManager] renamed ${renamed} robot(s) with duplicate names`);

        const configs = await BotRoomConfig.find({ enabled: true, botCount: { $gt: 0 } });
        for (const c of configs) {
            await ensureBotPool(c.stake, Math.max(c.botCount, MIN_BOTS_PER_ROUND));
        }
    })().catch(err => console.error('[BotManager] startup pool sync error:', err.message));

    return manager;
}

module.exports = { initBotManager, syncBotPool, dedupeBotNames };
