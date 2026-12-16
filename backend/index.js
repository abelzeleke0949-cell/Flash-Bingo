require('dotenv').config();

// When this server started: rounds created before it were left by the previous
// run (see refundAbandonedRounds below)
const SERVER_STARTED_AT = new Date();

// Players allowed to hold up to VIP_CARD_LIMIT cards per round (all rooms).
// Identified by telegram ID or phone number (matched by last 9 digits).
const VIP_CARD_LIMIT = 12;
const VIP_TELEGRAM_IDS = new Set([
    '1005788559', // Kidan251       - 0949981512
    '8998275331', // jhone11        - 0703431313
    '5180478962', // በፍቅርሽ          - 0902742862
    '653440963',  // semrlaa        - 0973047204
]);
const VIP_PHONE_NUMBERS = new Set([
    '0703431313',
    '0902742862',
    '0973047204',
    '0949981512',
]);

function normalizePhone(p) {
    const digits = String(p || '').replace(/\D/g, '');
    return digits.length >= 9 ? digits.slice(-9) : digits;
}
const VIP_PHONE_KEYS = new Set([...VIP_PHONE_NUMBERS].map(normalizePhone));

function cardLimitFor(user) {
    if (!user) return null;
    if (VIP_TELEGRAM_IDS.has(String(user.telegramId))) return VIP_CARD_LIMIT;
    const key = normalizePhone(user.phoneNumber);
    if (key && VIP_PHONE_KEYS.has(key)) return VIP_CARD_LIMIT;
    return null; // null = use the normal room limit
}

// ============================================
// ENVIRONMENT VALIDATION
// ============================================
const REQUIRED_ENV_VARS = ['BOT_TOKEN', 'MONGO_URI', 'ADMIN_KEY'];
const missingVars = REQUIRED_ENV_VARS.filter(v => !process.env[v]);
if (missingVars.length > 0) {
    console.error('❌ FATAL: Missing required environment variables:', missingVars.join(', '));
    process.exit(1);
}

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const helmet = require('helmet');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');

const bot = require('./bot/index');
const { agentBot } = require('./bot/agentBot');
const agentService = require('./services/agentService');
const { GameEngine, generateCard, normalizeCardId, maxCardsPerPlayer } = require('./game/engine');
const { STAKES } = require('./game/rooms');
const { refundClosedRoomRounds, refundAbandonedRounds } = require('./services/roomRetirement');
const { startGiftExpiryChecks } = require('./services/giftBonusService');
const rewardsService = require('./services/rewardsService');
const depositLinks = require('./services/depositLinks');
const wheelService = require('./services/wheelService');
const ludoManager = require('./ludo/ludoManager');
const User = require('./models/User');
const Game = require('./models/Game');
const Transaction = require('./models/Transaction');

// Middleware
const { 
    requireTelegramAuth, 
    requireWebhookAuth, 
    requireAdminAuth,
    verifyTelegramWebApp,
    authBypassEnabled
} = require('./middleware/auth');

if (authBypassEnabled()) {
    console.warn('⚠️ SKIP_AUTH=true — Telegram sign-in checks are OFF. Anyone can act as any player. Local testing only!');
}
const { 
    generalLimiter, 
    financialLimiter, 
    gameLimiter, 
    webhookLimiter,
    chatLimiter,
    adminLimiter
} = require('./middleware/rateLimiter');

// Services
const walletService = require('./services/walletService');
const chatAssistant = require('./services/chatAssistant');
const promotionService = require('./services/promotionService');

const app = express();

// ============================================
// SECURITY MIDDLEWARE
// ============================================

const ALLOWED_ORIGINS = [
    'https://lightb.tech',
    'https://admin.lightb.tech',
    'https://www.lightb.tech',
    ...(process.env.EXTRA_ORIGINS ? process.env.EXTRA_ORIGINS.split(',').map(o => o.trim()) : [])
];

// CORS must be registered before helmet and all other middleware
app.use(cors({
    origin: (origin, callback) => {
        // Allow requests with no origin (mobile apps, curl, Postman, same-origin)
        if (!origin || ALLOWED_ORIGINS.includes(origin)) {
            return callback(null, true);
        }
        // Allow any localhost origin in development
        if (process.env.NODE_ENV !== 'production' && /^https?:\/\/localhost(:\d+)?$/.test(origin)) {
            return callback(null, true);
        }
        return callback(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-key', 'x-webhook-secret'],
}));

// OPTIONS preflight is handled automatically by the cors() middleware above

app.use(helmet({
    contentSecurityPolicy: false,            // Telegram SDK needs inline scripts
    crossOriginResourcePolicy: false,        // Don't block cross-origin fetches from the browser
}));
// A broadcast can carry an image (up to 10 MB, ~13.4 MB as base64), so only
// that admin route accepts a bigger body; everything else keeps the 100 KB default
app.use('/api/admin/broadcast', express.json({ limit: '15mb' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// General rate limiting
app.use('/api/', generalLimiter);

// ============================================
// STATIC FILES
// ============================================
app.use(express.static(path.join(__dirname, '../frontend/dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
    }
}));

// ============================================
// DATABASE CONNECTION
// ============================================
mongoose.connect(process.env.MONGO_URI)
    .then(() => {
        console.log('✅ MongoDB connected');
        // Rounds left open in a room that has since been closed (50/100 birr)
        // are refunded to their players
        refundClosedRoomRounds().catch(err =>
            console.error('[ClosedRooms] Refunding closed rooms failed:', err.message)
        );
        // Rounds being played when the previous run stopped (e.g. a deploy)
        // are never resumed — refund their players. Only the last 24 hours:
        // older ones are handled by scripts/refund-abandoned-rounds.js
        refundAbandonedRounds({
            createdBefore: SERVER_STARTED_AT,
            createdAfter: new Date(SERVER_STARTED_AT.getTime() - 24 * 60 * 60 * 1000)
        }).then(r => {
            if (r.rounds > 0 || r.skippedWithWinners.length > 0) {
                console.log(`[AbandonedRounds] ${r.rounds} round(s) left by the last restart refunded: ${r.refunded} birr to ${r.players} player(s)${r.skippedWithWinners.length ? `, ${r.skippedWithWinners.length} with winners left for a manual check` : ''}`);
            }
        }).catch(err =>
            console.error('[AbandonedRounds] Refunding rounds left by the last restart FAILED:', err.message)
        );
        // Gift bonuses whose hour is up: kept if played, otherwise taken back
        startGiftExpiryChecks();
        // Weekly cashback, paid by itself at the weekday + hour set in the dashboard
        rewardsService.startRewardSchedulers();
        // Ludo tables left open by a restart are cancelled and refunded
        ludoManager.refundUnfinishedTables().catch(err =>
            console.error('[Ludo] Refunding unfinished tables failed:', err.message)
        );
    })
    .catch(err => {
        console.error('❌ MongoDB connection error:', err.message);
        process.exit(1);
    });

// ============================================
// TELEGRAM BOT
// ============================================
bot.launch()
    .then(() => console.log('✅ Telegram bot launched!'))
    .catch(err => console.error('❌ Telegram bot launch failed:', err.message));

// Agent program bot — optional, only runs when AGENT_BOT_TOKEN is set
if (agentBot) {
    agentBot.launch()
        .then(() => console.log('✅ Agent bot launched!'))
        .catch(err => console.error('❌ Agent bot launch failed:', err.message));
} else {
    console.warn('⚠️ AGENT_BOT_TOKEN not set — agent bot disabled');
}

// Graceful shutdown
const gracefulShutdown = async (signal) => {
    console.log(`\n🛑 ${signal} received. Shutting down gracefully...`);
    
    // Stop accepting new connections
    server.close(() => {
        console.log('✅ HTTP server closed');
    });
    
    // Stop bots
    bot.stop(signal);
    if (agentBot) agentBot.stop(signal);
    
    // Close MongoDB connection
    await mongoose.connection.close();
    console.log('✅ MongoDB connection closed');
    
    process.exit(0);
};

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Handle uncaught errors
process.on('unhandledRejection', (reason) => {
    console.error('⚠️ Unhandled Rejection:', reason?.message || reason);
});

process.on('uncaughtException', (error) => {
    console.error('⚠️ Uncaught Exception:', error.message);
    // Don't exit in production - let process manager handle it
    if (process.env.NODE_ENV !== 'production') {
        process.exit(1);
    }
});

// ============================================
// SOCKET.IO SETUP
// ============================================
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: (origin, callback) => {
            if (!origin || ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
            if (process.env.NODE_ENV !== 'production' && /^https?:\/\/localhost(:\d+)?$/.test(origin)) return callback(null, true);
            return callback(new Error(`CORS: origin ${origin} not allowed`));
        },
        methods: ['GET', 'POST'],
        credentials: true
    }
});

// Initialize Game Engines for different stakes (the open rooms: game/rooms.js)
const engines = {};
for (const stake of STAKES) {
    engines[stake] = new GameEngine(io, stake);
}

// Robot players — listens to each engine's countdown/number/settlement
// events and plays through the same wallet/game-engine functions real
// players use. No-ops per room until an admin enables it.
require('./services/botManager').initBotManager(io, engines);

// Daily streak and weekly cashback: listen to every room's round starts and
// win payouts (services/rewardsService.js)
rewardsService.attachToEngines(engines);

// Ludo tables push their state to the players' sockets
ludoManager.init(io);

// Exposed so the admin bot-player-deletion routes can pull a bot's card
// out of whatever round it's currently in via engine.removeBotCard().
app.locals.engines = engines;

// ============================================
// ROOM STATUS SNAPSHOT (room-list badges)
// ============================================
// The room list is shown before a socket has joined any room, so the
// per-room 'gameState' events never reach it. Push a tiny all-rooms
// snapshot instead, built from in-memory engine state only (no DB reads),
// and only when it actually changes so idle rooms cost nothing.
//
// Because the pool is in here, the snapshot now changes up to once a second
// while a countdown is selling cards (it used to change almost never). Idle
// and playing rooms still emit nothing: an idle pot is 0 and a playing pot is
// frozen. Don't add countdown/playersCount here — the countdown decrements
// every second regardless, which would defeat the change-detection entirely.
function buildRoomsStatus() {
    const snapshot = {};
    for (const stake of STAKES) {
        const engine = engines[stake];
        if (!engine) continue;
        snapshot[stake] = {
            state: engine.state,
            playing: engine.state === 'PLAYING' || engine.state === 'SETTLING',
            // Live prize pool (collected stake minus the room's commission) for the
            // room list's POSSIBLE WIN field. Read off the engine's cached value
            // rather than recomputed, so this stays synchronous and DB-free.
            pool: engine.lastPool || 0
        };
    }
    return snapshot;
}

let lastRoomsStatus = '';
setInterval(() => {
    const snapshot = buildRoomsStatus();
    const serialized = JSON.stringify(snapshot);
    if (serialized === lastRoomsStatus) return;
    lastRoomsStatus = serialized;
    io.emit('roomsStatus', snapshot);
}, 1000);


// Track disconnects for auto-refunding
const disconnectTimeouts = new Map();

// Timing-safe ADMIN_KEY check, mirroring the one in routes/admin.js
function adminKeyMatches(candidate) {
    const expectedKey = process.env.ADMIN_KEY;
    if (!expectedKey) return false;
    try {
        const a = Buffer.from(String(candidate), 'utf8');
        const b = Buffer.from(expectedKey, 'utf8');
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch (e) {
        return false;
    }
}

// WebSocket Authentication Middleware
io.use((socket, next) => {
    // Local testing only (SKIP_AUTH=true, never in production) — see authBypassEnabled()
    if (authBypassEnabled()) {
        return next();
    }

    // The admin dashboard is not a Telegram WebApp, so it has no initData. It
    // authenticates with the same ADMIN_KEY the /api/admin routes use and joins
    // purely as an observer (see the 'adminWatch' handler below).
    const adminKey = socket.handshake.auth?.adminKey;
    if (adminKey) {
        if (!adminKeyMatches(adminKey)) {
            return next(new Error('Authentication error: Invalid admin key'));
        }
        socket.isAdmin = true;
        return next();
    }

    const initData = socket.handshake.auth?.initData || socket.handshake.query?.initData;
    if (!initData) {
        return next(new Error('Authentication error: Missing Telegram initData'));
    }

    const userData = verifyTelegramWebApp(initData, process.env.BOT_TOKEN);
    if (!userData) {
        return next(new Error('Authentication error: Invalid Telegram initData'));
    }

    socket.user = userData;
    next();
});

// WebSocket Connections
io.on('connection', (socket) => {
    console.log('🔌 User connected:', socket.id);

    // Room-list badges need a status snapshot before any room is joined
    socket.emit('roomsStatus', buildRoomsStatus());
    
    // If they reconnected, clear any pending auto-refund timeout
    if (socket.user && socket.user.telegramId) {
        const userId = socket.user.telegramId;
        if (disconnectTimeouts.has(userId)) {
            clearTimeout(disconnectTimeouts.get(userId));
            disconnectTimeouts.delete(userId);
            console.log(`[Socket] Cleared auto-refund timeout for reconnected user ${userId}`);
        }
    }
    
    // Ludo: a player's socket follows the table they play at
    socket.on('ludo:watch', (tableId) => {
        const telegramId = socket.user?.telegramId;
        if (!telegramId || !ludoManager.canWatch(telegramId, tableId)) return;
        for (const room of socket.rooms) if (room.startsWith('ludo-')) socket.leave(room);
        socket.join(`ludo-${tableId}`);
    });

    socket.on('joinRoom', async (stake) => {
        // Leave any existing rooms
        for (const s of STAKES) {
            socket.leave(`room-${s}`);
        }
        
        if (engines[stake]) {
            socket.join(`room-${stake}`);
            socket.emit('gameState', await engines[stake].getGameState());
        }
    });

    // Admin dashboard observer: watches every room at once. Players can only be
    // in one room (joinRoom above leaves the others first), so the dashboard
    // needs its own join that keeps all of them.
    socket.on('adminWatch', async () => {
        const isAdmin = socket.isAdmin || adminKeyMatches(socket.handshake.auth?.adminKey);
        if (!isAdmin) return;

        for (const stake of STAKES) {
            if (!engines[stake]) continue;
            socket.join(`room-${stake}`);
        }
        socket.emit('adminWatching', STAKES.filter(s => !!engines[s]));

        // Send the current state of every room so the dashboard starts populated
        for (const stake of STAKES) {
            if (!engines[stake]) continue;
            socket.emit('gameState', await engines[stake].getGameState());
        }
    });

    // Answers { success } so the app can un-select a card someone else (a
    // player or a robot) already holds, instead of showing it as the player's
    socket.on('reserve-card', async ({ cardNum, stake } = {}, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const userId = socket.user?.telegramId;
        if (!userId || !engines[stake]) return reply({ success: false });
        console.log(`[Socket] reserve-card request: cardNum=${cardNum}, stake=${stake}, userId=${userId}`);
        // Look up the full user doc to check VIP phone number
        const dbUser = await User.findOne({ telegramId: userId }).select('phoneNumber').lean();
        const vipLimit = cardLimitFor(dbUser) ?? null;
        const success = await engines[stake].reserveCard(cardNum, userId, vipLimit); // engine validates the card number
        console.log(`[Socket] reserve-card result: ${success}`);
        reply({ success });
    });

    socket.on('release-card', async ({ cardNum, stake }) => {
        const userId = socket.user?.telegramId;
        if (!userId) return;
        if (engines[stake]) {
            await engines[stake].releaseCard(cardNum, userId);
        }
    });

    socket.on('release-all-cards', async ({ stake }) => {
        const userId = socket.user?.telegramId;
        if (!userId) return;
        if (engines[stake]) {
            await engines[stake].releaseAllCards(userId);
        }
    });

    socket.on('disconnect', async () => {
        console.log('🔌 User disconnected:', socket.id);
        if (socket.user && socket.user.telegramId) {
            const userId = socket.user.telegramId;

            // After 10 seconds without reconnecting: release the cards the player
            // selected but hadn't paid for yet, and auto-refund purchased cards.
            // Phones in Telegram drop the connection for a moment all the time
            // (app switch, screen off), so a reconnect within the grace period
            // (see 'connection' above) keeps the player's selection.
            // The refund only succeeds if the game hasn't started and no other players have joined.
            const timeout = setTimeout(async () => {
                disconnectTimeouts.delete(userId);
                for (const stake of STAKES) {
                    if (engines[stake]) {
                        await engines[stake].releaseAllCards(userId);
                    }
                }
                console.log(`[Socket] Auto-refunding disconnected user ${userId}`);
                for (const stake of STAKES) {
                    if (engines[stake] && engines[stake].currentGameId) {
                        await engines[stake].cancelAndRefund(engines[stake].currentGameId, userId, stake);
                    }
                }
            }, 10000); // 10 seconds grace period
            disconnectTimeouts.set(userId, timeout);
        }
    });
});

// ============================================
// PUBLIC API ENDPOINTS
// ============================================

// Health check
app.get('/api/health', (req, res) => {
    res.json({ 
        status: 'ok', 
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
    });
});

// Registered players count (mini-app header badge)
app.get('/api/stats/players', async (req, res) => {
    try {
        const count = await User.countDocuments({ isBot: { $ne: true } });
        res.json({ count });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load player count' });
    }
});

// Authenticate / Get User Info (requires Telegram auth)
app.post('/api/user', requireTelegramAuth, async (req, res) => {
    const telegramId = req.user.telegramId;
    const user = await User.findOne({ telegramId });
    
    if (!user) {
        return res.status(404).json({ error: 'User not found. Please register via bot.' });
    }

    const limit = cardLimitFor(user);
    console.log(`[VIP] user ${telegramId} cardLimit=${limit} phone=${user.phoneNumber}`);
    
    res.json({ ...user.toObject(), cardLimit: limit });
});

// The running deposit-bonus promotion for the mini app's header banner, or
// null. Public: it's the same for every player.
// ============================================
// LUDO (ludo/ludoManager.js, ludo/rules.js)
// ============================================
// Whether Ludo is open, the stake options, and the player's own table (if any)
app.get('/api/ludo', requireTelegramAuth, async (req, res) => {
    try {
        const settings = await ludoManager.getSettings();
        res.json({
            enabled: settings.enabled,
            stakes: settings.stakes,
            commissionPercent: settings.commissionPercent,
            sizes: [2, 4],
            current: ludoManager.current(req.user.telegramId)
        });
    } catch (err) {
        res.json({ enabled: false });
    }
});

const ludoAction = (fn) => async (req, res) => {
    try {
        const result = await fn(req);
        if (result?.error) return res.status(400).json(result);
        res.json(result);
    } catch (err) {
        console.error('[Ludo] Action failed:', err.message);
        res.status(500).json({ error: 'FAILED' });
    }
};
app.post('/api/ludo/join', requireTelegramAuth, financialLimiter,
    ludoAction(req => ludoManager.join(req.user.telegramId, req.body?.stake, req.body?.size)));
app.post('/api/ludo/roll', requireTelegramAuth, gameLimiter, ludoAction(req => ludoManager.roll(req.user.telegramId)));
app.post('/api/ludo/move', requireTelegramAuth, gameLimiter, ludoAction(req => ludoManager.move(req.user.telegramId, req.body?.token)));
app.post('/api/ludo/leave', requireTelegramAuth, financialLimiter, ludoAction(req => ludoManager.leave(req.user.telegramId)));

// Spin the wheel (services/wheelService.js): whether it's open for this
// player, and their one spin per switch-on
app.get('/api/wheel', requireTelegramAuth, async (req, res) => {
    try {
        res.json(await wheelService.playerWheel(req.user.telegramId));
    } catch (err) {
        res.json({ enabled: false });
    }
});

app.post('/api/wheel/spin', requireTelegramAuth, financialLimiter, async (req, res) => {
    try {
        const result = await wheelService.spin(req.user.telegramId);
        if (result.error) {
            const msg = {
                CLOSED: 'የዕድል መንኮራኩሩ ተዘግቷል። (The wheel is closed.)',
                NOT_ELIGIBLE: 'መንኮራኩሩ ገንዘብ ላስገቡ ተጫዋቾች ብቻ ነው። (The wheel is for players who have deposited.)',
                FAILED: 'አልተሳካም፣ እባክዎ እንደገና ይሞክሩ። (Something went wrong, please try again.)'
            }[result.error];
            return res.status(result.error === 'FAILED' ? 500 : 400).json({ error: result.error, message: msg });
        }
        res.json(result);
    } catch (err) {
        console.error('[Wheel] Spin failed:', err.message);
        res.status(500).json({ error: 'FAILED', message: 'አልተሳካም፣ እባክዎ እንደገና ይሞክሩ። (Something went wrong, please try again.)' });
    }
});

app.get('/api/promotion', async (req, res) => {
    try {
        res.json({ promotion: await promotionService.getActivePromotion() });
    } catch (err) {
        res.json({ promotion: null });
    }
});

// ============================================
// HELP CHAT (AI assistant, Amharic)
// ============================================
// Questions the mini app's fixed answers don't cover. Each one is a paid AI
// call, so on top of chatLimiter (per minute) each player gets
// CHAT_DAILY_LIMIT questions per day. The count is in memory, so a restart
// resets it — fine for a cost guard.
const CHAT_DAILY_LIMIT = 40;
const chatCountByUser = new Map(); // telegramId -> { day, count }

app.post('/api/chat', requireTelegramAuth, chatLimiter, async (req, res) => {
    if (!chatAssistant.isAvailable()) {
        return res.status(503).json({ error: 'Chat assistant is not available' });
    }

    const telegramId = req.user.telegramId;
    const day = new Date().toISOString().slice(0, 10);
    const used = chatCountByUser.get(telegramId);
    const count = used && used.day === day ? used.count : 0;
    if (count >= CHAT_DAILY_LIMIT) {
        return res.status(429).json({ error: 'Daily question limit reached' });
    }
    chatCountByUser.set(telegramId, { day, count: count + 1 });

    try {
        const reply = await chatAssistant.reply(req.body?.messages, STAKES);
        res.json({ reply });
    } catch (err) {
        if (err.code === 'INVALID_HISTORY') {
            return res.status(400).json({ error: err.message });
        }
        // An API failure (rate limit, outage, bad key) shouldn't show the
        // player an error — they get a polite "try later / contact support"
        console.error('[Chat] Assistant error:', err.status || '', err.message);
        res.json({ reply: chatAssistant.FALLBACK_REPLY });
    }
});

// ============================================
// SMS WEBHOOK (Protected)
// ============================================
app.post('/api/sms-webhook', webhookLimiter, requireWebhookAuth, async (req, res) => {
    console.log("--- SMS Webhook received ---");
    
    const body = req.body || {};
    const text = body.content || body.text || body.message || body.msg || "";
    
    if (!text) {
        return res.status(400).json({ error: 'No text provided' });
    }
    
    console.log("Extracted text payload:", text.substring(0, 100) + '...');

    let txnId = null;
    let amount = null;
    let senderInfo = null;

    // Parse Telebirr SMS
    if (text.toLowerCase().includes('telebirr') || text.includes('ቴሌብር')) {
        let amountMatch = text.match(/received ETB\s*([\d,]+\.\d{2})/i) || text.match(/([\d,]+\.\d{2})\s*ብር.*ተቀብለዋል/i);
        let txnMatch = text.match(/transaction number is\s*([A-Z0-9]+)/i) || text.match(/የሂሳብ እንቅስቃሴ ቁጥርዎ\s*([A-Z0-9]+)/i);
        let senderMatch = text.match(/from\s+([^(]+)\s*\(/i) || text.match(/ከ\s+([^(]+)\s*\(/i);
        
        if (amountMatch && txnMatch) {
            amount = parseFloat(amountMatch[1].replace(/,/g, ''));
            txnId = txnMatch[1];
            if (senderMatch) senderInfo = senderMatch[1].trim();
        }
    } 
    // Parse CBE SMS
    else if (text.includes('CBE') || text.includes('cbe.com.et') || text.includes('ንግድ ባንክ') || text.toLowerCase().includes('cbe')) {
        let amountMatch = text.match(/received ETB\s*([\d,]+(?:\.\d+)?)/i) || text.match(/ETB\s*([\d,]+(?:\.\d+)?)/i) || text.match(/([\d,]+(?:\.\d+)?)\s*ብር/i);
        let urlMatch = text.match(/cbe\.com\.et\/([A-Za-z0-9\-]+)/i);
        let txnMatch = text.match(/transaction\s*(?:no|number|ref)?\D*([A-Z0-9]{8,})/i) || text.match(/የሂሳብ እንቅስቃሴ ቁጥርዎ\s*([A-Z0-9]+)/i);
        let senderMatch = text.match(/from account[^)]+\(([^)]+)\)/i) || text.match(/ከ\s+([^(]+)/);

        if (amountMatch && (urlMatch || txnMatch)) {
            amount = parseFloat(amountMatch[1].replace(/,/g, ''));
            txnId = urlMatch ? urlMatch[1] : txnMatch[1];
            if (senderMatch) senderInfo = senderMatch[1].trim();
        }
    }

    if (!txnId || !amount) {
        return res.status(400).json({ error: 'Could not parse SMS format', text: text.substring(0, 200) });
    }

    // Check for duplicate transaction
    let txn = await Transaction.findOne({ txnId });
    if (txn) {
        return res.status(200).json({ message: 'Transaction already processed' });
    }

    // Create new transaction object
    txn = new Transaction({ txnId, amount, senderInfo, status: 'unclaimed', rawSms: text });
    
    // Attempt Auto-Deposit: Telebirr matches by the masked sender phone
    // number in the SMS; CBE has no phone number in its SMS, so it matches
    // by the masked sender account number against a player's self-linked
    // cbeAccountNumber (see bot/index.js's 'pay_cbe' action + cbeLinkState).
    let matchQuery = null;
    let autoClaimedUser = null;
    // Whether this deposit may be credited automatically at all (CBE: only
    // money into our own accounts, never between them)
    let autoAllowed = false;

    if (text.toLowerCase().includes('telebirr') || text.includes('ቴሌብር')) {
        autoAllowed = true;
        let phoneMatch = text.match(/\((?:251|0)?[97]\*+(\d{4})\)/);
        if (phoneMatch) {
            matchQuery = { phoneNumber: new RegExp(`${phoneMatch[1]}$`) };
        }
    } else if (text.includes('CBE') || text.includes('cbe.com.et') || text.includes('ንግድ ባንክ') || text.toLowerCase().includes('cbe')) {
        // CBE shows only the last 4 digits of both accounts:
        //   "...received ETB 20.00 from account 1**1038 (Name) to your account 1**8588."
        // Auto-credit only money received INTO one of our deposit accounts
        // (CBE_ACCOUNT_1/2), and never a transfer between our own accounts.
        // Anything else is still saved below as unclaimed, for the admin to
        // review in the deposit log.
        let acctMatch = text.match(/from account\s+[\d*]*(\d{4})\s*\(/i);
        const toAcctMatch = text.match(/to your account\s+[\d*]*(\d{4})\b/i);
        const ourLast4 = [process.env.CBE_ACCOUNT_1, process.env.CBE_ACCOUNT_2]
            .filter(Boolean).map(a => a.trim().slice(-4));
        const toOurAccount = ourLast4.length === 0 || (toAcctMatch && ourLast4.includes(toAcctMatch[1]));
        const fromOurAccount = acctMatch && ourLast4.includes(acctMatch[1]);

        if (!toOurAccount) {
            console.log(`⚠️ CBE deposit ${txnId} is not to one of our accounts (to ${toAcctMatch ? toAcctMatch[1] : 'unknown'}) — saved for review, not auto-credited`);
        } else if (fromOurAccount) {
            console.log(`⚠️ CBE deposit ${txnId} came from one of our own accounts (${acctMatch[1]}) — saved for review, not auto-credited`);
        } else {
            autoAllowed = true;
            if (acctMatch) {
                matchQuery = { cbeAccountNumber: new RegExp(`${acctMatch[1]}$`) };
            }
        }
    }

    // A sender the admin matched to a player before (by claiming one of their
    // deposits by hand) goes straight to that player — services/depositLinks.js
    let linkUsed = null;
    if (autoAllowed) {
        const link = await depositLinks.findLink(text).catch(err => {
            console.error(`[DepositLink] Lookup failed for ${txnId}:`, err.message);
            return null;
        });
        if (link) {
            const linked = await User.findOne({ telegramId: link.telegramId });
            if (linked) {
                autoClaimedUser = linked;
                linkUsed = link;
            }
        }
    }

    // Otherwise the usual match: the last 4 digits, if exactly one player has them
    if (!autoClaimedUser && matchQuery) {
        const matchingUsers = await User.find(matchQuery);
        if (matchingUsers.length === 1) {
            autoClaimedUser = matchingUsers[0];
        } else {
            console.log(`⚠️ Auto-claim failed for ${txnId}: found ${matchingUsers.length} matching users`);
        }
    }

    if (autoClaimedUser) {
            // Auto claim it!
            txn.status = 'claimed';
            txn.claimedBy = autoClaimedUser.telegramId;
            txn.claimedAt = new Date();
            
            try {
                await txn.save();
            } catch (err) {
                if (err.code === 11000) {
                    return res.status(200).json({ message: 'Transaction already processed' });
                }
                throw err;
            }

            // Real money received via SMS — must count as a deposit, not just a balance bump,
            // so it raises how much this user can later withdraw (see walletService.creditDeposit).
            const result = await walletService.creditDeposit(autoClaimedUser.telegramId, amount);

            console.log(`✅ AUTO-CLAIMED transaction: ${txnId} for ${amount} ETB by ${autoClaimedUser.telegramId}${linkUsed ? ' (remembered sender)' : ''}`);
            if (linkUsed) depositLinks.recordUse(linkUsed._id).catch(() => {});

            // Deposit-bonus promotion, if one is running. A failure here must
            // not undo or hide the deposit itself, which is already credited.
            const bonusInfo = await promotionService.applyDepositBonus(txn, autoClaimedUser.telegramId)
                .catch(err => {
                    console.error(`[Promotion] Bonus failed for ${txnId}:`, err.message);
                    return { bonus: 0, percent: 0 };
                });
            const balance = (bonusInfo.user || result.user).balance;

            // Notify User
            const bot = require('./bot/index');
            try {
                await bot.telegram.sendMessage(
                    autoClaimedUser.telegramId,
                    promotionService.depositNotice(amount, bonusInfo, balance)
                );
            } catch (err) {
                console.error("Could not notify user of auto-deposit:", err.message);
            }

            return res.json({ success: true, txnId, amount, autoClaimed: true, viaLink: !!linkUsed });
    }

    // Save as unclaimed if auto-claim didn't happen
    try {
        await txn.save();
    } catch (err) {
        if (err.code === 11000) {
            return res.status(200).json({ message: 'Transaction already processed' });
        }
        throw err;
    }
    
    console.log(`✅ Saved unclaimed transaction: ${txnId} for ${amount} ETB`);
    res.json({ success: true, txnId, amount, autoClaimed: false });
});

// ============================================
// GAME ENDPOINTS (Protected)
// ============================================

// Buy Cards - Atomic operation to prevent race conditions
app.post('/api/buy-cards', requireTelegramAuth, financialLimiter, async (req, res) => {
    const telegramId = req.user.telegramId;
    const { stake } = req.body;

    // Validate input
    if (!Array.isArray(req.body.cardIds) || req.body.cardIds.length < 1 || req.body.cardIds.length > VIP_CARD_LIMIT) {
        return res.status(400).json({ error: `Invalid card selection (1-${VIP_CARD_LIMIT} cards required)` });
    }

    // Every card number must be a whole number 1-500 in its one canonical
    // spelling, with no repeats — otherwise "07" would buy a second copy of
    // card 7 for another account. Checked before any money moves.
    const cardIds = req.body.cardIds.map(normalizeCardId);
    if (cardIds.some(id => id === null) || new Set(cardIds).size !== cardIds.length) {
        return res.status(400).json({ error: 'Invalid card number' });
    }

    const engine = engines[stake];
    if (!engine) {
        return res.status(400).json({ error: 'Invalid room stake' });
    }

    // Cards that won recently are in their cooldown for everyone. To the
    // player this looks exactly like another player buying it first.
    const lockedWanted = cardIds.filter(id => engine.lockedCards.has(id));
    if (lockedWanted.length > 0) {
        for (const id of lockedWanted) await engine.revealLockedCard(id);
        return res.status(400).json({ error: 'Some cards are already taken by another player' });
    }

    // A card another player (or a robot mid-purchase) has selected is theirs
    // until they buy or release it — the first to select it, not the first
    // to press buy, gets it
    if (engine.cardsHeldByOthers(cardIds, telegramId).length > 0) {
        return res.status(400).json({ error: 'Some cards are already taken by another player' });
    }

    const game = await Game.findById(engine.currentGameId);
    if (!game || game.status !== 'waiting') {
        return res.status(400).json({ error: 'Game not accepting purchases' });
    }

    const totalCost = game.stakePerCard * cardIds.length;

    // Look up the full user to check VIP card limit before spending money
    const userDoc = await User.findOne({ telegramId }).select('phoneNumber').lean();
    const maxCards = cardLimitFor(userDoc) ?? maxCardsPerPlayer(game.stakePerCard);

    // Fast pre-check on card limit before the deduct — avoids a deduct+refund
    // round-trip in the common case where the player is already at their limit
    const userExistingCardsFast = game.cards.filter(c => c.ownerId === telegramId).length;
    if (userExistingCardsFast + cardIds.length > maxCards) {
        return res.status(400).json({ error: `Maximum ${maxCards} cards per player per game` });
    }

    // ATOMIC balance deduction - prevents race conditions
    const result = await walletService.deductBalance(telegramId, totalCost);
    
    if (!result.success) {
        return res.status(400).json({ error: result.error });
    }
    
    const user = result.user;

    // realFraction: proportion of this purchase funded by real (deposited) money.
    // Stored on every card now so creditWin() can enforce the correct payout rule:
    //   real-money card → 100 % of win is withdrawable
    //   bonus-money card → WIN_WITHDRAWABLE_PERCENT is withdrawable (currently 100 %)
    const realFraction = totalCost > 0
        ? Math.min(1, (result.deductFromReal || 0) / totalCost)
        : 0;

    // Fast pre-check against the snapshot we already read (friendly error,
    // avoids a wasted deduct/refund round-trip in the common case)
    const takenByOthers = game.cards.filter(c => cardIds.includes(c.cardId) && c.ownerId !== telegramId);
    if (takenByOthers.length > 0) {
        await walletService.addBalance(telegramId, totalCost);
        return res.status(400).json({ error: 'Some cards are already taken by another player' });
    }

    // Check max card limit per user per game (re-check after deduct using atomic $expr below)
    const userExistingCards = game.cards.filter(c => c.ownerId === telegramId).length;
    if (userExistingCards + cardIds.length > maxCards) {
        await walletService.addBalance(telegramId, totalCost);
        return res.status(400).json({ error: `Maximum ${maxCards} cards per player per game` });
    }

    // Generate the cards to add
    const newCards = cardIds.map(cardId => {
        const ownerName = user.username ? `@${user.username}` : (user.phoneNumber || `Player-${user.telegramId.slice(-4)}`);
        const c = generateCard(user.telegramId, ownerName, cardId, game.cardSalt);
        c.realFraction = realFraction; // stamp funding source for payout calculation
        return c;
    });

    // Atomic write: guards against a card being taken by a concurrent buyer
    // (human or bot) in the gap between our read above and this write. A
    // read-then-game.save() here would silently overwrite (lose) whatever
    // another concurrent buyer had just pushed, since a full-document save
    // sends the whole in-memory cards array — draining that buyer's wallet
    // for a card that vanishes from the game and desyncing totalStake from
    // what was actually collected, which would throw off the 20% commission
    // math. $push + $inc, gated on none of these cardIds existing yet,
    // makes this exactly as race-safe as the bot purchase path.
    // The per-player card limit is checked in the same write ($expr), so
    // several buy requests sent at once can't add up past it.
    const updatedGame = await Game.findOneAndUpdate(
        {
            _id: game._id,
            status: 'waiting',
            'cards.cardId': { $nin: cardIds },
            $expr: {
                $lte: [
                    { $size: { $filter: { input: '$cards', cond: { $eq: ['$$this.ownerId', telegramId] } } } },
                    maxCards - cardIds.length
                ]
            }
        },
        { $push: { cards: { $each: newCards } }, $inc: { totalStake: totalCost } },
        { returnDocument: 'after' }
    );

    if (!updatedGame) {
        // Lost the race for one of these cards, hit the card limit through a
        // parallel request, or the game moved on — refund
        await walletService.addBalance(telegramId, totalCost);
        const current = await Game.findById(game._id).select('cards.ownerId').lean();
        const ownedNow = current ? current.cards.filter(c => c.ownerId === telegramId).length : 0;
        if (ownedNow + cardIds.length > maxCards) {
            return res.status(400).json({ error: `Maximum ${maxCards} cards per player per game` });
        }
        return res.status(400).json({ error: 'Some cards are already taken by another player' });
    }

    res.json({ success: true, cards: newCards, balance: user.balance });
});

// ============================================
// AGENT API (for an agent web panel)
// ============================================
// Same service functions as the agent bot. Telegram initData proves who the
// caller is; an agent can only read or act on their own record.
const requireSelf = (req, res, next) => {
    if (String(req.user?.telegramId) !== String(req.params.telegramId)) {
        return res.status(403).json({ error: 'You can only access your own agent account' });
    }
    next();
};

app.get('/api/agent/:telegramId/stats', requireTelegramAuth, requireSelf, async (req, res) => {
    try {
        const stats = await agentService.getAgentStats(req.params.telegramId);
        if (!stats || !stats.isAgent) return res.status(404).json({ error: 'Not an agent' });
        res.json(stats);
    } catch (err) {
        res.status(500).json({ error: 'Failed to load agent stats' });
    }
});

app.post('/api/agent/:telegramId/withdraw', requireTelegramAuth, requireSelf, financialLimiter, async (req, res) => {
    try {
        const { amount, accountDetail } = req.body || {};
        const result = await agentService.requestAgentWithdrawal({
            telegramId: req.params.telegramId,
            amount,
            accountDetail,
            username: req.user.username
        });
        if (!result.success) {
            const status = result.error === 'FAILED' ? 500 : 400;
            return res.status(status).json({ error: result.error, minimum: agentService.AGENT_MIN_WITHDRAWAL });
        }
        const w = result.withdrawal;
        bot.notifyAdmin(
            `🚨 አዲስ የኤጀንት ገንዘብ ማውጫ ጥያቄ! (New AGENT Withdrawal Request)\n\n` +
            `🆔 ID: ${w.telegramId}\n💰 መጠን: ${w.amount} ብር\n📱 ዘዴ: ${w.method}\n📍 አድራሻ: ${w.accountDetail}\n\n` +
            `⏳ ለማፅደቅ / ለመታገድ ወደ Admin Dashboard ይግቡ\n#WD-${w._id}`
        );
        res.json({ success: true, withdrawal: w, agentBalance: result.agentBalance });
    } catch (err) {
        res.status(500).json({ error: 'Withdrawal request failed' });
    }
});

// Agent wallet -> the agent's own game wallet (real, withdrawable money)
app.post('/api/agent/:telegramId/to-game-wallet', requireTelegramAuth, requireSelf, financialLimiter, async (req, res) => {
    try {
        const result = await agentService.moveAgentToGameWallet(req.params.telegramId, req.body?.amount);
        if (!result.success) return res.status(400).json({ error: result.error, minimum: agentService.AGENT_MIN_TO_GAME });
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: 'Transfer failed' });
    }
});

// Session restore: after a mini-app reload the client has lost its room and
// cards, so this finds the live game (if any) the player still holds cards in.
app.post('/api/active-game', requireTelegramAuth, async (req, res) => {
    try {
        const telegramId = req.user.telegramId;
        let found = null;

        for (const stake of STAKES) {
            const engine = engines[stake];
            if (!engine || !engine.currentGameId) continue;

            const game = await Game.findById(engine.currentGameId).lean();
            if (!game || !['waiting', 'active', 'settling'].includes(game.status)) continue;

            const cards = game.cards.filter(c => c.ownerId === telegramId);
            if (cards.length === 0) continue;

            found = { stake, cards, status: game.status };
            // A running game wins over a waiting one if the player somehow has both
            if (game.status !== 'waiting') break;
        }

        res.json(found ? { success: true, ...found } : { success: false });
    } catch (err) {
        console.error('[active-game] error:', err.message);
        res.status(500).json({ success: false, error: 'Failed to load active game' });
    }
});

// Mark Number on Card — marks the number on EVERY card owned by the player
// that contains it, so duplicate numbers across multiple cards sync at once
app.post('/api/mark-number', requireTelegramAuth, gameLimiter, async (req, res) => {
    const telegramId = req.user.telegramId;
    const { cardId, number, stake } = req.body;
    
    const engine = engines[stake];
    if (!engine) {
        return res.status(400).json({ error: 'Invalid room stake' });
    }

    const game = await Game.findById(engine.currentGameId);
    // 'settling' is allowed: no new numbers come during it, and a player who
    // also completed a line must be able to tap the last called number so they
    // can claim and share the win.
    if (!game || !['active', 'settling'].includes(game.status)) {
        return res.status(400).json({ error: 'Game not active' });
    }

    // Check if number was drawn
    if (!game.drawnNumbers.includes(number)) {
        return res.status(400).json({ error: 'Number not drawn yet' });
    }

    // Validate ownership of the tapped card
    const ownsCard = game.cards.some(c => c.cardId === String(cardId) && c.ownerId === telegramId && c.numbers.includes(number));
    if (!ownsCard) {
        return res.status(404).json({ error: 'Card not found or not owned by you' });
    }

    // Atomic multi-mark: add the number to every owned card that has it
    const updateResult = await Game.findOneAndUpdate(
        { _id: game._id },
        { $addToSet: { "cards.$[c].markedNumbers": number } },
        {
            arrayFilters: [{ "c.ownerId": telegramId, "c.numbers": number }],
            returnDocument: 'after'
        }
    );

    if (!updateResult) {
        return res.status(404).json({ error: 'Card not found or not owned by you' });
    }

    const cardsMarks = updateResult.cards
        .filter(c => c.ownerId === telegramId && c.numbers.includes(number))
        .map(c => ({ cardId: c.cardId, markedNumbers: c.markedNumbers }));

    const tapped = cardsMarks.find(m => m.cardId === String(cardId));
    res.json({ success: true, cardsMarks, markedNumbers: tapped ? tapped.markedNumbers : [] });
});

// Claim Bingo
app.post('/api/claim-bingo', requireTelegramAuth, gameLimiter, async (req, res) => {
    const telegramId = req.user.telegramId;
    const { cardId, stake } = req.body;

    const engine = engines[stake];
    if (!engine) {
        return res.status(400).json({ error: 'Invalid room stake' });
    }

    // Players are judged on their saved marks only (see claimBingoCorrect)
    const result = await engine.claimBingoCorrect(engine.currentGameId, cardId, telegramId);
    
    if (result.success) {
        res.json(result);
    } else {
        res.status(400).json(result);
    }
});

// Cancel & Refund — allowed only during countdown with no other players
app.post('/api/cancel-refund', requireTelegramAuth, async (req, res) => {
    const telegramId = req.user.telegramId;
    const { stake } = req.body;

    const engine = engines[stake];
    if (!engine) {
        return res.status(400).json({ error: 'Invalid room stake' });
    }

    const result = await engine.cancelAndRefund(engine.currentGameId, telegramId, stake);
    if (result.success) {
        res.json(result);
    } else {
        res.status(400).json(result);
    }
});

// ============================================
// ADMIN API ROUTES
// ============================================
const adminRouter = require('./routes/admin');
app.use('/api/admin', adminLimiter, adminRouter);

// ============================================
// CATCH-ALL ROUTE
// ============================================
app.use((req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.sendFile(path.join(__dirname, '../frontend/dist/index.html'));
});

// ============================================
// START SERVER
// ============================================
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`🚀 Backend running on port ${PORT}`);
    console.log(`📡 Environment: ${process.env.NODE_ENV || 'development'}`);
});
