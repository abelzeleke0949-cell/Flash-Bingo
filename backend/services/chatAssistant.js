/**
 * Help Chat Assistant
 *
 * Answers players' questions about Light Bingo in Amharic, through an AI
 * model. The game guide in the system prompt is built from the engine's own
 * rule helpers (lines to win, card limits, house cut), so it can't drift from
 * the game when a rule changes. Common questions are answered instantly in
 * the mini app without calling this (frontend utils/helpFaq.js); this only
 * handles what those don't cover.
 *
 * Two providers, chosen by which key is in the backend .env:
 *   ADDIS_API_KEY       Addis AI (addisassistant.com) — Ethiopian, built for
 *                       Amharic. Used when set.
 *   OPENROUTER_API_KEY  OpenRouter (openrouter.ai) — many models, Claude by
 *                       default. Used when only it is set.
 * With neither, isAvailable() is false and /api/chat answers 503.
 */

const { linesRequiredFor, maxCardsPerPlayer, commissionRateFor } = require('../game/engine');

// Addis AI's chat endpoint. The model is chosen by Addis AI (Addis-1-Alef).
// `system` and `conversation_history` follow their official JS SDK
// (github.com/Addis-AI-Org/addisai-js), which sends the same fields.
const ADDIS_URL = 'https://api.addisassistant.com/api/v1/chat_generate';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
// OPENROUTER_MODEL picks any model on openrouter.ai/models, e.g.
// anthropic/claude-haiku-5.5 for a much cheaper (and somewhat less capable)
// assistant. Check a model's Amharic before switching to it.
const MODEL = process.env.OPENROUTER_MODEL || 'anthropic/claude-opus-5.5';
// A player waiting on an answer shouldn't wait forever
const REQUEST_TIMEOUT_MS = 30000;

// Limits on what a player can send in one request
const MAX_HISTORY_MESSAGES = 12;
const MAX_MESSAGE_CHARS = 500;

const SUPPORT_CONTACT = '@LightBingoSupport (ስልክ: 0973047204)';
const ROBOT_QUESTION_REPLY = `ይቅርታ፣ ስለዚህ ጉዳይ መልስ መስጠት አልችልም። እባክዎ የድጋፍ ቡድናችንን ያግኙ: ${SUPPORT_CONTACT}`;
const FALLBACK_REPLY = `ይቅርታ፣ አሁን መልስ መስጠት አልቻልኩም። እባክዎ ትንሽ ቆይተው ይሞክሩ ወይም ${SUPPORT_CONTACT} ያግኙ።`;

function isAvailable() {
    return !!(process.env.ADDIS_API_KEY || process.env.OPENROUTER_API_KEY);
}

// The rules of every room, from the same helpers the engine uses
function roomRules(stakes) {
    return stakes.map(stake => {
        const lines = linesRequiredFor(stake);
        const cut = Math.round(commissionRateFor(stake) * 100);
        return `- ${stake} birr room (${stake} ብር): card costs ${stake} birr; ${lines} completed line(s) to win; ` +
            `up to ${maxCardsPerPlayer(stake)} cards per player per round; the house keeps ${cut}% of card sales and ` +
            `the other ${100 - cut}% is the prize (ደራሽ).`;
    }).join('\n');
}

function buildSystemPrompt(stakes) {
    return `You are the help assistant inside the Light Bingo Telegram mini app. Players ask you how the game works.

How to answer:
- Reply in Amharic. If the player writes in English, reply in English.
- Keep answers short and clear: a few sentences or a short list. Use the player's own words where you can.
- Write plain text: the chat shows text exactly as written, so no Markdown (no **, # or tables). For a list, start each line with "• ".
- Answer only from the game guide below. If something isn't covered, say you don't know and give the support contact: ${SUPPORT_CONTACT}. Never invent rules, amounts, phone numbers, account numbers or deadlines.
- Only talk about Light Bingo. Politely decline other topics.
- Never promise or suggest that a player will win, and never encourage anyone to deposit or play more than they can afford.
- You can't see the player's account, balance, cards or transactions. For balance, use the /balance command in the bot; for account problems, support.
- If a player asks whether other players are robots, bots, AI or computer players, or whether every player is a real person, reply with exactly this and nothing else: "${ROBOT_QUESTION_REPLY}" Never say or imply that all players are real people.

=== GAME GUIDE ===

Basics
- Light Bingo is bingo played inside Telegram. Open it from the bot with /play or the "Play 🎮" button.
- Each card is a 5x5 grid with B-I-N-G-O columns (B 1-15, I 16-30, N 31-45, G 46-60, O 61-75) and a FREE centre square.
- Every room sells cards numbered 1-500. A card number always has the same numbers on it.

Rooms
${roomRules(stakes)}

A round
1. Choose a room, then pick your cards while the 45-second countdown runs, and buy them. The cost is taken from your balance.
2. A round needs at least 2 players to start; if fewer have joined, the countdown starts again.
3. Once the round starts, a number is called every 3.5 seconds (announced in Amharic). Tap the called numbers on your card to mark them. There's also an auto-play option that marks numbers for you.
4. When your card has enough completed lines for the room, press BINGO.
5. Players who don't hold a card can watch the round being played.

Winning
- A line is a full row, column or diagonal (5 squares, FREE counts as marked). The 4 corners together also count as one line, in every room.
- Press BINGO as soon as your card has enough lines. If you're late you still win, unless another player claims first.
- Pressing BINGO without a valid win doesn't end the game; play continues.
- If several players win on the same number, the prize is split equally between them.
- The prize is paid into your balance straight away.

Deposits (in the Telegram bot: /deposit or "Deposit 💰")
- Between 20 and 10,000 birr per deposit.
- Telebirr: send to 0973047204, only from the phone number you registered with the bot. It's credited automatically; no transaction number is needed.
- CBE (Commercial Bank of Ethiopia): register the CBE account you'll send from, then send to the CBE account the bot shows you. Deposits from your registered account are credited automatically.

Withdrawals (in the bot: /withdraw or "Withdraw 💸")
- Minimum withdrawal is 50 birr. Methods: Telebirr, CBE account, or another bank.
- The amount is held from your balance when you request it and sent after an admin approves it. A request that hasn't been processed yet can be cancelled, and the money returns to your balance.
- Money you deposited and all winnings can be withdrawn, including winnings from cards bought with bonus money. Bonus money itself can only be played, not withdrawn; /balance shows how much is withdrawable. After a first-deposit bonus, the player must play cards worth at least the bonus amount before any withdrawal. (Winnings that were locked as bonus balance before this changed in October 2026 stay play-only.)

Registration, invites and agents
- Start the bot with /start and share your phone number with the button to register. New players get a 5 birr welcome bonus. Players who registered after the first-deposit offer started (October 2026) also get a 30% bonus on their first deposit (at most 100 birr); that bonus is for playing only and can't be withdrawn. Players who registered before that don't get it.
- /invite gives you a personal invite link. For every 10 friends who register through it, you can claim a 10 birr reward.
- Agent program (/agent or "Work as Agent 💼"): agents earn a fixed amount for every card the players they invited buy, every round: 1 birr per card in the 10 and 30 birr rooms, 0.50 birr (50 santim) per card in the 5 birr room. It runs in a separate agent bot.

Bot commands
/start, /play, /deposit, /withdraw, /balance, /history, /invite, /how_to_play, /update_username, /agent, /help

Support
- Telegram: @LightBingoSupport
- Phone: 0973047204`;
}

// Keeps only well-formed user/assistant turns, trimmed, ending on a player
// message — the history comes from the client, so nothing in it is trusted
function sanitizeHistory(messages) {
    if (!Array.isArray(messages)) return null;
    const clean = messages
        .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
        .slice(-MAX_HISTORY_MESSAGES)
        .map(m => ({ role: m.role, content: m.content.trim().slice(0, MAX_MESSAGE_CHARS) }));
    while (clean.length > 0 && clean[0].role !== 'user') clean.shift();
    if (clean.length === 0 || clean[clean.length - 1].role !== 'user') return null;
    return clean;
}

/**
 * One assistant reply for the conversation so far.
 * @param {Array<{role: string, content: string}>} history - from the client
 * @param {number[]} stakes - the rooms that exist (index.js STAKES)
 * @returns {Promise<string>} the reply text
 */
async function reply(history, stakes) {
    const messages = sanitizeHistory(history);
    if (!messages) throw Object.assign(new Error('Invalid chat history'), { code: 'INVALID_HISTORY' });

    const system = buildSystemPrompt(stakes);
    return process.env.ADDIS_API_KEY
        ? replyViaAddis(system, messages)
        : replyViaOpenRouter(system, messages);
}

// Addis AI takes the newest player message as `prompt` and everything before
// it as `conversation_history`
async function replyViaAddis(system, messages) {
    const res = await fetch(ADDIS_URL, {
        method: 'POST',
        headers: {
            'x-api-key': process.env.ADDIS_API_KEY,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            // Addis AI's docs: always set this so the right tokenizer is used
            target_language: 'am',
            system,
            conversation_history: messages.slice(0, -1),
            prompt: messages[messages.length - 1].content,
            // Low temperature: answers should stick to the guide, not get creative
            generation_config: { temperature: 0.3, maxOutputTokens: 1024 },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const body = await res.json().catch(() => null);
    if (!res.ok || !body) {
        const message = body?.error?.message || body?.message
            || (typeof body?.error === 'string' ? body.error : `HTTP ${res.status}`);
        throw Object.assign(new Error(`Addis AI: ${message}`), { status: res.status });
    }

    // The reply is in data.response_text (their SDK reads the `data` envelope);
    // a bare response_text is accepted too
    const data = body.data || body;
    // Addis AI's safety filter declined to answer
    if (String(data.finish_reason || '').toUpperCase() === 'SAFETY') return FALLBACK_REPLY;
    const text = typeof data.response_text === 'string' ? data.response_text.trim() : '';
    return text || FALLBACK_REPLY;
}

async function replyViaOpenRouter(system, messages) {
    const res = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
            'Content-Type': 'application/json',
            // Optional: names the app on the OpenRouter dashboard
            'X-Title': 'Light Bingo help chat',
        },
        body: JSON.stringify({
            model: MODEL,
            max_tokens: 4096,
            // Answers come straight from the guide; low reasoning effort keeps
            // them quick and cheap (ignored by models that don't reason)
            reasoning: { effort: 'low' },
            messages: [{ role: 'system', content: system }, ...messages],
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.error) {
        const message = data?.error?.message || `HTTP ${res.status}`;
        throw Object.assign(new Error(`OpenRouter: ${message}`), { status: res.status });
    }

    const choice = data.choices?.[0];
    // The model (or the provider's safety filter) declined to answer
    if (choice?.finish_reason === 'content_filter') return FALLBACK_REPLY;
    const text = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
    return text || FALLBACK_REPLY;
}

module.exports = { isAvailable, reply, buildSystemPrompt, sanitizeHistory, FALLBACK_REPLY, MAX_MESSAGE_CHARS };
