/**
 * Offline play
 *
 * A real player's bought cards keep playing when their phone can't: battery
 * dead, mobile data off, airplane mode, Telegram closed or the screen locked.
 * While the player is offline, the server marks every called number on their
 * cards and presses BINGO for them the moment a card is complete. The win is
 * paid to their wallet as usual (engine.creditWinners), so it is there when
 * they come back.
 *
 * Who counts as offline (PlayerPresence):
 *  - no open connection (socket) at all, or
 *  - no "I'm here" signal ('alive', sent by the app every 2 seconds while it
 *    is on screen) for OFFLINE_AFTER_MS.
 * The second rule matters: when a phone dies or loses signal, the server only
 * notices the dropped connection 20-45 seconds later, and numbers are called
 * every 2.7 seconds. A player who is online and watching plays their own
 * cards (by hand or with the app's Auto button), exactly as before.
 *
 * Offline players follow every normal rule: the claim goes through
 * engine.claimBingoCorrect with the marks saved on the card, so the win guard,
 * the settlement window and the shared-win rules apply unchanged.
 */

const Game = require('../models/Game');

// The app sends 'alive' every 2 seconds while it is on screen; 3 missed
// signals in a row and the server takes over the player's cards.
const HEARTBEAT_MS = 2000;
const OFFLINE_AFTER_MS = 6000;
const PLAYABLE = ['active', 'settling'];

const isRobot = (id) => String(id).startsWith('bot_');

class PlayerPresence {
    constructor(now = Date.now) {
        this.now = now;
        this.sockets = new Map();   // userId -> Set of socket ids
        this.lastSeen = new Map();  // userId -> ms of the last sign of life
    }

    connected(userId, socketId) {
        const id = String(userId);
        if (!this.sockets.has(id)) this.sockets.set(id, new Set());
        this.sockets.get(id).add(socketId);
        this.seen(id);
    }

    seen(userId) {
        this.lastSeen.set(String(userId), this.now());
    }

    disconnected(userId, socketId) {
        const id = String(userId);
        const set = this.sockets.get(id);
        if (!set) return;
        set.delete(socketId);
        if (set.size === 0) {
            this.sockets.delete(id);
            this.lastSeen.delete(id);
        }
    }

    isOnline(userId) {
        const id = String(userId);
        if (!this.sockets.get(id)?.size) return false;
        return this.now() - (this.lastSeen.get(id) || 0) <= OFFLINE_AFTER_MS;
    }
}

class OfflinePlay {
    constructor(presence, log = console) {
        this.presence = presence;
        this.log = log;
        this.claimed = new Map();   // gameId -> Set of players already claimed for
        this.busy = new Set();      // engines with a pass running (one at a time each)
        this.again = new Set();     // engines that got another call during a pass
    }

    attach(engine) {
        const run = ({ gameId }) => this.schedule(engine, gameId);
        // Every called number, and the moment someone opens the settlement
        // window (an offline player whose card is also complete can still join
        // where the room allows a shared win)
        engine.on('numberCalled', run);
        engine.on('claimOpened', run);
        engine.on('gameEnded', ({ gameId }) => this.claimed.delete(String(gameId)));
    }

    // Passes for one room never overlap; a call that lands during a pass runs
    // one more pass right after it (it reads the latest called numbers anyway)
    schedule(engine, gameId) {
        if (this.busy.has(engine)) { this.again.add(engine); return; }
        this.busy.add(engine);
        this.playRound(engine, gameId)
            .catch(err => this.log.error(`[OfflinePlay] ${engine.stake} birr: ${err.message}`))
            .finally(() => {
                this.busy.delete(engine);
                if (this.again.delete(engine)) this.schedule(engine, engine.currentGameId || gameId);
            });
    }

    // Mark and claim for every offline player in the round. Returns what it did.
    async playRound(engine, gameId) {
        const result = { marked: 0, claims: [] };
        const game = await Game.findById(
            gameId,
            { status: 1, drawnNumbers: 1, 'cards.cardId': 1, 'cards.ownerId': 1, 'cards.numbers': 1, 'cards.markedNumbers': 1 },
            { lean: true }
        );
        if (!game || !PLAYABLE.includes(game.status)) return result;

        const offlineCards = (game.cards || []).filter(c =>
            !isRobot(c.ownerId) && Array.isArray(c.numbers) && !this.presence.isOnline(c.ownerId));
        if (offlineCards.length === 0) return result;

        // 1. Mark every called number on their cards (FREE included). Numbers
        //    called while the phone was still online but not yet marked are
        //    caught up too.
        const called = new Set(['FREE', ...(game.drawnNumbers || [])]);
        const ops = [];
        for (const card of offlineCards) {
            const marked = new Set(card.markedNumbers || []);
            const missing = card.numbers.filter(n => called.has(n) && !marked.has(n));
            if (missing.length === 0) continue;
            result.marked += missing.length;
            ops.push({
                updateOne: {
                    filter: { _id: game._id, status: { $in: PLAYABLE } },
                    update: { $addToSet: { 'cards.$[c].markedNumbers': { $each: missing } } },
                    arrayFilters: [{ 'c.cardId': card.cardId, 'c.ownerId': card.ownerId }]
                }
            });
        }
        if (ops.length) await Game.bulkWrite(ops, { ordered: false });

        // 2. Press BINGO for every complete card — once per player per round,
        //    the same as a player can only win once per round
        const key = String(gameId);
        if (!this.claimed.has(key)) this.claimed.set(key, new Set());
        const done = this.claimed.get(key);
        for (const card of offlineCards) {
            if (done.has(card.ownerId)) continue;
            const marks = card.numbers.filter(n => called.has(n));
            if (!engine.fullCheckWin(card.numbers, marks)) continue;
            done.add(card.ownerId);
            const claim = await engine.claimBingoCorrect(gameId, card.cardId, card.ownerId);
            result.claims.push({ userId: card.ownerId, cardId: card.cardId, success: !!claim?.success, message: claim?.message });
            this.log.log(`[OfflinePlay] ${engine.stake} birr: BINGO for offline player ${card.ownerId} card #${card.cardId} — ${claim?.success ? 'won' : `not won (${claim?.message})`}`);
        }
        return result;
    }
}

module.exports = { PlayerPresence, OfflinePlay, HEARTBEAT_MS, OFFLINE_AFTER_MS };
