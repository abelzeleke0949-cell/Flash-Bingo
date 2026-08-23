const Game = require('../models/Game');
const User = require('../models/User');
const { addBalance } = require('../services/walletService');

// Grace period after the first valid bingo during which simultaneous
// claims can still join; afterwards the pot is split equally among them.
const SETTLEMENT_WINDOW_MS = 10000;
// Extra window after results are announced during which a straggler claim
// that was in flight when the window closed can still join and re-split
// the pot (wallets are only credited after this grace expires).
const LATE_CLAIM_GRACE_MS = 3000;

const round2 = (n) => Math.round(n * 100) / 100;

// Commission is fixed FIRST as exactly 20% of the collected stake; whatever
// remains is the prize pool. This guarantees a consistent cut regardless of
// how many winners later split the pool.
function computeCommission(totalStake) {
    const stake = round2(totalStake || 0);
    const commission = round2(stake * 0.2);
    return { commission, pool: round2(stake - commission) };
}

// Split pool into n cent-exact shares that sum to exactly `pool`
// (any leftover cents go to the first winners)
function splitEvenly(pool, n) {
    const count = Math.max(1, n);
    const cents = Math.round(pool * 100);
    const base = Math.floor(cents / count);
    const leftover = cents - base * count;
    return Array.from({ length: count }, (_, i) => (i < leftover ? base + 1 : base) / 100);
}

const BINGO_NUMBERS = {
    B: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    I: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    N: [31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    G: [46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60],
    O: [61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]
};

function getSeededRandom(arr, n, rng) {
    let result = new Array(n),
        len = arr.length,
        taken = new Array(len);
    if (n > len) throw new RangeError("getRandom: more elements taken than available");
    while (n--) {
        let x = Math.floor(rng() * len);
        result[n] = arr[x in taken ? taken[x] : x];
        taken[x] = --len in taken ? taken[len] : len;
    }
    return result;
}

function getRandom(arr, n) {
    return getSeededRandom(arr, n, Math.random);
}

function generateCard(ownerId, ownerName, cardId) {
    let rng = Math.random;
    let finalCardId = cardId !== undefined ? cardId.toString() : Math.random().toString(36).substring(7);

    if (cardId !== undefined) {
        let seed = parseInt(cardId, 10);
        if (isNaN(seed)) {
            // Generate a seed from the string
            seed = 0;
            for (let i = 0; i < finalCardId.length; i++) {
                seed = ((seed << 5) - seed) + finalCardId.charCodeAt(i);
                seed |= 0;
            }
        }
        
        // Mulberry32 deterministic PRNG
        rng = function() {
            let t = seed += 0x6D2B79F5;
            t = Math.imul(t ^ t >>> 15, t | 1);
            t ^= t + Math.imul(t ^ t >>> 7, t | 61);
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    // Generate a flat array of 25 strings (B1, I16, etc.)
    const b = getSeededRandom(BINGO_NUMBERS.B, 5, rng).map(n => `B${n}`);
    const i = getSeededRandom(BINGO_NUMBERS.I, 5, rng).map(n => `I${n}`);
    const n = getSeededRandom(BINGO_NUMBERS.N, 5, rng).map(num => `N${num}`);
    const g = getSeededRandom(BINGO_NUMBERS.G, 5, rng).map(num => `G${num}`);
    const o = getSeededRandom(BINGO_NUMBERS.O, 5, rng).map(num => `O${num}`);
    
    // Create card array (row by row for 5x5 grid)
    let numbers = [];
    for(let row=0; row<5; row++) {
        numbers.push(b[row], i[row], n[row], g[row], o[row]);
    }
    numbers[12] = 'FREE'; // Center space

    return {
        cardId: finalCardId,
        ownerId,
        ownerName,
        numbers,
        markedNumbers: ['FREE'],
        isWinner: false
    };
}

// Ensure at least one game exists and is 'waiting' for a specific stake
async function ensureWaitingGame(stake) {
    let game = await Game.findOne({ status: 'waiting', stakePerCard: stake });
    if (!game) {
        game = new Game({ status: 'waiting', stakePerCard: stake });
        await game.save();
    }
    return game;
}

class GameEngine {
    constructor(io, stake) {
        this.io = io;
        this.stake = stake || 10;
        this.currentGameId = null;
        this.timer = null;
        this.settleTimer = null;
        this.creditTimer = null;
        this.countdown = 0;
        this.state = 'IDLE'; // IDLE, COUNTDOWN, PLAYING
        this.availableNumbers = [];
        this.softLocks = new Map();
        this.finalizedAt = 0;          // when the current game's results were announced
        this.creditedUsers = new Set(); // winner userIds already credited this game
        this.setup();
    }

    async setup() {
        const game = await ensureWaitingGame(this.stake);
        this.currentGameId = game._id;
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
        clearTimeout(this.creditTimer);
        this.creditTimer = null;
        this.creditedUsers.clear();
        this.finalizedAt = 0;
        for (const [_, lock] of this.softLocks) clearTimeout(lock.timeout);
        this.softLocks.clear();
        this.startCountdown();
    }

    startCountdown() {
        this.state = 'COUNTDOWN';
        this.countdown = 45; // 45 seconds to buy cards (standardized for all rooms)
        
        console.log(`Starting countdown for game ${this.currentGameId}`);
        
        this.timer = setInterval(async () => {
            this.countdown--;
            this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
            
            if (this.countdown <= 0) {
                clearInterval(this.timer);
                
                const game = await Game.findById(this.currentGameId);
                const uniquePlayers = new Set(game.cards.map(c => c.ownerId)).size;
                
                // Require at least 2 unique players to start a multiplayer competition
                if (uniquePlayers >= 2) {
                    await this.startGame();
                } else {
                    console.log('Not enough players to start. Restarting countdown...');
                    // Reset countdown so players have more time to join
                    this.startCountdown();
                }
            }
        }, 1000);
    }

    async startGame() {
        console.log(`Starting game ${this.currentGameId}`);
        this.state = 'PLAYING';
        const game = await Game.findById(this.currentGameId);
        game.status = 'active';
        game.startTime = new Date();
        
        // Populate available numbers
        this.availableNumbers = [];
        for (const letter in BINGO_NUMBERS) {
            BINGO_NUMBERS[letter].forEach(n => this.availableNumbers.push(`${letter}${n}`));
        }
        // Shuffle
        this.availableNumbers = getRandom(this.availableNumbers, this.availableNumbers.length);
        
        await game.save();

        this.timer = setInterval(async () => {
            await this.callNextNumber();
        }, 4000); // Call number every 4 seconds
    }

    async callNextNumber() {
        if (this.availableNumbers.length === 0) {
            await this.endGame();
            return;
        }

        const game = await Game.findById(this.currentGameId);
        // Board is frozen once a bingo claim opens the settlement window
        if (!game || game.status !== 'active') return;
        const number = this.availableNumbers.pop();
        game.drawnNumbers.push(number);
        await game.save();

        console.log(`Called number: ${number} in room ${this.stake}`);
        this.io.to(`room-${this.stake}`).emit('numberCalled', { number, drawnNumbers: game.drawnNumbers });

        // We do NOT check for auto-win because user must mark numbers and then claim bingo.
        // We will expose an endpoint to claim bingo.
    }

    fullCheckWin(cardNumbers, markedNumbers) {
        const grid = Array(25).fill(false);
        markedNumbers.forEach(num => {
            const idx = cardNumbers.indexOf(num);
            if(idx !== -1) grid[idx] = true;
        });

        // Check rows
        for(let i=0; i<5; i++) {
            if(grid[i*5] && grid[i*5+1] && grid[i*5+2] && grid[i*5+3] && grid[i*5+4]) return true;
        }
        // Check cols
        for(let i=0; i<5; i++) {
            if(grid[i] && grid[i+5] && grid[i+10] && grid[i+15] && grid[i+20]) return true;
        }
        // Check diags
        if(grid[0] && grid[6] && grid[12] && grid[18] && grid[24]) return true;
        if(grid[4] && grid[8] && grid[12] && grid[16] && grid[20]) return true;

        // Check 4 corners
        if(grid[0] && grid[4] && grid[20] && grid[24]) return true;

        return false;
    }

    // Return indexes (0-24) of the completed winning pattern on a card, [] if none
    getWinningPatternIndexes(cardNumbers, markedNumbers) {
        const grid = Array(25).fill(false);
        markedNumbers.forEach(num => {
            const idx = cardNumbers.indexOf(num);
            if(idx !== -1) grid[idx] = true;
        });
        // Check rows
        for(let i=0; i<5; i++) {
            const row = [0,1,2,3,4].map(j => i*5+j);
            if(row.every(j => grid[j])) return row;
        }
        // Check cols
        for(let i=0; i<5; i++) {
            const col = [0,1,2,3,4].map(j => j*5+i);
            if(col.every(j => grid[j])) return col;
        }
        const diag1 = [0,6,12,18,24];
        if(diag1.every(j => grid[j])) return diag1;
        const diag2 = [4,8,12,16,20];
        if(diag2.every(j => grid[j])) return diag2;
        // 4 corners
        const corners = [0,4,20,24];
        if(corners.every(j => grid[j])) return corners;
        return [];
    }

    // Build the public winner payload: identity + prize + the actual card with marks
    buildWinnerPayload(winnerRecord, game) {
        const card = game.cards.find(c => c.cardId === winnerRecord.cardId);
        return {
            userId: winnerRecord.userId,
            cardId: winnerRecord.cardId,
            name: winnerRecord.name || 'Unknown',
            amount: winnerRecord.amount,
            ...(card ? {
                cardNumbers: card.numbers,
                markedNumbers: card.markedNumbers || [],
                winningPattern: this.getWinningPatternIndexes(card.numbers, card.markedNumbers || [])
            } : { cardNumbers: [], markedNumbers: [], winningPattern: [] })
        };
    }

    async claimBingoCorrect(gameId, cardId, userId) {
        // First read for validation (read-only)
        const game = await Game.findById(gameId);
        if (!game) return { success: false, message: 'Game not found' };

        // A claim that was in flight when the settlement window closed can
        // still join during a short post-finalization grace period, because
        // drawnNumbers are frozen at first claim so validity is unchanged.
        const withinLateGrace = game.status === 'finished'
            && game.winners.length > 0
            && this.finalizedAt > 0
            && (Date.now() - this.finalizedAt) <= LATE_CLAIM_GRACE_MS;

        if (!withinLateGrace && game.status !== 'active' && game.status !== 'settling') {
            return { success: false, message: 'Game not active' };
        }

        const card = game.cards.find(c => c.cardId === cardId && c.ownerId === userId);
        if (!card) return { success: false, message: 'Card not found' };

        const invalidMark = card.markedNumbers.find(n => n !== 'FREE' && !game.drawnNumbers.includes(n));
        if (invalidMark) return { success: false, message: 'Invalid marks found' };

        if (!this.fullCheckWin(card.numbers, card.markedNumbers)) {
            console.log(`[BINGO MISS] userId=${userId} cardId=${cardId} - invalid claim, game continues.`);
            return { success: false, message: 'Not a valid bingo — game continues!' };
        }

        // Valid bingo. Atomically either open the settlement window (first winner)
        // or join as an additional simultaneous winner. One win entry per user.
        const filter = { _id: gameId, status: withinLateGrace ? 'finished' : { $in: ['active', 'settling'] }, 'winners.userId': { $ne: userId } };
        const update = {
            $push: {
                winners: {
                    userId,
                    cardId,
                    amount: 0, // finalized when the settlement window closes
                    name: card.ownerName || 'Unknown'
                }
            }
        };
        if (!withinLateGrace) update.$set = { status: 'settling' };

        const updatedGame = await Game.findOneAndUpdate(filter, update, { returnDocument: 'after' });

        if (!updatedGame) {
            const current = await Game.findById(gameId);
            if (current && current.winners.some(w => w.userId === userId)) {
                return { success: true, message: 'BINGO!', pendingSettlement: true };
            }
            return { success: false, message: 'Another player won first — game over!' };
        }

        if (withinLateGrace) {
            // Results were already announced with fewer winners: re-split the
            // pot (wallets not yet credited) and push refreshed results.
            await this.resplitPot(gameId);
            await this.emitResults();
            this.scheduleWalletCredit();
        } else {
            // Freeze the board on the first valid claim: stop calling numbers
            if (this.state === 'PLAYING') {
                this.state = 'SETTLING';
                clearInterval(this.timer);
                this.timer = null;
            }

            // (Re)start the settlement window so near-simultaneous claims can join
            clearTimeout(this.settleTimer);
            this.settleTimer = setTimeout(() => this.finalizeSettlement(), SETTLEMENT_WINDOW_MS);
        }

        // Instantly broadcast the winner's card to the whole room so every
        // player can see exactly how the bingo was made (marks + winning line)
        this.io.to(`room-${this.stake}`).emit('bingoClaimed', {
            userId,
            cardId,
            name: card.ownerName || 'Unknown',
            cardNumbers: card.numbers,
            markedNumbers: card.markedNumbers || [],
            winningPattern: this.getWinningPatternIndexes(card.numbers, card.markedNumbers || [])
        });

        return { success: true, message: 'BINGO!', pendingSettlement: true };
    }

    // Re-equalize every winner's share after a late join; keeps pot math exact
    async resplitPot(gameId) {
        const game = await Game.findById(gameId);
        if (!game || game.winners.length === 0) return 0;

        const { commission, pool } = computeCommission(game.totalStake);
        const shares = splitEvenly(pool, game.winners.length);

        await Game.bulkWrite(shares.map((amt, i) => ({
            updateOne: {
                filter: { _id: gameId },
                update: { $set: { [`winners.${i}.amount`]: amt, status: 'finished' } }
            }
        })));
        console.log(`[SETTLEMENT] Late joiner admitted — ${game.winners.length} winners now share ${pool} birr (commission ${commission})`);
        return shares[0];
    }

    // Build and broadcast the final results (all winners + their cards)
    async emitResults() {
        const game = await Game.findById(this.currentGameId);
        if (!game) return;

        const winnersData = game.winners.map(w => this.buildWinnerPayload(w, game));
        for (const w of winnersData) {
            const u = await User.findOne({ telegramId: w.userId });
            w.newBalance = u ? u.balance : w.amount;
        }
        this.io.to(`room-${this.stake}`).emit('gameEnded', { winners: winnersData });
    }

    scheduleWalletCredit() {
        clearTimeout(this.creditTimer);
        // Credit only after the late-claim grace expires so a straggler can
        // still be added without ever having to claw money back
        this.creditTimer = setTimeout(() => this.creditWinners(), LATE_CLAIM_GRACE_MS + 250);
    }

    async creditWinners() {
        const game = await Game.findById(this.currentGameId);
        if (!game || game.status !== 'finished') return;

        for (const w of game.winners) {
            if (this.creditedUsers.has(String(w.userId))) continue;
            this.creditedUsers.add(String(w.userId));
            const result = await addBalance(w.userId, w.amount);
            if (result.success) {
                this.io.to(`room-${this.stake}`).emit('balanceUpdate', {
                    userId: w.userId,
                    balance: result.user.balance
                });
            }
        }
    }

    // Close the settlement window: split the pot equally among all winners
    async finalizeSettlement() {
        clearTimeout(this.settleTimer);
        this.settleTimer = null;

        // Atomically close the settlement window exactly once; late stragglers
        // from here on can only enter via the grace path (which re-splits)
        const game = await Game.findOneAndUpdate(
            { _id: this.currentGameId, status: { $in: ['active', 'settling'] } },
            { $set: { status: 'finished' } },
            { returnDocument: 'after' }
        );
        if (!game) return;
        this.state = 'IDLE';

        // Commission is locked at exactly 20% of the stake; the rest is split
        const { commission, pool } = computeCommission(game.totalStake);
        const winnerCount = Math.max(1, game.winners.length);
        const shares = splitEvenly(pool, winnerCount);

        if (game.winners.length > 0) {
            await Game.bulkWrite(shares.map((amt, i) => ({
                updateOne: {
                    filter: { _id: game._id },
                    update: { $set: { [`winners.${i}.amount`]: amt } }
                }
            })));
        }
        this.finalizedAt = Date.now();

        console.log(`[SETTLEMENT] Stake ${round2(game.totalStake)} birr — commission ${commission} birr (20%), pool ${pool} birr split by ${winnerCount} winner(s): ${shares.join(', ')}`);

        await this.emitResults();
        this.scheduleWalletCredit();

        // Wait a few seconds, then start a new game
        setTimeout(() => {
            this.setup();
        }, 10000);
    }

    async cancelAndRefund(gameId, userId, stake) {
        const game = await Game.findById(gameId);
        if (!game) return { success: false, message: 'Game not found' };
        if (this.state !== 'COUNTDOWN') return { success: false, message: 'Can only cancel during countdown' };
        
        // Get cards owned by this user
        const userCards = game.cards.filter(c => c.ownerId === userId);
        if (userCards.length === 0) return { success: false, message: 'No cards to refund' };
        
        // Check if there are other players
        const otherPlayers = game.cards.filter(c => c.ownerId !== userId);
        if (otherPlayers.length > 0) return { success: false, message: 'Cannot cancel — other players have joined' };
        
        // Calculate refund amount
        const refundAmount = userCards.length * stake;
        
        // Remove user's cards from game
        game.cards = game.cards.filter(c => c.ownerId !== userId);
        game.totalStake = Math.max(0, game.totalStake - refundAmount);
        await game.save();
        
        // Release all soft locks by user
        await this.releaseAllCards(userId);
        
        // Refund user
        const walletResult = await addBalance(userId, refundAmount);
        const newBalance = walletResult.success ? walletResult.user.balance : 0;
        
        // Emit updated game state
        this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
        
        return { success: true, refundAmount, newBalance };
    }

    async endGame() {
        clearInterval(this.timer);
        clearTimeout(this.settleTimer);
        this.timer = null;
        this.settleTimer = null;
        this.state = 'IDLE';
        
        const game = await Game.findById(this.currentGameId);
        game.status = 'finished';
        await game.save();

        // Emit winner info (with the winning card + marked numbers) and updated balance for the frontend
        const winnersData = game.winners.map(w => this.buildWinnerPayload(w, game));
        // Attach each winner's fresh balance from DB
        for (const w of winnersData) {
            const u = await User.findOne({ telegramId: w.userId });
            w.newBalance = u ? u.balance : w.amount;
        }

        this.io.to(`room-${this.stake}`).emit('gameEnded', { winners: winnersData });

        // Wait a few seconds, then start a new game
        setTimeout(() => {
            this.setup();
        }, 10000);
    }

    async reserveCard(cardId, userId) {
        if (this.state !== 'COUNTDOWN') return false;
        if (this.softLocks.has(cardId)) {
            const existing = this.softLocks.get(cardId);
            if (existing.userId !== userId) return false;
            if (existing.timeout) clearTimeout(existing.timeout); // Clear old timeout if migrating
        }
        
        const limit = this.stake === 10 ? 4 : 1;
        let count = 0;
        for (const [_, lock] of this.softLocks) {
            if (lock.userId === userId) count++;
        }
        if (count >= limit && !this.softLocks.has(cardId)) return false;

        // No timeout - lock remains until game starts or user releases
        this.softLocks.set(cardId, { userId, timeout: null });
        this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
        return true;
    }

    async releaseCard(cardId, userId) {
        const existing = this.softLocks.get(cardId);
        if (existing && existing.userId === userId) {
            clearTimeout(existing.timeout);
            this.softLocks.delete(cardId);
            this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
            return true;
        }
        return false;
    }

    async releaseAllCards(userId) {
        let changed = false;
        for (const [cardId, lock] of this.softLocks) {
            if (lock.userId === userId) {
                clearTimeout(lock.timeout);
                this.softLocks.delete(cardId);
                changed = true;
            }
        }
        if (changed) {
            this.io.to(`room-${this.stake}`).emit('gameState', await this.getGameState());
        }
        return changed;
    }

    async getGameState() {
        if (!this.currentGameId) return null;
        const game = await Game.findById(this.currentGameId).lean();
        const uniquePlayers = game.cards ? new Set(game.cards.map(c => c.ownerId)).size : 0;
        const hardTakenCards = game.cards ? game.cards.map(c => parseInt(c.cardId)) : [];
        const softTakenCards = Array.from(this.softLocks.keys()).map(c => parseInt(c));
        const takenCards = Array.from(new Set([...hardTakenCards, ...softTakenCards]));
        return {
            id: game._id,
            status: game.status,
            state: this.state,
            countdown: this.countdown,
            totalStake: computeCommission(game.totalStake).pool, // Display actual winning pot (stake minus 20% commission)
            rawTotalStake: game.totalStake,
            playersCount: uniquePlayers,
            stakePerCard: game.stakePerCard,
            drawnNumbers: game.drawnNumbers,
            takenCards: takenCards
        };
    }
}

module.exports = { GameEngine, generateCard, ensureWaitingGame };
