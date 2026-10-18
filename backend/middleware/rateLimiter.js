/**
 * Rate Limiting Middleware
 * Protects against DDoS and abuse
 */

const rateLimit = require('express-rate-limit');

// General API rate limiter - 10000 requests per 15 minutes per IP
const generalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 10000,
    message: { error: 'Too many requests, please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
        // Use Telegram ID if available, otherwise IP
        return req.user?.telegramId || req.ip;
    }
});

// Strict rate limiter for financial operations - 10 requests per minute
const financialLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 10,
    message: { error: 'Too many financial requests. Please wait.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
        return req.user?.telegramId || req.ip;
    }
});

// Game actions rate limiter - 10000 requests per minute (allows fast tapping on multiple cards)
const gameLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10000,
    message: { error: 'Too many game actions. Please slow down.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
        return req.user?.telegramId || req.ip;
    }
});

// SMS Webhook rate limiter - 20 requests per minute (legitimate SMS volume)
const webhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    message: { error: 'Webhook rate limit exceeded.' },
    standardHeaders: true,
    legacyHeaders: false,
    // Use IP only for webhooks
    keyGenerator: (req) => req.ip
});

// Help chat (AI) rate limiter - 6 questions per minute per player. Every
// question is a paid AI call, so this is deliberately tight; /api/chat also
// enforces a daily cap per player.
const chatLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 6,
    message: { error: 'Too many questions. Please wait a moment.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
        return req.user?.telegramId || req.ip;
    }
});

// Admin API rate limiter - 60 requests per minute
const adminLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    message: { error: 'Admin rate limit exceeded.' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => req.ip
});

module.exports = {
    generalLimiter,
    financialLimiter,
    gameLimiter,
    webhookLimiter,
    chatLimiter,
    adminLimiter
};
