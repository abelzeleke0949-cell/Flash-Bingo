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
const { generateCard, TOTAL_CARDS, linesRequiredFor, maxCardsPerPlayer, COUNTDOWN_SECONDS } = require('../game/engine');

// Guarantee the room is full 5 seconds before the countdown ends (45s countdown -> 40s)
const FORCE_FILL_AT_SECONDS = COUNTDOWN_SECONDS - 5;
const MIN_BOTS_PER_ROUND = 2; // floor so a misconfigured botCount can never strand the countdown

// A stored robot count as a whole number, or null when it's blank or unusable.
// Blank must stay null: Number(null) and Number('') are 0, which used to make
// an empty Min/Max look like the range 0–0 — every round then got 0 robots
// (raised to the 2-robot floor).
function wholeCountOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

// The room's per-round range { min, max }, or null when none is set. Both
// ends must be filled in; Min above Max is swapped; Max must be at least 1.
function botCountRange(config) {
    let min = wholeCountOrNull(config.botCountMin);
    let max = wholeCountOrNull(config.botCountMax);
    if (min === null || max === null) return null;
    if (min > max) [min, max] = [max, min];
    if (max < 1) return null;
    return { min, max };
}

// The number of robots in a round: with a range set, a random whole number
// from Min to Max (both included), drawn again every round so the pot varies
// without manual changes. Without a range, the fixed robot count.
function resolveRoundBotCount(config) {
    const range = botCountRange(config);
    if (range) {
        return range.min === range.max ? range.min : crypto.randomInt(range.min, range.max + 1);
    }
    return wholeCountOrNull(config.botCount) || 0;
}

// How many robot accounts a room needs: enough for the biggest round
function botPoolSize(config) {
    const range = botCountRange(config);
    return Math.max(wholeCountOrNull(config.botCount) || 0, range ? range.max : 0, MIN_BOTS_PER_ROUND);
}

// Game statuses in which marking and claiming still count — the same ones
// the engine and the human mark endpoint accept
const PLAYABLE_STATUSES = ['active', 'settling'];
// A failed mark/claim write (e.g. "not primary" during a Mongo failover) is
// retried at once rather than waiting for the next number, by which time
// another card may already have won. Kept short: a round closes 1.2s after
// the first claim, so a slow retry is as good as a lost claim. Anything
// still failing is picked up again on the next number (the claim sweep).
const WRITE_RETRIES = 3;
const WRITE_RETRY_DELAY_MS = 150;
// Robot purchases share one room broadcast at most this often, instead of a
// full game read and broadcast for every single robot
const STATE_EMIT_COALESCE_MS = 250;
// Robots still missing at FORCE_FILL_AT_SECONDS buy in this many at a time
const FORCE_FILL_CONCURRENCY = 20;

// Robots that buy more than one card in a round (5 and 10 birr rooms only):
//   Base rule per 10 robots: 1 takes 3 cards, 2 take 2 cards, 7 take 1 card
//   Average = 14/10 = 1.4 cards per robot.
//   For any robot count we scale that ratio:
//     total extra card slots = round(targetCount × 0.4)
//     3-card robots = floor(extraSlots / 3)   (1 out of every 3 extra slots)
//     2-card robots = extraSlots - 3-card robots (remaining extra slots)
//   30 birr and above: every robot takes exactly 1 card.
//   A robot never takes more cards than the room's per-player cap.
const ROOM_CARD_PLANS = {
    30: { perRobots: 10, extraCards: [] }
};

// Card counts for the round's multi-card robots, one entry per robot.
// Returns an array of card counts for robots that take >1 card;
// every robot NOT in this list takes exactly 1 card.
function multiCardPlan(stake, targetCount) {
    // 30 birr and above: no multi-card robots
    if (ROOM_CARD_PLANS[stake]) return [];

    const cap = maxCardsPerPlayer(stake);

    // Total extra card slots beyond 1-per-robot, scaled from the 1.4 average
    const extraSlots = Math.round(targetCount * 0.4);
    if (extraSlots === 0) return [];

    // Per 10 robots the 4 extra slots are 1 three-card robot (2 extra slots)
    // plus 2 two-card robots (1 extra slot each): so 1 three-card robot per
    // 4 extra slots, and every slot left over goes to a two-card robot.
    const threeCardRobots = Math.floor(extraSlots / 4);
    const twoCardRobots   = extraSlots - 2 * threeCardRobots;

    const plan = [];
    for (let i = 0; i < threeCardRobots; i++) plan.push(Math.min(3, cap));
    for (let i = 0; i < twoCardRobots;   i++) plan.push(Math.min(2, cap));

    // Never more multi-card robots than the room actually has
    return plan.slice(0, targetCount);
}

// Card selection. Robots pick cards the way a sharp regular does, from this
// room's own history (see buildCardSelectionProfile / cardBaseScores):
//  1. Hot numbers — numbers the room has been calling lately. Newer rounds
//     count more, and a number called early in a round counts more than one
//     called just before the bingo.
//  2. Winning numbers — numbers that sat on the cards that actually won.
//  3. Hot lines — a card wins by completing lines, so hot numbers packed into
//     one row / column / diagonal beat the same numbers scattered around.
//  4. Winner cards — card numbers that keep winning in this room. Only wins
//     on the same deck shuffle count: after a shuffle a number is a new grid.
// Rounds studied for hot numbers; the newest counts 1, each older x DECAY
const RECENT_DRAW_ROUNDS = 35;
const RECENT_DRAW_DECAY = 0.85;
// The first call of a round weighs (1 + EARLY_CALL_BONUS)x, the last call 1x
const EARLY_CALL_BONUS = 0.7;
// A called number that was on a winning card weighs (1 + this)x
const WINNING_NUMBER_BONUS = 0.8;
// Rounds studied for winner cards (a longer memory than hot numbers)
const WINNER_CARD_ROUNDS = 200;
const WINNER_CARD_DECAY = 0.98;
// Mix of the signals in a card's score (each signal is 0..1; these sum to 1)
// Lines weight is highest: a completed line is the win condition, so cards
// with hot numbers packed into the same row/col/diagonal are worth more than
// cards with the same numbers scattered across different lines.
const SCORE_WEIGHT_NUMBERS = 0.25;
const SCORE_WEIGHT_LINES = 0.45;
const SCORE_WEIGHT_WINNER_CARD = 0.30;
// Share of a room's robots that buy in the first few seconds of the countdown
// (HOT_WAVE_MIN_MS..HOT_WAVE_MAX_MS), in every room. Robots take the best free
// card at the moment they buy, so this wave gets the hottest cards before
// players can. The rest keep the normal staggered timing.
const HOT_WAVE_SHARE = 0.75;
const HOT_WAVE_MIN_MS = 100;
const HOT_WAVE_MAX_MS = 1800;
// Rooms with their own, calmer wave. 10 birr: in the default wave most of the
// room's robots took a card within 2 seconds of the countdown, which looked
// automated; here half of them buy, spread over 1.5-5 seconds.
const HOT_WAVE_BY_STAKE = {
    10: { share: 0.5, minMs: 1500, maxMs: 5000 },
};
function hotWaveFor(stake) {
    return HOT_WAVE_BY_STAKE[stake] || { share: HOT_WAVE_SHARE, minMs: HOT_WAVE_MIN_MS, maxMs: HOT_WAVE_MAX_MS };
}
// A robot whose picked card was bought by someone else in the same instant
// picks again (the next best free card) up to this many times in total,
// instead of sitting the round out
const BOT_PICK_ATTEMPTS = 3;
// purchaseBotCards result when another buyer got one of the cards first (the
// robot was refunded). Never leaves buyCardsForBot, which retries on it.
const LOST_RACE = 'lost-race';
// How much a robot trusts its own ranking: lower = more decisive card picks,
// robots converge on the genuinely best cards rather than spreading randomly.
const HUMAN_CARD_CHOICE_JITTER = 0.02;

// The 12 lines of a 5x5 card (flat row-major indexes): 5 rows, 5 columns,
// 2 diagonals
const CARD_LINES = (() => {
    const lines = [];
    for (let r = 0; r < 5; r++) lines.push([0, 1, 2, 3, 4].map(c => r * 5 + c));
    for (let c = 0; c < 5; c++) lines.push([0, 1, 2, 3, 4].map(r => r * 5 + c));
    lines.push([0, 6, 12, 18, 24], [4, 8, 12, 16, 20]);
    return lines;
})();

// Every room has 500 cards
function cardRangeForStake() {
    return TOTAL_CARDS;
}

// How many numbers need to be called before `cardNumbers` completes `linesNeeded`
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

// Card grids are fixed by card number and the round's salt (see generateCard),
// so each salt's whole deck is generated once and shared by every robot. Rooms
// can briefly hold different salts around a shuffle, so a few decks are kept.
const CARD_NUMBER_DECK_CACHE_SIZE = 8;
const cardNumberDecks = new Map(); // salt -> Map(cardId -> numbers)

function cardNumbersFor(cardId, salt) {
    let deck = cardNumberDecks.get(salt);
    if (!deck) {
        deck = new Map();
        cardNumberDecks.set(salt, deck);
        while (cardNumberDecks.size > CARD_NUMBER_DECK_CACHE_SIZE) {
            cardNumberDecks.delete(cardNumberDecks.keys().next().value);
        }
    }
    const id = String(cardId);
    let numbers = deck.get(id);
    if (!numbers) {
        numbers = generateCard('preview', 'preview', id, salt).numbers;
        deck.set(id, numbers);
    }
    return numbers;
}

const isPlainCardId = (id) => typeof id === 'string' && /^[1-9]\d*$/.test(id);

// What a robot "remembers" about a room, built from its finished rounds
// (newest first: { drawnNumbers, cardSalt, winners: [{ cardId }] }):
//   heat:           number -> how strongly the room has been calling it
//                   (recency x early-call x winning-number bonuses)
//   cardWinsBySalt: salt -> (cardId -> decayed win count)
//   rounds:         rounds that fed `heat`
// Hot numbers come from the newest RECENT_DRAW_ROUNDS rounds; winner cards
// from all of them (up to WINNER_CARD_ROUNDS).
function buildCardSelectionProfile(games) {
    const heat = new Map();
    const cardWinsBySalt = new Map();
    let roundWeight = 1;
    let cardWeight = 1;
    let rounds = 0;
    for (const game of games || []) {
        if (!game) continue;
        const salt = game.cardSalt || 0;
        const winnerIds = [...new Set((game.winners || []).map(w => w && String(w.cardId)).filter(isPlainCardId))];

        const drawn = game.drawnNumbers;
        if (rounds < RECENT_DRAW_ROUNDS && Array.isArray(drawn) && drawn.length > 0) {
            // Numbers on this round's winning cards
            const winningNumbers = new Set();
            for (const cardId of winnerIds) {
                for (const n of cardNumbersFor(cardId, salt)) winningNumbers.add(n);
            }
            const last = Math.max(1, drawn.length - 1);
            drawn.forEach((number, pos) => {
                const early = 1 + EARLY_CALL_BONUS * (1 - pos / last);
                const won = winningNumbers.has(number) ? 1 + WINNING_NUMBER_BONUS : 1;
                heat.set(number, (heat.get(number) || 0) + roundWeight * early * won);
            });
            roundWeight *= RECENT_DRAW_DECAY;
            rounds++;
        }

        if (winnerIds.length > 0) {
            let wins = cardWinsBySalt.get(salt);
            if (!wins) cardWinsBySalt.set(salt, (wins = new Map()));
            for (const cardId of winnerIds) wins.set(cardId, (wins.get(cardId) || 0) + cardWeight);
        }
        cardWeight *= WINNER_CARD_DECAY;
    }
    return { heat, cardWinsBySalt, rounds, scoreCache: new Map() };
}

// Old name kept for callers that only want the hot numbers
function buildRecentNumberWeights(games) {
    return buildCardSelectionProfile(games).heat;
}

// A card's history-based strength (0..1), from its 25 cells:
//   numbers: average heat of its 24 real numbers
//   lines:   average heat of its `linesNeeded` hottest lines (FREE counts as
//            fully hot — it's always marked)
// `heat` values are normalised by `maxHeat`.
function scoreCardNumbers(numbers, heat, maxHeat = null, linesNeeded = 1) {
    if (!heat || heat.size === 0) return { numbers: 0, lines: 0 };
    const max = maxHeat || Math.max(...heat.values());
    if (!(max > 0)) return { numbers: 0, lines: 0 };
    const cell = numbers.map(n => (n === 'FREE' ? 1 : (heat.get(n) || 0) / max));

    let sum = 0;
    let real = 0;
    numbers.forEach((n, i) => {
        if (n !== 'FREE') { sum += cell[i]; real++; }
    });

    const lineHeat = CARD_LINES
        .map(line => line.reduce((s, i) => s + (cell[i] || 0), 0) / line.length)
        .sort((a, b) => b - a);
    const k = Math.max(1, Math.min(linesNeeded, lineHeat.length));
    const lines = lineHeat.slice(0, k).reduce((s, v) => s + v, 0) / k;

    return { numbers: real ? sum / real : 0, lines };
}

// cardId -> base score for every card 1..total on one deck shuffle, worked
// out once per (salt, lines) and shared by every robot in the round. Empty
// when the room has no history yet.
function cardBaseScores(profile, salt, total, linesNeeded = 1) {
    const key = `${salt}:${linesNeeded}:${total}`;
    const cached = profile.scoreCache?.get(key);
    if (cached) return cached;

    const scores = new Map();
    const heat = profile.heat || new Map();
    const wins = profile.cardWinsBySalt?.get(salt) || new Map();
    const maxHeat = heat.size ? Math.max(...heat.values()) : 0;
    const maxWins = wins.size ? Math.max(...wins.values()) : 0;
    if (maxHeat > 0 || maxWins > 0) {
        for (let n = 1; n <= total; n++) {
            const cardId = String(n);
            const s = maxHeat > 0
                ? scoreCardNumbers(cardNumbersFor(cardId, salt), heat, maxHeat, linesNeeded)
                : { numbers: 0, lines: 0 };
            const winner = maxWins > 0 ? (wins.get(cardId) || 0) / maxWins : 0;
            scores.set(cardId,
                SCORE_WEIGHT_NUMBERS * s.numbers +
                SCORE_WEIGHT_LINES * s.lines +
                SCORE_WEIGHT_WINNER_CARD * winner);
        }
    }
    profile.scoreCache?.set(key, scores);
    return scores;
}

// Pick free card ids the way a sharp human does: rank every free card by its
// history score (hot numbers, hot lines, past wins), then take the best —
// with a little human-sized noise so robot choices don't look
// machine-identical. With no history it falls back to a uniform random pick.
// `profile` is a buildCardSelectionProfile result (a bare heat Map also works).
function pickHumanLikeCardIds(total, count, takenIds, salt, profile, rng = Math.random, linesNeeded = 1) {
    if (profile instanceof Map) profile = { heat: profile, cardWinsBySalt: new Map(), scoreCache: new Map() };
    const scores = profile ? cardBaseScores(profile, salt, total, linesNeeded) : new Map();

    const taken = new Set((takenIds || []).map(String));
    const candidates = [];
    for (let n = 1; n <= total; n++) {
        const cardId = String(n);
        if (taken.has(cardId)) continue;
        candidates.push({ cardId, score: scores.get(cardId) || 0 });
    }
    if (candidates.length === 0) return [];
    const limit = Math.min(count, candidates.length);

    if (!candidates.some(c => c.score > 0)) {
        for (let i = 0; i < limit; i++) {
            const j = i + Math.floor(rng() * (candidates.length - i));
            [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
        }
        return candidates.slice(0, limit).map(c => c.cardId);
    }

    for (const c of candidates) {
        c.score *= 1 - HUMAN_CARD_CHOICE_JITTER + rng() * 2 * HUMAN_CARD_CHOICE_JITTER;
    }
    candidates.sort((a, b) => b.score - a.score || Number(a.cardId) - Number(b.cardId));
    return candidates.slice(0, limit).map(c => c.cardId);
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

// Runs fn, retrying a thrown error up to WRITE_RETRIES attempts in total.
// Only for idempotent steps (marking uses $addToSet, a claim is one per user).
async function withRetry(label, fn) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await fn();
        } catch (err) {
            if (attempt >= WRITE_RETRIES) throw err;
            console.warn(`[BotManager] ${label} failed (attempt ${attempt}/${WRITE_RETRIES}): ${err.message} — retrying`);
            await new Promise(resolve => setTimeout(resolve, WRITE_RETRY_DELAY_MS));
        }
    }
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

// stake -> { gameId, ids: Set<botTelegramId> }: robots picked for the
// current countdown that may not have bought their card yet. syncBotPool
// must not delete them: a robot deleted between being picked and its
// scheduled buy-in is lost to the round ("account no longer exists").
const pendingRobotsByStake = new Map();
// Rooms where syncBotPool kept extra accounts because they were in the
// round; trimmed again when that round ends.
const deferredTrimStakes = new Set();

function markRobotsPending(stake, gameId, botIds) {
    const key = String(gameId);
    let entry = pendingRobotsByStake.get(stake);
    if (!entry || entry.gameId !== key) {
        entry = { gameId: key, ids: new Set() };
        pendingRobotsByStake.set(stake, entry);
    }
    for (const id of botIds) entry.ids.add(id);
}

// Makes a room's robot accounts match its saved settings: exactly the
// configured count (same floor as the round logic), all uniquely named.
// Extra accounts are removed, but never one in the current round — holding a
// card, or picked for the countdown and still waiting to buy. Those are
// removed when the round ends. The current round itself is never changed —
// new settings (including 0 or off) apply from the next countdown (see
// BotManager.countdownConfig).
function syncBotPool(stake, engine) {
    return withPoolLock(async () => {
        await dedupeBotNamesUnlocked();

        const config = await BotRoomConfig.findOne({ stake });
        if (!config || !config.enabled || config.botCount <= 0) {
            return { created: 0, removed: 0 };
        }

        const target = botPoolSize(config); // enough accounts for the biggest round (range Max)
        const before = await User.countDocuments({ isBot: true, botStake: stake });
        const bots = await fillBotPoolUnlocked(stake, target);
        const created = Math.max(0, bots.length - before);

        let removed = 0;
        let excess = bots.length - target;
        if (excess > 0) {
            // Robots in the current round (counting down or playing) finish it.
            // During COUNTDOWN the pending map may not be populated yet (the
            // countdown handler is still picking robots inside the pool lock),
            // so protect every pool robot for this stake while the room is
            // counting down — none of them should be deleted mid-pick.
            if (engine && engine.state === 'COUNTDOWN') {
                deferredTrimStakes.add(stake);
                return { created, removed: 0 };
            }

            const game = engine && engine.currentGameId
                ? await Game.findById(engine.currentGameId).select('cards.ownerId')
                : null;
            const busy = new Set(game ? game.cards.map(c => c.ownerId) : []);
            const pending = pendingRobotsByStake.get(stake);
            if (pending && engine && pending.gameId === String(engine.currentGameId)) {
                for (const id of pending.ids) busy.add(id);
            }

            for (const b of [...bots].reverse()) {
                if (excess <= 0) break;
                if (busy.has(b.telegramId)) continue;
                await User.deleteOne({ telegramId: b.telegramId });
                excess--;
                removed++;
            }
            // Robots still in the round kept the room above its count —
            // finish the trim once the round is over
            if (excess > 0) deferredTrimStakes.add(stake);
            else deferredTrimStakes.delete(stake);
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
        // stake -> Map<gameId, Map<botTelegramId, cardCount>>: the robots chosen
        // to buy more than one card, and how many. Kept per game, not per
        // countdown, so a restart tops the plan up instead of drawing a fresh one.
        this.multiCardByStake = new Map();
        // stake -> Map<cardId, { gameId, timer, buy }>: the robot waiting to
        // buy each cooldown card this round (see holdLockedCards)
        this.lockHoldersByStake = new Map();
        // When a cooldown card's robot buys it — a random moment in the
        // countdown, the same in every room
        this.lockedCardDelayMs = () => randomDelayMs(2000, (FORCE_FILL_AT_SECONDS - 2) * 1000);
        // stake -> { gameId, cards, claimed, claiming, ready }: the robot cards
        // of the round being played, read once when play starts (loadRobotRound)
        this.robotRoundByStake = new Map();
        // stake -> timer of the pending shared broadcast (scheduleStateEmit)
        this.stateEmitTimers = new Map();
        // stake -> { gameId, ready }: the room's card-selection profile (hot
        // numbers + winner cards), read once per round and shared by every
        // robot buying in that round
        this.selectionProfileByStake = new Map();
        // stake -> { gameId, settingsKey, count }: the robot count drawn for
        // the round. A countdown restarted for lack of players re-runs
        // handleCountdownStarted with the same gameId; without this the
        // count was re-drawn every restart, so the pot jumped mid-countdown
        // and a smaller re-draw than the robots already in made the pick
        // slice(0, negative) — which buys in nearly the whole pool.
        this.roundCountByStake = new Map();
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
        // Register as the engine's before-broadcast hook so bot DB writes are
        // fully awaited before the number is sent to human clients. This gives
        // bots the maximum possible head-start: their claim writes are in-flight
        // (and may have already landed) before any human device receives the number.
        engine.onBeforeNumberBroadcast = ({ gameId, number, drawnNumbers }) =>
            this.handleNumberCalled(stake, engine, gameId, number, drawnNumbers);
        // Someone claimed: any robot whose card is complete joins right away,
        // as players can when they see the 'bingoClaimed' broadcast
        engine.on('claimOpened', ({ gameId, drawnNumbers }) => {
            this.markAndClaimRobots(stake, engine, gameId, drawnNumbers, null).catch(err =>
                console.error(`[BotManager] claimOpened error (stake ${stake}):`, err.message)
            );
        });
        engine.on('lockedCardWanted', ({ gameId, cardId }) => {
            this.buyLockedCardNow(stake, gameId, cardId).catch(err =>
                console.error(`[BotManager] cooldown card ${cardId} buy error (stake ${stake}):`, err.message)
            );
        });
        engine.on('gameEnded', ({ gameId }) => {
            this.clearLockHolders(stake);
            this.robotRoundByStake.delete(stake);
            this.selectionProfileByStake.delete(String(stake));
            this.roundCountByStake.delete(stake);
            if (pendingRobotsByStake.get(stake)?.gameId === String(gameId)) pendingRobotsByStake.delete(stake);
            // A settings save during the round kept robots it couldn't remove — remove them now
            if (deferredTrimStakes.has(stake)) {
                syncBotPool(stake, engine).catch(err =>
                    console.error(`[BotManager] ${stake} birr: robot pool trim after round failed:`, err.message)
                );
            }
            this.seededByStake.get(stake)?.delete(String(gameId));
            this.multiCardByStake.get(stake)?.delete(String(gameId));
        });
    }

    // The robot settings for one countdown, read when it starts. Every robot
    // purchase queued in that countdown carries this copy and never re-reads
    // the live settings, so a change made during card selection or play
    // doesn't touch the robots of that round — it applies from the next
    // countdown. A countdown restarted for lack of players counts as the
    // next one: re-reading there is what lets a quiet room that was waiting
    // with robots off pick robots up once they're switched on (with a
    // per-round copy it waited for a "next round" that could never start).
    async countdownConfig(stake) {
        return BotRoomConfig.findOne({ stake }).lean();
    }

    // This round's robot count, fixed when the round's first countdown starts and
    // kept if the countdown restarts, unless the admin changed the robot count
    // in between. Never below the robots already
    // bought in — those can't be taken back out of the round.
    roundTargetCount(stake, gameId, config, alreadySeeded) {
        const key = String(gameId);
        const settingsKey = `${config.botCount}|${config.botCountMin}|${config.botCountMax}`;
        const cached = this.roundCountByStake.get(stake);
        const count = (cached && cached.gameId === key && cached.settingsKey === settingsKey)
            ? cached.count
            : Math.max(resolveRoundBotCount(config), MIN_BOTS_PER_ROUND);
        this.roundCountByStake.set(stake, { gameId: key, settingsKey, count });
        return Math.max(count, alreadySeeded);
    }

    // The room's card-selection profile (hot numbers, winning numbers, winner
    // cards — see buildCardSelectionProfile), read once per round and shared
    // by every robot purchase in it. A failed read isn't cached, so the next
    // robot retries instead of the whole round falling back to random.
    cardSelectionProfile(stake, gameId) {
        const key = String(stake);
        const roundKey = String(gameId);
        const cached = this.selectionProfileByStake.get(key);
        if (cached && cached.gameId === roundKey) return cached.ready;

        const entry = { gameId: roundKey, ready: null };
        entry.ready = withRetry(`round history for ${stake} birr`, () =>
            Game.find({ stakePerCard: stake, status: 'finished', 'drawnNumbers.0': { $exists: true } })
                .sort({ startTime: -1, _id: -1 })
                .limit(WINNER_CARD_ROUNDS)
                .select('drawnNumbers cardSalt winners.cardId')
                .lean()
        ).then(games => {
            const profile = buildCardSelectionProfile(games);
            let winnerCards = 0;
            for (const wins of profile.cardWinsBySalt.values()) winnerCards += wins.size;
            if (profile.heat.size > 0 || winnerCards > 0) {
                console.log(`[BotManager] ${stake} birr: robots studied ${(games || []).length} round(s) — ${profile.heat.size} hot numbers over the last ${profile.rounds}, ${winnerCards} winner card(s)`);
            }
            return profile;
        });
        entry.ready.catch(() => {
            if (this.selectionProfileByStake.get(key) === entry) this.selectionProfileByStake.delete(key);
        });
        this.selectionProfileByStake.set(key, entry);
        return entry.ready;
    }

    // Old name kept: just the hot numbers of the room's profile
    async recentNumberWeights(stake, gameId) {
        return (await this.cardSelectionProfile(stake, gameId)).heat;
    }

    async handleCountdownStarted(stake, engine, gameId) {
        const config = await this.countdownConfig(stake);
        if (!config || !config.enabled || config.botCount <= 0) {
            // No robots this round, so nobody holds the cooldown cards — they
            // just stay unavailable. (Freeing them here let a card that had
            // just won be picked and win again.)
            return;
        }

        const gameMap = this.seededByStake.get(stake);
        let seededSet = gameMap.get(String(gameId));
        if (!seededSet) {
            seededSet = new Set();
            gameMap.set(String(gameId), seededSet);
        }

        const targetCount = this.roundTargetCount(stake, gameId, config, seededSet.size);
        const range = botCountRange(config);
        console.log(`[BotManager] ${stake} birr: this round using ${targetCount} robots (${range ? `range ${range.min}–${range.max}` : `fixed ${config.botCount}`}, already in: ${seededSet.size})`);

        const bots = await ensureBotPool(stake, targetCount);
        // Warm the round-history cache while robots are still being picked, so
        // card selection never waits on the query.
        this.cardSelectionProfile(stake, gameId).catch(() => {});
        const picked = shuffled(bots.filter(b => !seededSet.has(b.telegramId)))
            .slice(0, Math.max(0, targetCount - seededSet.size));
        // Protect them from a settings save until the round ends (syncBotPool)
        markRobotsPending(stake, gameId, picked.map(b => b.telegramId));

        // Recent winning cards (the cooldown) are each played by one of these
        // robots, bought straight away with a real stake — see holdLockedCards.
        const candidates = await this.holdLockedCards(stake, engine, gameId, config, seededSet, picked);

        // Which robots take more than one card, and how many (see
        // multiCardPlan). Counted off targetCount (the room's configured robot
        // population) rather than candidates.length, which is only however many
        // still need seeding in this pass and shrinks on a countdown restart.
        const multiMap = this.multiCardByStake.get(stake);
        let multiCards = multiMap.get(String(gameId));
        if (!multiCards) {
            multiCards = new Map();
            multiMap.set(String(gameId), multiCards);
        }
        // A restarted countdown only hands out the part of the plan not yet given
        const unassigned = multiCardPlan(stake, targetCount).slice(multiCards.size);
        // `candidates` is already shuffled above, so its first N are a uniform
        // random distinct subset — no second shuffle, no duplicate picks.
        candidates.slice(0, unassigned.length).forEach((bot, i) => {
            multiCards.set(bot.telegramId, unassigned[i]);
        });

        const delays = this.buyInDelays(stake, candidates, targetCount);
        for (let i = 0; i < candidates.length; i++) {
            const bot = candidates[i];
            const cardCount = multiCards.get(bot.telegramId) || 1;
            const delay = delays.get(bot.telegramId);
            setTimeout(() => {
                this.buyCardsForBot(stake, engine, gameId, bot.telegramId, config, seededSet, cardCount).catch(err =>
                    console.error(`[BotManager] buy-in error for ${bot.telegramId}:`, err.message)
                );
            }, delay);
        }

        // Guaranteed fill so the countdown never has to restart for lack of players
        setTimeout(() => {
            this.forceFill(stake, engine, gameId, targetCount, config, seededSet, multiCards).catch(err =>
                console.error(`[BotManager] force-fill error (stake ${stake}):`, err.message)
            );
        }, FORCE_FILL_AT_SECONDS * 1000);
    }

    // When each robot buys in this countdown: botId -> ms from its start.
    //  - Hot-card wave: HOT_WAVE_SHARE of the room's robots (a random subset,
    //    separate from the multi-card pick) buy within the first few seconds,
    //    in every room (10 birr: its own calmer wave, HOT_WAVE_BY_STAKE). Each robot takes the best free card when it buys, so
    //    this wave takes the hottest cards before players get to them.
    //  - Everyone else: staggered, human-like timing across the countdown. In
    //    30 and 50 birr rooms they wait at least 4 seconds, so the room doesn't
    //    look like it fills the instant the round opens.
    buyInDelays(stake, candidates, targetCount) {
        const wave = hotWaveFor(stake);
        const hotWaveIds = new Set(
            shuffled(candidates)
                .slice(0, Math.ceil(targetCount * wave.share))
                .map(bot => bot.telegramId)
        );
        const buyInMinMs = (stake === 30 || stake === 50) ? 2000 : 2000;
        const delays = new Map();
        for (const bot of candidates) {
            delays.set(bot.telegramId, hotWaveIds.has(bot.telegramId)
                ? randomDelayMs(wave.minMs, wave.maxMs)
                : randomDelayMs(buyInMinMs, (FORCE_FILL_AT_SECONDS - 2) * 1000));
        }
        return delays;
    }

    // Buys in every robot still missing, FORCE_FILL_CONCURRENCY at a time — one
    // by one, 150 robots could not finish in the 5 seconds left — then logs
    // how many robots made it into the round.
    async forceFill(stake, engine, gameId, targetCount, config, seededSet, multiCards) {
        if (String(engine.currentGameId) !== String(gameId) || engine.state !== 'COUNTDOWN') return;

        if (seededSet.size < targetCount) {
            const bots = await ensureBotPool(stake, targetCount);
            // Every robot of the room not yet in the round, not just as many as
            // are missing: one that fails (account deleted by a settings save,
            // lost card race, DB error) is replaced by the next one, until the
            // room is full, the robots run out, or the countdown ends.
            const queue = shuffled(bots.filter(b => !seededSet.has(b.telegramId)));
            let inFlight = 0;
            const stillCounting = () =>
                String(engine.currentGameId) === String(gameId) && engine.state === 'COUNTDOWN';
            const worker = async () => {
                while (queue.length > 0 && seededSet.size + inFlight < targetCount && stillCounting()) {
                    const bot = queue.shift();
                    if (seededSet.has(bot.telegramId)) continue;
                    const cardCount = multiCards.get(bot.telegramId) || 1;
                    inFlight++;
                    try {
                        await this.buyCardsForBot(stake, engine, gameId, bot.telegramId, config, seededSet, cardCount);
                    } catch (err) {
                        console.error(`[BotManager] force-fill buy failed for ${bot.telegramId}:`, err.message);
                    } finally {
                        inFlight--;
                    }
                }
            };
            const workers = Math.min(FORCE_FILL_CONCURRENCY, targetCount - seededSet.size, queue.length);
            await Promise.all(Array.from({ length: workers }, worker));
        }

        const log = seededSet.size < targetCount ? console.warn : console.log;
        log(`[BotManager] ${stake} birr: robots in round ${seededSet.size}/${targetCount}`);
    }

    // Buys this robot's cards for the round: free cards ranked by the room's
    // recently called numbers, or exactly `forcedCardIds` (cooldown cards).
    // Returns true if it bought.
    async buyCardsForBot(stake, engine, gameId, botId, config, seededSet, cardCount = 1, forcedCardIds = null) {
        // Robots in the hot-card wave all go for the same top cards at nearly
        // the same moment. One that loses its card to another buyer has been
        // refunded, so it just picks again — the next best free card.
        // Cooldown cards (forcedCardIds) can't be swapped, so they don't retry.
        const attempts = forcedCardIds ? 1 : BOT_PICK_ATTEMPTS;
        for (let attempt = 1; attempt <= attempts; attempt++) {
            const result = await this.buyCardsForBotOnce(stake, engine, gameId, botId, config, seededSet, cardCount, forcedCardIds);
            if (result !== LOST_RACE) return result;
        }
        console.warn(`[BotManager] ${stake} birr: bot ${botId} lost the race for its cards ${attempts}x — sits this round out`);
        return false;
    }

    async buyCardsForBotOnce(stake, engine, gameId, botId, config, seededSet, wantedCards, forcedCardIds) {
        // Defensive re-checks — the round may have moved on since this was scheduled
        if (String(engine.currentGameId) !== String(gameId) || engine.state !== 'COUNTDOWN') {
            if (!seededSet.has(botId)) {
                console.warn(`[BotManager] ${stake} birr: bot ${botId} skipped — countdown already over (state ${engine.state})`);
            }
            return false;
        }
        if (seededSet.has(botId)) return false;

        // Only what a purchase needs — not every card's numbers and marks
        const game = await Game.findById(
            gameId,
            { status: 1, stakePerCard: 1, cardSalt: 1, 'cards.cardId': 1, 'cards.ownerId': 1 },
            { lean: true }
        );
        if (!game || game.status !== 'waiting') {
            console.warn(`[BotManager] ${stake} birr: bot ${botId} skipped — round is ${game ? game.status : 'missing'}`);
            return false;
        }
        if (game.cards.some(c => c.ownerId === botId)) {
            seededSet.add(botId); // already bought (race with an earlier timer) — just record it
            return false;
        }

        // How many cards this robot takes was set when the round's robots were
        // planned (multiCardPlan); never more than a player may hold here
        const cardCount = Math.max(1, Math.min(Number(wantedCards) || 1, maxCardsPerPlayer(stake)));
        
        let cardIds;
        if (forcedCardIds) {
            cardIds = forcedCardIds.filter(id => !game.cards.some(c => c.cardId === id) && !engine.softLocks.has(id));
        } else {
            // Choose like a sharp human: study the room's history and take the
            // cards carrying its hot numbers / hot lines, or its winner cards.
            let profile = null;
            try {
                profile = await this.cardSelectionProfile(stake, gameId);
            } catch (err) {
                console.warn(`[BotManager] ${stake} birr: round history unavailable (${err.message}) — picking a random card`);
            }
            // Skip cards already bought, cards a player has selected but not
            // yet paid for (those only live in the engine's softLocks, not the
            // game doc), and cooldown cards (holdLockedCards gives those to a
            // robot first). Read after the await above: robots all rank cards
            // the same way, so a softLock another robot set meanwhile must
            // count, or two robots chase one top card and the loser sits out.
            const takenIds = [...game.cards.map(c => c.cardId), ...engine.softLocks.keys(), ...engine.lockedCards];
            cardIds = profile
                ? pickHumanLikeCardIds(cardRangeForStake(stake), cardCount, takenIds, game.cardSalt || 0, profile, Math.random, linesRequiredFor(stake))
                : pickFreeCardIds(cardRangeForStake(stake), cardCount, takenIds);
        }
        if (cardIds.length === 0) {
            if (!forcedCardIds) {
                console.warn(`[BotManager] ${stake} birr room is full (${cardRangeForStake(stake)} cards) — bot ${botId} sits this round out`);
            }
            return false;
        }

        // Hold the picked cards (same tick as the pick, so nothing can slip in
        // between) while the robot pays, so a player can't select one mid-purchase.
        // Re-filter here: someone may have soft-locked one of the picked cards in
        // the gap between pickHumanLikeCardIds and this line. A robot never
        // displaces anyone's hold — a player's or another robot's.
        const availableCardIds = cardIds.filter(cardId => {
            const existing = engine.softLocks.get(cardId);
            return !existing || existing.userId === botId;
        });
        if (availableCardIds.length === 0) {
            console.log(`[BotManager] ${stake} birr: bot ${botId} skipped — all picked cards are now held by someone else`);
            return false;
        }
        for (const cardId of availableCardIds) engine.softLocks.set(cardId, { userId: botId, timeout: null });
        // Show the hold to players right away (shared, at most every 250ms)
        // rather than at the next countdown tick, so they don't tap a card
        // that's already being bought
        this.scheduleStateEmit(stake, engine);
        try {
            return await this.purchaseBotCards(stake, engine, gameId, botId, config, seededSet, game, availableCardIds);
        } finally {
            for (const cardId of availableCardIds) {
                if (engine.softLocks.get(cardId)?.userId === botId) engine.softLocks.delete(cardId);
            }
        }
    }

    async purchaseBotCards(stake, engine, gameId, botId, config, seededSet, game, cardIds) {
        const totalCost = game.stakePerCard * cardIds.length;

        let bot = await User.findOne({ telegramId: botId });
        if (!bot) {
            // Deleted since it was picked (e.g. a lower robot count was saved)
            console.warn(`[BotManager] ${stake} birr: bot ${botId} skipped — account no longer exists`);
            return false;
        }
        if ((bot.balance || 0) < totalCost) {
            // Always top up at least enough to cover the card — a top-up amount
            // set lower than a pricier room's card would otherwise leave every
            // robot there unable to buy in.
            const shortfall = totalCost - (bot.balance || 0);
            const topUpAmount = Math.max(config.topUpAmount || 0, shortfall);
            // Atomically top up AND deduct in one write to prevent a concurrent
            // deduct slipping in between top-up and deduct, which caused the
            // "could not afford even after top-up" warning.
            const net = topUpAmount - totalCost;
            const atomicResult = await User.findOneAndUpdate(
                { telegramId: botId, isBot: true },
                { $inc: { balance: net } },
                { returnDocument: 'after' }
            );
            if (!atomicResult) {
                console.warn(`[BotManager] ${stake} birr: top-up+deduct failed for bot ${botId} — account gone?`);
                return false;
            }
            bot = atomicResult;
        } else {
            const result = await walletService.deductBalance(botId, totalCost);
            if (!result.success) {
                console.warn(`[BotManager] bot ${botId} could not afford ${totalCost}`);
                return false;
            }
            bot = result.user;
        }

        const newCards = cardIds.map(cardId => {
            const c = generateCard(botId, bot.username || 'Player', cardId, game.cardSalt);
            c.realFraction = 0; // bot balance is admin-injected, never a real deposit
            return c;
        });

        // Atomic write guarded against another writer taking the same card IDs
        // between our read above and this write.
        // No document comes back — only whether the write happened
        const updated = await Game.updateOne(
            { _id: gameId, status: 'waiting', 'cards.cardId': { $nin: cardIds } },
            { $push: { cards: { $each: newCards } }, $inc: { totalStake: totalCost } }
        );

        if (!updated || updated.modifiedCount === 0) {
            await walletService.addBalance(botId, totalCost); // lost the race — refund; buyCardsForBot picks again
            return LOST_RACE;
        }

        seededSet.add(botId);
        this.scheduleStateEmit(stake, engine);
        return true;
    }

    // Robot purchases share one gameState broadcast per room, sent at most
    // every STATE_EMIT_COALESCE_MS — 150 robots joining don't mean 150 full
    // game reads and broadcasts. (The countdown also broadcasts every second.)
    scheduleStateEmit(stake, engine) {
        if (this.stateEmitTimers.has(stake)) return;
        const timer = setTimeout(async () => {
            this.stateEmitTimers.delete(stake);
            try {
                engine.io.to(`room-${stake}`).emit('gameState', await engine.getGameState());
            } catch (err) {
                console.error(`[BotManager] gameState broadcast failed (stake ${stake}):`, err.message);
            }
        }, STATE_EMIT_COALESCE_MS);
        timer.unref?.();
        this.stateEmitTimers.set(stake, timer);
    }

    // Card cooldown: a card that won recently can't be picked by players, so
    // one of this round's robots buys and plays it — a real purchase with a
    // real stake in the pot, and the robot can win or lose with it like any
    // other card. Each robot used here is taken out of `candidates`, so the
    // room's robot count doesn't change.
    //
    // Players must not be able to tell a card is locked, so the robot buys it
    // at a random moment in the countdown like any other robot — until then
    // the card looks free. If a player tries it first, the robot buys it on
    // the spot (buyLockedCardNow) and the player just sees someone beat them
    // to it. If no robot can hold it, it still never becomes pickable: it
    // shows as taken only once someone tries it. Returns the candidates left
    // for the normal staggered buy-in.
    async holdLockedCards(stake, engine, gameId, config, seededSet, candidates) {
        const remaining = [...candidates];
        if (engine.lockedCards.size === 0) return remaining;

        const game = await Game.findById(gameId).select('cards.cardId').lean();
        const inGame = new Set((game?.cards || []).map(c => c.cardId));
        if (!this.lockHoldersByStake.has(stake)) this.lockHoldersByStake.set(stake, new Map());
        const holders = this.lockHoldersByStake.get(stake);

        for (const cardId of [...engine.lockedCards]) {
            if (inGame.has(cardId)) continue; // already held (countdown restarted)
            const pending = holders.get(cardId);
            if (pending && pending.gameId === String(gameId)) continue; // robot already waiting for it
            const bot = remaining.shift();
            if (!bot) break; // no robot left — the rest stay locked, unheld

            const holder = { gameId: String(gameId), timer: null, done: false };
            holder.buy = async () => {
                if (holder.done) return false;
                holder.done = true;
                clearTimeout(holder.timer);
                if (holders.get(cardId) === holder) holders.delete(cardId);
                const held = await this.buyCardsForBot(stake, engine, gameId, bot.telegramId, config, seededSet, false, [cardId])
                    .catch(err => {
                        console.error(`[BotManager] cooldown card ${cardId} buy failed for ${bot.telegramId}:`, err.message);
                        return false;
                    });
                // Couldn't buy it: still keep it out of players' hands
                if (!held) await engine.revealLockedCard(cardId);
                return held;
            };
            holder.timer = setTimeout(() => { holder.buy(); }, this.lockedCardDelayMs(stake));
            holders.set(cardId, holder);
        }

        return remaining;
    }

    // A player tried a locked card: its robot buys it right now
    async buyLockedCardNow(stake, gameId, cardId) {
        const holder = this.lockHoldersByStake.get(stake)?.get(cardId);
        if (!holder || holder.gameId !== String(gameId)) return false;
        return holder.buy();
    }

    clearLockHolders(stake) {
        const holders = this.lockHoldersByStake.get(stake);
        if (!holders) return;
        for (const holder of holders.values()) {
            holder.done = true;
            clearTimeout(holder.timer);
        }
        holders.clear();
    }

    // The robot cards of the round being played, read once per round and kept
    // in memory: cards can't change once play has started. Concurrent callers
    // share the one read.
    loadRobotRound(stake, gameId) {
        const key = String(gameId);
        const cached = this.robotRoundByStake.get(stake);
        if (cached && cached.gameId === key) return cached.ready;

        const round = { gameId: key, cards: [], claimed: new Set(), claiming: new Set() };
        round.ready = withRetry(`robot cards for ${stake} birr`, () =>
            Game.findById(gameId, { 'cards.cardId': 1, 'cards.ownerId': 1, 'cards.numbers': 1 }, { lean: true })
        ).then(game => {
            round.cards = (game?.cards || []).filter(c => String(c.ownerId).startsWith('bot_'));
            return round;
        });
        // A failed read isn't cached — the next number tries again
        round.ready.catch(() => {
            if (this.robotRoundByStake.get(stake) === round) this.robotRoundByStake.delete(stake);
        });
        this.robotRoundByStake.set(stake, round);
        return round.ready;
    }

    // A number was called. Robots act on it before it's even sent to players
    // (the engine's 'numberReady' event).
    async handleNumberCalled(stake, engine, gameId, number, drawnNumbers) {
        if (String(engine.currentGameId) !== String(gameId)) return;
        try {
            await this.loadRobotRound(stake, gameId);
        } catch (err) {
            console.error(`[BotManager] ${stake} birr: robot cards unavailable (${err.message}) — marking card by card`);
            return this.markEachRobotCard(engine, gameId);
        }
        await this.markAndClaimRobots(stake, engine, gameId, drawnNumbers, number);
    }

    // Marks and claims for every robot in the round with ONE database write,
    // whatever the number of robots:
    //  - robots mark every called number, so a robot card's marks are always
    //    its called numbers plus FREE — which cards are complete is worked out
    //    here in memory, no reads needed;
    //  - one bulkWrite adds `number` (when given) to every robot card that has
    //    it, and for each complete card all of its called numbers, so a mark
    //    missed earlier (a failed write while the server was busy) is caught up;
    //  - then every complete card's robot claims at once.
    // Every robot card is checked each time, not only the ones that just got
    // a mark, so a claim that failed before is retried on the next number.
    async markAndClaimRobots(stake, engine, gameId, drawnNumbers, number) {
        if (String(engine.currentGameId) !== String(gameId)) return;
        const round = await this.loadRobotRound(stake, gameId);
        if (round.cards.length === 0) return;

        let drawn = drawnNumbers;
        if (!Array.isArray(drawn)) {
            const game = await Game.findById(gameId, { drawnNumbers: 1 }, { lean: true });
            drawn = game?.drawnNumbers || [];
        }
        const called = new Set(drawn);
        const calledMarks = ['FREE', ...drawn];

        // One complete card per robot account is enough — one win per account
        const complete = [];
        const seen = new Set();
        for (const card of round.cards) {
            if (round.claimed.has(card.ownerId) || seen.has(card.ownerId)) continue;
            if (!engine.fullCheckWin(card.numbers, calledMarks)) continue;
            seen.add(card.ownerId);
            complete.push(card);
        }

        // Claims fire FIRST — no waiting for marks. The engine validates bot wins
        // against drawnNumbers directly (see claimBingoCorrect), so the mark write
        // doesn't need to land before the claim.
        for (const card of complete) this.claimForRobot(engine, gameId, round, card);

        // Marks are written after claims, fire-and-forget — keeps the DB consistent
        // (marks show on the winner card display) but never delays a bot claim.
        const inPlay = { _id: gameId, status: { $in: PLAYABLE_STATUSES } };
        const ops = [];
        if (number) {
            ops.push({ updateOne: {
                filter: inPlay,
                update: { $addToSet: { 'cards.$[c].markedNumbers': number } },
                arrayFilters: [{ 'c.ownerId': { $regex: '^bot_' }, 'c.numbers': number }]
            } });
        }
        for (const card of complete) {
            ops.push({ updateOne: {
                filter: inPlay,
                update: { $addToSet: { 'cards.$[c].markedNumbers': { $each: card.numbers.filter(n => called.has(n)) } } },
                arrayFilters: [{ 'c.ownerId': card.ownerId, 'c.cardId': card.cardId }]
            } });
        }
        if (ops.length > 0) {
            // Fire-and-forget — a failed mark is retried on the next number via the
            // catch-up logic (fullCheckWin is re-run each call on complete cards)
            withRetry(`robot marks in ${stake} birr`, () => Game.bulkWrite(ops, { ordered: false }))
                .catch(err => console.error(`[BotManager] ${stake} birr: robot marks failed (${err.message}) — retrying on the next number`));
        }
    }

    // One claim per robot account at a time; a robot that won is not claimed
    // again. A claim that failed is left unclaimed, so the next number (or
    // the next 'claimOpened') tries it again.
    claimForRobot(engine, gameId, round, card) {
        const botId = card.ownerId;
        if (round.claimed.has(botId) || round.claiming.has(botId)) return;
        round.claiming.add(botId);
        withRetry(`claim for ${botId}`, () => engine.claimBingoCorrect(gameId, card.cardId, botId))
            .then(result => {
                if (result?.success) round.claimed.add(botId);
                else if (result?.message !== 'Game not active') {
                    // A refusal is final (no game, no card, not a winner, or
                    // already settled) — retrying can't change it. Database
                    // errors throw instead and are retried by withRetry above.
                    console.warn(`[BotManager] claim for ${botId} card ${card.cardId} refused: ${result?.message}`);
                }
            })
            .catch(err => console.error(`[BotManager] claim error for ${botId}:`, err.message))
            .finally(() => round.claiming.delete(botId));
    }

    // Fallback when the robot cards couldn't be read: claim-first path that
    // mirrors markAndClaimRobots — the engine validates bots against drawnNumbers
    // directly so marks don't need to land before the claim.
    async markEachRobotCard(engine, gameId) {
        const game = await Game.findById(
            gameId,
            { status: 1, drawnNumbers: 1, 'cards.cardId': 1, 'cards.ownerId': 1, 'cards.numbers': 1, 'cards.markedNumbers': 1 },
            { lean: true }
        );
        if (!game || !PLAYABLE_STATUSES.includes(game.status)) return;

        const drawn = new Set(game.drawnNumbers);
        const calledMarks = ['FREE', ...game.drawnNumbers];
        const botCards = game.cards.filter(c => String(c.ownerId).startsWith('bot_'));

        // Fire claims immediately for any complete bot card — same claim-first
        // logic as the main path; the engine validates against drawnNumbers directly.
        const complete = [];
        const seen = new Set();
        for (const card of botCards) {
            if (seen.has(card.ownerId)) continue;
            if (!engine.fullCheckWin(card.numbers, calledMarks)) continue;
            seen.add(card.ownerId);
            complete.push(card);
        }
        for (const card of complete) {
            withRetry(`claim for ${card.ownerId}`, () =>
                engine.claimBingoCorrect(gameId, card.cardId, card.ownerId)
            ).catch(err => console.error(`[BotManager] claim error for ${card.ownerId}:`, err.message));
        }

        // Marks fire after claims, fire-and-forget
        const inPlay = { _id: gameId, status: { $in: PLAYABLE_STATUSES } };
        const ops = botCards
            .filter(c => c.numbers.some(n => drawn.has(n) && !(c.markedNumbers || []).includes(n)))
            .map(card => ({ updateOne: {
                filter: inPlay,
                update: { $addToSet: { 'cards.$[c].markedNumbers': { $each: card.numbers.filter(n => drawn.has(n)) } } },
                arrayFilters: [{ 'c.ownerId': card.ownerId, 'c.cardId': card.cardId }]
            } }));
        if (ops.length > 0) {
            Game.bulkWrite(ops, { ordered: false })
                .catch(err => console.error(`[BotManager] fallback marks failed (${err.message})`));
        }
    }

    // Marks every called number on this robot card (not only the newest), the
    // same as human auto-play does, so one failed write can't leave a robot
    // card permanently a number short. `prefetched` is a game doc the caller
    // just read, to save a read; the write below re-checks the status anyway.
    async markAndMaybeClaim(engine, gameId, botId, cardId, prefetched = null) {
        if (String(engine.currentGameId) !== String(gameId)) return;
        const game = prefetched || await Game.findById(gameId);
        if (!game || !PLAYABLE_STATUSES.includes(game.status)) return;

        const current = game.cards.find(c => c.cardId === cardId && c.ownerId === botId);
        if (!current) return;
        const drawn = new Set(game.drawnNumbers);
        const toMark = current.numbers.filter(n => drawn.has(n) && !current.markedNumbers.includes(n));
        if (toMark.length === 0) return;

        // Anything besides the newest number means an earlier mark was missed
        const newest = game.drawnNumbers[game.drawnNumbers.length - 1];
        const missed = toMark.filter(n => n !== newest);
        if (missed.length > 0) {
            console.warn(`[BotManager] bot ${botId} card ${cardId} catching up on missed marks: ${missed.join(', ')}`);
        }

        const updated = await Game.findOneAndUpdate(
            { _id: gameId, status: { $in: PLAYABLE_STATUSES } },
            { $addToSet: { 'cards.$[c].markedNumbers': { $each: toMark } } },
            {
                arrayFilters: [{ 'c.ownerId': botId, 'c.cardId': cardId }],
                returnDocument: 'after',
                projection: { cards: { $elemMatch: { ownerId: botId, cardId } } },
                lean: true
            }
        );
        if (!updated) return;

        const card = updated.cards.find(c => c.cardId === cardId && c.ownerId === botId);
        if (!card) return;

        // Same fullCheckWin and claim path real players go through (engine.js).
        // No delay — bots claim immediately after marking so they are never
        // beaten to the pot by a human reaction-time advantage.
        if (!engine.fullCheckWin(card.numbers, card.markedNumbers)) return;

        withRetry(`claim for ${botId}`, () =>
            engine.claimBingoCorrect(gameId, cardId, botId)
        ).catch(err =>
            console.error(`[BotManager] claim error for ${botId}:`, err.message)
        );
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
            await ensureBotPool(c.stake, botPoolSize(c));
        }
    })().catch(err => console.error('[BotManager] startup pool sync error:', err.message));

    return manager;
}

module.exports = { initBotManager, syncBotPool, markRobotsPending, dedupeBotNames, BotManager, multiCardPlan, resolveRoundBotCount, botCountRange, botPoolSize, MIN_BOTS_PER_ROUND, LOST_RACE, HOT_WAVE_SHARE, HOT_WAVE_MAX_MS, HOT_WAVE_BY_STAKE, hotWaveFor, buildCardSelectionProfile, buildRecentNumberWeights, scoreCardNumbers, cardBaseScores, pickHumanLikeCardIds };
