/**
 * Telegram WebApp Authentication Middleware
 * Validates HMAC-SHA256 signature from Telegram Mini Apps
 */

const crypto = require('crypto');

/**
 * Verify Telegram WebApp initData signature
 * @param {string} initData - The raw initData string from Telegram.WebApp
 * @param {string} botToken - Your Telegram Bot Token
 * @returns {object|null} - Parsed user data if valid, null if invalid
 */
function verifyTelegramWebApp(initData, botToken) {
    if (!initData || !botToken) return null;
    
    try {
        const urlParams = new URLSearchParams(initData);
        const hash = urlParams.get('hash');
        
        if (!hash) return null;
        
        // Remove hash from params for verification
        urlParams.delete('hash');
        
        // Sort parameters alphabetically and create data-check string
        const params = Array.from(urlParams.entries())
            .map(([key, val]) => `${key}=${val}`)
            .sort()
            .join('\n');
        
        // Create secret key from bot token
        const secretKey = crypto
            .createHmac('sha256', 'WebAppData')
            .update(botToken)
            .digest();
        
        // Calculate expected hash
        const calculatedHash = crypto
            .createHmac('sha256', secretKey)
            .update(params)
            .digest('hex');
        
        // Timing-safe comparison to prevent timing attacks
        const hashBuf = Buffer.from(hash, 'hex');
        const calcBuf = Buffer.from(calculatedHash, 'hex');
        if (hashBuf.length !== calcBuf.length || !crypto.timingSafeEqual(hashBuf, calcBuf)) {
            console.error('Telegram HMAC verification failed');
            return null;
        }

        // Validate auth_date is not stale (reject if older than 24 hours)
        const authDateStr = urlParams.get('auth_date');
        if (authDateStr) {
            const authTimestamp = parseInt(authDateStr, 10);
            if (isNaN(authTimestamp)) {
                console.error('Invalid auth_date format');
                return null;
            }
            const now = Math.floor(Date.now() / 1000);
            const MAX_AUTH_AGE = 86400; // 24 hours
            if (now - authTimestamp > MAX_AUTH_AGE) {
                console.error('Telegram auth_date expired (>24h)');
                return null;
            }
        }
        
        // Parse and return user data
        const userJson = urlParams.get('user');
        if (userJson) {
            const userData = JSON.parse(userJson);
            return {
                telegramId: userData.id?.toString(),
                username: userData.username,
                firstName: userData.first_name,
                lastName: userData.last_name,
                authDate: authDateStr,
                queryId: urlParams.get('query_id')
            };
        }
        
        return null;
    } catch (error) {
        console.error('Telegram verification error:', error.message);
        return null;
    }
}

/**
 * Middleware to require Telegram WebApp authentication
 * Use this on all protected API endpoints
 */
// Local testing outside Telegram: trust a telegramId sent in the request
// body instead of signed initData. Anyone could then act as any player, so it
// needs an explicit SKIP_AUTH=true and never runs with NODE_ENV=production.
// NODE_ENV=development alone no longer turns it on.
function authBypassEnabled() {
    return process.env.SKIP_AUTH === 'true' && process.env.NODE_ENV !== 'production';
}

function requireTelegramAuth(req, res, next) {
    const botToken = process.env.BOT_TOKEN;

    // Get initData from Authorization header or body
    let initData = req.headers['authorization']?.replace('Bearer ', '') ||
                   req.headers['x-telegram-init-data'] ||
                   req.body?.initData;

    if (!initData && authBypassEnabled() && req.body?.telegramId) {
        console.warn('⚠️ DEV MODE: Skipping HMAC verification. DO NOT USE IN PRODUCTION!');
        req.user = { telegramId: req.body.telegramId };
        return next();
    }
    
    if (!initData) {
        return res.status(401).json({ 
            error: 'Authentication required',
            message: 'Missing Telegram authorization data'
        });
    }
    
    const userData = verifyTelegramWebApp(initData, botToken);
    
    if (!userData || !userData.telegramId) {
        return res.status(401).json({ 
            error: 'Authentication failed',
            message: 'Invalid or expired Telegram authorization'
        });
    }
    
    // Attach user data to request
    req.user = userData;
    next();
}

/**
 * Optional auth middleware - attaches user if valid, but doesn't require it
 */
function optionalTelegramAuth(req, res, next) {
    const botToken = process.env.BOT_TOKEN;
    const initData = req.headers['authorization']?.replace('Bearer ', '') || 
                     req.headers['x-telegram-init-data'] ||
                     req.body?.initData;
    
    if (initData) {
        const userData = verifyTelegramWebApp(initData, botToken);
        if (userData) {
            req.user = userData;
        }
    }
    
    next();
}

/**
 * Admin authentication middleware using API key
 */
function requireAdminAuth(req, res, next) {
    const adminKey = req.headers['x-admin-key'] || req.body?.adminKey || req.query?.adminKey;
    
    if (!adminKey) {
        return res.status(401).json({ error: 'Admin key required' });
    }
    
    const expectedKey = process.env.ADMIN_KEY;
    if (!expectedKey) {
        return res.status(403).json({ error: 'Admin key not configured in environment' });
    }
    
    const inputBuf = Buffer.from(String(adminKey), 'utf8');
    const expectedBuf = Buffer.from(String(expectedKey), 'utf8');
    
    // Timing-safe comparison with length validation to prevent RangeError
    if (inputBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(inputBuf, expectedBuf)) {
        return res.status(403).json({ error: 'Invalid admin key' });
    }
    
    next();
}

/**
 * SMS Webhook authentication middleware
 */
function requireWebhookAuth(req, res, next) {
    const providedSecret = req.headers['x-webhook-secret'] || req.query.secret;
    const expectedSecret = process.env.WEBHOOK_SECRET;

    if (!expectedSecret) {
        console.error('⛔ FATAL: WEBHOOK_SECRET not configured! Rejecting webhook for security.');
        return res.status(500).json({ error: 'Server configuration error' });
    }

    if (!providedSecret) {
        console.error('⛔ Unauthorized webhook attempt: missing secret.');
        return res.status(401).json({ error: 'Unauthorized webhook' });
    }

    // Timing-safe comparison
    const inputBuf = Buffer.from(String(providedSecret), 'utf8');
    const expectedBuf = Buffer.from(String(expectedSecret), 'utf8');
    if (inputBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(inputBuf, expectedBuf)) {
        console.error('⛔ Unauthorized webhook attempt rejected.');
        return res.status(401).json({ error: 'Unauthorized webhook' });
    }

    next();
}

module.exports = {
    authBypassEnabled,
    verifyTelegramWebApp,
    requireTelegramAuth,
    optionalTelegramAuth,
    requireAdminAuth,
    requireWebhookAuth
};
