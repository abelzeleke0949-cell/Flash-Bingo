/**
 * Admin broadcast to every player's Telegram chat.
 *
 * Telegram lets a bot send about 30 messages a second in total, so a
 * broadcast to thousands of players takes minutes however it's sent. To make
 * it arrive as early as possible for the players who matter:
 *   - messages go out at a steady ~28/second, one every SEND_INTERVAL_MS,
 *     instead of in batches that each wait for their slowest message plus a
 *     second;
 *   - players who played recently get it first;
 *   - robots (no real chat) and players who blocked the bot are skipped, so
 *     they don't use up sending slots;
 *   - a "too many requests" answer pauses sending for the time Telegram asks
 *     and retries that message, instead of dropping it.
 */

const mongoose = require('mongoose');
const User = require('../models/User');
const Game = require('../models/Game');

const SEND_INTERVAL_MS = 35;   // ~28 messages a second, just under Telegram's ~30
const MAX_IN_FLIGHT = 30;      // if Telegram slows down, don't pile up requests
const MAX_RETRIES = 3;
const RECENT_DAYS = 3;         // "played recently" = held a card in this many days

const DAY_MS = 24 * 60 * 60 * 1000;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Real players to send to, the ones who played in the last RECENT_DAYS first
async function broadcastRecipients() {
    const users = await User.find(
        { telegramId: { $exists: true, $ne: null }, isBot: { $ne: true }, botBlocked: { $ne: true } },
        'telegramId username phoneNumber'
    ).lean();

    // Games have no date field, but an ObjectId carries its creation time
    const since = mongoose.Types.ObjectId.createFromTime(Math.floor((Date.now() - RECENT_DAYS * DAY_MS) / 1000));
    const recent = new Set(await Game.distinct('cards.ownerId', { _id: { $gte: since } }).catch(() => []));
    return [
        ...users.filter(u => recent.has(u.telegramId)),
        ...users.filter(u => !recent.has(u.telegramId))
    ];
}

// The player blocked the bot or deleted their account — sending again is pointless
function isUnreachable(err) {
    const code = err.response?.error_code ?? err.code;
    const text = err.response?.description || err.description || err.message || '';
    return code === 403 || (code === 400 && /chat not found|user is deactivated/i.test(text));
}

/**
 * Sends `makeText(user)` with `extra` to every user in `recipients`.
 * With `photo` (a Buffer), each player gets the image with the text as its
 * caption. The image is uploaded once, with the first message that gets
 * through; everyone after that is sent Telegram's file_id for it, so the
 * broadcast isn't slowed down by re-uploading.
 * @returns {Promise<{sent: number, failed: number, blocked: number}>}
 */
async function sendBroadcast(telegram, recipients, makeText, extra, photo = null) {
    const stats = { sent: 0, failed: 0, blocked: 0 };
    const unreachable = [];
    const inFlight = new Set();
    let photoFileId = null;
    const deliver = async (user) => {
        if (!photo) return telegram.sendMessage(user.telegramId, makeText(user), extra);
        const result = await telegram.sendPhoto(
            user.telegramId,
            photoFileId || { source: photo },
            { ...extra, caption: makeText(user) }
        );
        if (!photoFileId) {
            const sizes = result?.photo || [];
            photoFileId = sizes.length ? sizes[sizes.length - 1].file_id : null;
        }
    };
    // Set from Telegram's retry_after; every send waits for it
    let pausedUntil = 0;
    const waitForPause = async () => {
        const wait = pausedUntil - Date.now();
        if (wait > 0) await sleep(wait);
    };

    const sendOne = async (user) => {
        for (let attempt = 1; ; attempt++) {
            await waitForPause();
            try {
                await deliver(user);
                stats.sent++;
                return;
            } catch (err) {
                const code = err.response?.error_code ?? err.code;
                if (isUnreachable(err)) {
                    stats.blocked++;
                    unreachable.push(user.telegramId);
                    return;
                }
                if (attempt <= MAX_RETRIES && code === 429) {
                    const retryAfterMs = (err.response?.parameters?.retry_after || 1) * 1000;
                    pausedUntil = Math.max(pausedUntil, Date.now() + retryAfterMs);
                    continue;
                }
                // Network hiccup or Telegram server error — worth another try
                if (attempt <= MAX_RETRIES && (typeof code !== 'number' || code >= 500)) {
                    await sleep(1000 * attempt);
                    continue;
                }
                stats.failed++;
                return;
            }
        }
    };

    for (const user of recipients) {
        await waitForPause();
        while (inFlight.size >= MAX_IN_FLIGHT) await Promise.race(inFlight);
        const sending = sendOne(user).finally(() => inFlight.delete(sending));
        inFlight.add(sending);
        // Until the image is on Telegram's side, send one at a time so it is
        // uploaded only once
        if (photo && !photoFileId) await sending;
        await sleep(SEND_INTERVAL_MS);
    }
    await Promise.all(inFlight);

    // Skipped by later broadcasts; cleared when the player comes back to the bot
    if (unreachable.length > 0) {
        await User.updateMany(
            { telegramId: { $in: unreachable }, botBlocked: { $ne: true } },
            { $set: { botBlocked: true, botBlockedAt: new Date() } }
        )
            .catch(err => console.error('[Broadcast] could not mark unreachable players:', err.message));
    }
    return stats;
}

// Broadcast image from the dashboard: a data URL ("data:image/png;base64,...").
// Telegram photos must be JPEG, PNG or WebP and at most 10 MB.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// Telegram allows 1024 characters in a photo caption; the greeting line
// ("👋 ሰላም <name>፣") is added in front of the admin's text
const MAX_CAPTION_TEXT = 900;

// Returns { buffer } for a valid image, or { error } saying what's wrong
function parseImageDataUrl(dataUrl) {
    const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
    if (!match) return { error: 'Image must be a JPG, PNG or WebP file' };
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length === 0) return { error: 'Image is empty' };
    if (buffer.length > MAX_IMAGE_BYTES) return { error: 'Image is larger than 10 MB' };
    return { buffer };
}

module.exports = { broadcastRecipients, sendBroadcast, parseImageDataUrl, SEND_INTERVAL_MS, MAX_IMAGE_BYTES, MAX_CAPTION_TEXT };
