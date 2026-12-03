/**
 * Remembered deposit senders.
 *
 * The SMS auto-claim (index.js /api/sms-webhook) matches a deposit to a
 * player by the last 4 digits of their registered phone (Telebirr) or linked
 * CBE account. When that fails — the player paid from someone else's phone or
 * account, or the digits match several players — the admin claims it by hand.
 * That claim also remembers the sender (provider + last 4 digits + name in
 * the SMS), and every later deposit from the same sender is credited to the
 * same player automatically. Both the name and the digits must match, so a
 * different person whose number ends in the same 4 digits isn't caught.
 *
 * Claiming a remembered sender's deposit for a different player moves the
 * link to that player. The admin can remove a link from the Deposits tab.
 */

const DepositLink = require('../models/DepositLink');

function providerOf(text) {
    const lower = String(text || '').toLowerCase();
    if (lower.includes('telebirr') || text.includes('ቴሌብር')) return 'telebirr';
    if (text.includes('CBE') || lower.includes('cbe') || text.includes('ንግድ ባንክ')) return 'cbe';
    return null;
}

const normalizeName = (name) => String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();

// { provider, last4, name } of an SMS's sender, or null if it can't be read
function parseDepositSource(text) {
    if (!text) return null;
    const provider = providerOf(text);
    let last4 = null;
    let name = null;
    if (provider === 'telebirr') {
        last4 = (text.match(/\((?:251|0)?[97]\*+(\d{4})\)/) || [])[1];
        name = (text.match(/from\s+([^(]+)\s*\(/i) || text.match(/ከ\s+([^(]+)\s*\(/) || [])[1];
    } else if (provider === 'cbe') {
        last4 = (text.match(/from account\s+[\d*]*(\d{4})\s*\(/i) || [])[1];
        name = (text.match(/from account[^)]+\(([^)]+)\)/i) || [])[1];
    }
    name = normalizeName(name);
    if (!provider || !last4 || !name) return null;
    return { provider, last4, name };
}

const keyOf = (src) => `${src.provider}:${src.last4}:${src.name}`;

// The remembered player for this SMS's sender, or null
async function findLink(text) {
    const src = parseDepositSource(text);
    if (!src) return null;
    return DepositLink.findOne({ key: keyOf(src) }).lean();
}

// Remember (or move) the link from this SMS's sender to `telegramId`.
// Returns the link, or null if the SMS doesn't show a name and digits.
async function rememberLink(text, telegramId) {
    const src = parseDepositSource(text);
    if (!src) return null;
    return DepositLink.findOneAndUpdate(
        { key: keyOf(src) },
        {
            $set: { provider: src.provider, last4: src.last4, senderName: src.name, telegramId: String(telegramId) },
            $setOnInsert: { createdAt: new Date() }
        },
        { upsert: true, returnDocument: 'after' }
    ).lean();
}

async function recordUse(linkId) {
    await DepositLink.updateOne({ _id: linkId }, { $set: { lastUsedAt: new Date() }, $inc: { uses: 1 } });
}

module.exports = { parseDepositSource, findLink, rememberLink, recordUse, normalizeName };
