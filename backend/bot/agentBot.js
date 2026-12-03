// Separate Telegram bot for the agent revenue-share program (AGENT_BOT_TOKEN).
// Agents and players share the same User record (same telegramId); this bot
// only handles joining the program, stats, the invite link and withdrawals.
// See services/agentService.js for the money rules.
const { Telegraf, Markup } = require('telegraf');
const User = require('../models/User');
const agentService = require('../services/agentService');

const { COMMISSION_RATE, AGENT_MIN_WITHDRAWAL, TELEBIRR_PHONE_RE } = agentService;
const COMMISSION_PERCENT = Math.round(COMMISSION_RATE * 100);
const COMMISSION_PERCENT_5_BIRR = Math.round(agentService.agentCommissionRateFor(5) * 100);

const token = process.env.AGENT_BOT_TOKEN;
const agentBot = token ? new Telegraf(token) : null;

// A withdrawal conversation is dropped if the agent goes quiet this long
const WITHDRAW_TIMEOUT_MS = 5 * 60 * 1000;
// telegramId -> { step: 'amount' | 'account' | 'game', amount?: number, expiresAt: number }
// ('game' = typing how much to move into the game wallet)
const withdrawState = new Map();

const MENU = {
    stats: '📊 የእኔ ሁኔታ (My Stats)',
    link: '🔗 የእኔ ሊንክ (My Link)',
    withdraw: '💸 ገንዘብ አውጣ (Withdraw)',
    toGame: '🎮 ወደ መጫወቻ ሂሳብ (To Game Wallet)'
};
const MENU_LABELS = Object.values(MENU);

const round2 = (n) => Math.round(n * 100) / 100;

let mainBotUsername = process.env.MAIN_BOT_USERNAME || null;
async function getMainBotUsername() {
    if (mainBotUsername) return mainBotUsername;
    // Lazy require: bot/index.js requires this module at load time
    const me = await require('./index').telegram.getMe();
    mainBotUsername = me.username;
    return mainBotUsername;
}

let agentBotUsername = process.env.AGENT_BOT_USERNAME || null;
async function getAgentBotUsername() {
    if (!agentBot) return null;
    if (agentBotUsername) return agentBotUsername;
    try {
        const me = await agentBot.telegram.getMe();
        agentBotUsername = me.username;
    } catch (err) {
        console.warn('[AgentBot] getMe failed:', err.message);
    }
    return agentBotUsername;
}

async function inviteLink(telegramId) {
    return `https://t.me/${await getMainBotUsername()}?start=${telegramId}`;
}

// Fire-and-forget — never throws into admin or payout flows
async function notifyAgent(telegramId, text) {
    if (!agentBot) return;
    try {
        await agentBot.telegram.sendMessage(String(telegramId), text);
    } catch (err) {
        console.warn(`[AgentBot] Failed notifying agent ${telegramId}:`, err.message);
    }
}

function notifyAdmin(text) {
    try {
        return require('./index').notifyAdmin(text);
    } catch (err) {
        console.warn('[AgentBot] Failed notifying admin:', err.message);
    }
}

if (agentBot) {
    agentBot.telegram.setMyCommands([
        { command: 'start', description: '💼 ኤጀንት ፕሮግራም / Agent program' },
        { command: 'stats', description: '📊 የእኔ ሁኔታ / My stats' },
        { command: 'link', description: '🔗 የእኔ ሊንክ / My link' },
        { command: 'withdraw', description: '💸 ገንዘብ አውጣ / Withdraw' },
        { command: 'togame', description: '🎮 ወደ መጫወቻ ሂሳብ / To game wallet' },
        { command: 'cancel', description: '↩️ ሰርዝ / Cancel' }
    ]).catch(err => console.warn('[AgentBot] Failed to set commands:', err.message));

    const sendAgentMenu = (ctx, text = '💼 የኤጀንት ማውጫ (Agent Menu):') =>
        ctx.reply(text, Markup.keyboard([[MENU.stats, MENU.link], [MENU.withdraw, MENU.toGame]]).resize());

    // Returns the agent's User doc, or replies and returns null
    const requireAgent = async (ctx) => {
        const user = await User.findOne({ telegramId: ctx.from.id.toString(), isAgent: true });
        if (!user) {
            await ctx.reply('❌ እርስዎ ኤጀንት አይደሉም። ለመቀላቀል /start ይጫኑ። (You are not an agent. Press /start to join.)');
            return null;
        }
        return user;
    };

    const programText =
        `💼 Light Bingo ኤጀንት ፕሮግራም (Agent Program)\n\n` +
        `👥 በግል መጋበዣ ሊንክዎ አዳዲስ ተጫዋቾችን ይጋብዙ። (Invite new players with your personal link.)\n\n` +
        `💰 የጋበዙት ተጫዋች በሚጫወተው እያንዳንዱ ዙር፣ ከገዛው ካርድ ዋጋ ${COMMISSION_PERCENT}% ኮሚሽን ያገኛሉ (በ5 ብር ክፍል ${COMMISSION_PERCENT_5_BIRR}%)። (You earn ${COMMISSION_PERCENT}% of what your invited players spend on cards, every round they play — ${COMMISSION_PERCENT_5_BIRR}% in the 5 birr room.)\n\n` +
        `👛 ኮሚሽኑ ከጨዋታ ሂሳብዎ በተለየ የኤጀንት ሂሳብ ውስጥ ይቀመጣል። (Commission goes into a separate agent wallet.)\n\n` +
        `💸 ከ${AGENT_MIN_WITHDRAWAL} ብር ጀምሮ ወደ ቴሌብር ማውጣት ይችላሉ፤ በአስተዳዳሪ ከፀደቀ በኋላ ይላካል። (Withdraw from ${AGENT_MIN_WITHDRAWAL} birr to Telebirr, sent after admin approval.)\n\n` +
        `ኤጀንት መሆን ይፈልጋሉ? (Do you want to become an agent?)`;

    agentBot.start(async (ctx) => {
        withdrawState.delete(ctx.from.id.toString());
        const user = await User.findOne({ telegramId: ctx.from.id.toString() });
        if (user?.isAgent) {
            return sendAgentMenu(ctx, '👋 እንኳን ደህና መጡ! (Welcome back!)');
        }
        await ctx.reply(programText, Markup.inlineKeyboard([
            [Markup.button.callback('✅ አዎ (Yes)', 'agent_yes'), Markup.button.callback('❌ አይ (No)', 'agent_no')]
        ]));
    });

    agentBot.action('agent_yes', async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const telegramId = ctx.from.id.toString();
        const user = await User.findOne({ telegramId });
        if (!user || !user.phoneNumber || user.isBot) {
            const main = await getMainBotUsername();
            return ctx.reply(`⚠️ መጀመሪያ በዋናው ቦት ስልክ ቁጥርዎን አጋርተው ይመዝገቡ፣ ከዚያ እዚህ ይመለሱ። (Register first by sharing your phone in the main bot, then come back.)\n👉 https://t.me/${main}`);
        }
        const updated = await agentService.becomeAgent(telegramId);
        if (!updated) return ctx.reply('❌ አልተሳካም። እባክዎ እንደገና ይሞክሩ። (Failed. Please try again.)');

        await ctx.reply(`🎉 እንኳን ደስ አለዎት! አሁን ኤጀንት ነዎት። (Congratulations! You are now an agent.)\n\n🔗 የመጋበዣ ሊንክዎ (Your invite link):\n${await inviteLink(telegramId)}`);
        await sendAgentMenu(ctx);
    });

    agentBot.action('agent_no', async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        await ctx.reply('👍 ችግር የለም። ሀሳብዎን ከቀየሩ /start ይጫኑ። (No problem. Press /start if you change your mind.)');
    });

    const handleStats = async (ctx) => {
        const user = await requireAgent(ctx);
        if (!user) return;
        const stats = await agentService.getAgentStats(user.telegramId);
        await ctx.reply(
            `📊 የእኔ ሁኔታ (My Stats)\n\n` +
            `👛 የኤጀንት ሂሳብ (Agent balance): ${stats.agentBalance} ብር\n` +
            `👥 የጋበዟቸው ሰዎች (Invited players): ${stats.inviteeCount}\n` +
            `💰 አጠቃላይ ያገኙት ኮሚሽን (Lifetime commission): ${stats.lifetimeCommission} ብር`
        );
    };
    agentBot.command('stats', handleStats);
    agentBot.hears(MENU.stats, handleStats);

    const handleLink = async (ctx) => {
        const user = await requireAgent(ctx);
        if (!user) return;
        await ctx.reply(`🔗 የመጋበዣ ሊንክዎ (Your invite link):\n${await inviteLink(user.telegramId)}\n\nይህን ሊንክ ለጓደኞችዎ ያጋሩ። (Share this link with your friends.)`);
    };
    agentBot.command('link', handleLink);
    agentBot.hears(MENU.link, handleLink);

    const handleWithdraw = async (ctx) => {
        const user = await requireAgent(ctx);
        if (!user) return;
        const balance = round2(user.agentBalance || 0);
        if (balance < AGENT_MIN_WITHDRAWAL) {
            return ctx.reply(`❌ ለማውጣት ቢያንስ ${AGENT_MIN_WITHDRAWAL} ብር ያስፈልጋል። የኤጀንት ሂሳብዎ: ${balance} ብር። (You need at least ${AGENT_MIN_WITHDRAWAL} birr. Your agent balance: ${balance} birr.)`);
        }
        withdrawState.set(user.telegramId, { step: 'amount', expiresAt: Date.now() + WITHDRAW_TIMEOUT_MS });
        await ctx.reply(`💸 ስንት ብር ማውጣት ይፈልጋሉ? (How much do you want to withdraw?)\n\n👛 የኤጀንት ሂሳብ (Agent balance): ${balance} ብር\n⚠️ ዝቅተኛ (Minimum): ${AGENT_MIN_WITHDRAWAL} ብር\n\nመጠኑን ብቻ ይፃፉ (ምሳሌ: ${AGENT_MIN_WITHDRAWAL})። ለመሰረዝ /cancel ይበሉ። (Type the amount only. /cancel to stop.)`);
    };
    agentBot.command('withdraw', handleWithdraw);
    agentBot.hears(MENU.withdraw, handleWithdraw);

    // Agent wallet -> game wallet (real, withdrawable money to play with)
    const moveToGame = async (ctx, telegramId, amount) => {
        const result = await agentService.moveAgentToGameWallet(telegramId, amount);
        if (!result.success) {
            const msg = {
                INSUFFICIENT: '❌ በቂ የኤጀንት ሂሳብ የለዎትም። (Not enough agent balance.)',
                NOT_AGENT: '❌ እርስዎ ኤጀንት አይደሉም። (You are not an agent.)',
                BELOW_MINIMUM: `❌ ቢያንስ ${agentService.AGENT_MIN_TO_GAME} ብር ማስተላለፍ ይችላሉ። (Minimum is ${agentService.AGENT_MIN_TO_GAME} birr.)`
            }[result.error] || '❌ ማስተላለፉ አልተሳካም። ምንም አልተቀነሰም። እባክዎ እንደገና ይሞክሩ። (Transfer failed, nothing was moved. Please try again.)';
            return sendAgentMenu(ctx, msg);
        }
        return sendAgentMenu(ctx,
            `✅ ${result.amount} ብር ወደ መጫወቻ ሂሳብዎ ተላልፏል! (${result.amount} birr moved to your game wallet!)\n\n` +
            `🎮 የመጫወቻ ሂሳብ (Game wallet): ${result.balance} ብር\n` +
            `👛 ቀሪ የኤጀንት ሂሳብ (Agent balance left): ${result.agentBalance} ብር\n\n` +
            `መጫወት ወይም እንደተለመደው ማውጣት ይችላሉ። (You can play with it, or withdraw it as usual.) 🍀`
        );
    };

    const handleToGame = async (ctx) => {
        const user = await requireAgent(ctx);
        if (!user) return;
        const balance = round2(user.agentBalance || 0);
        if (balance < agentService.AGENT_MIN_TO_GAME) {
            return ctx.reply(`❌ የኤጀንት ሂሳብዎ ${balance} ብር ነው — የሚተላለፍ ገንዘብ የለም። (Your agent balance is ${balance} birr — nothing to move.)`);
        }
        withdrawState.set(user.telegramId, { step: 'game', expiresAt: Date.now() + WITHDRAW_TIMEOUT_MS });
        await ctx.reply(
            `🎮 ወደ መጫወቻ ሂሳብዎ ስንት ብር ማስተላለፍ ይፈልጋሉ? (How much do you want to move to your game wallet?)\n\n` +
            `👛 የኤጀንት ሂሳብ (Agent balance): ${balance} ብር\n\n` +
            `መጠኑን ይፃፉ፣ ወይም ሁሉንም ለማስተላለፍ ከታች ይጫኑ። ለመሰረዝ /cancel ይበሉ። (Type the amount, or tap below to move it all. /cancel to stop.)`,
            Markup.inlineKeyboard([Markup.button.callback(`➡️ ሁሉንም አስተላልፍ (Move all ${balance} ብር)`, 'agent_to_game_all')])
        );
    };
    agentBot.command('togame', handleToGame);
    agentBot.hears(MENU.toGame, handleToGame);

    agentBot.action('agent_to_game_all', async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const telegramId = ctx.from.id.toString();
        withdrawState.delete(telegramId);
        const user = await User.findOne({ telegramId, isAgent: true }).select('agentBalance').lean();
        const balance = round2(user?.agentBalance || 0);
        if (!user || balance < agentService.AGENT_MIN_TO_GAME) {
            return sendAgentMenu(ctx, `❌ የሚተላለፍ የኤጀንት ገንዘብ የለም። (No agent money to move.) 👛 ${balance} ብር`);
        }
        await ctx.editMessageReplyMarkup(undefined).catch(() => {}); // the button can't be pressed twice
        await moveToGame(ctx, telegramId, balance);
    });

    agentBot.command('cancel', async (ctx) => {
        withdrawState.delete(ctx.from.id.toString());
        await sendAgentMenu(ctx, '↩️ ተሰርዟል። (Cancelled.)');
    });

    agentBot.on('text', async (ctx, next) => {
        const telegramId = ctx.from.id.toString();
        const state = withdrawState.get(telegramId);
        if (!state) return next();

        const text = ctx.message.text.trim();
        if (text.startsWith('/') || MENU_LABELS.includes(text)) {
            withdrawState.delete(telegramId);
            return next();
        }
        if (Date.now() > state.expiresAt) {
            withdrawState.delete(telegramId);
            return ctx.reply('⌛ ጊዜው አልፏል። እባክዎ እንደገና ይጀምሩ። (Timed out. Please start again.)');
        }

        if (state.step === 'game') {
            const amount = Number(text.replace(/,/g, ''));
            if (!Number.isFinite(amount) || amount <= 0) {
                return ctx.reply('❌ እባክዎ ትክክለኛ የብር መጠን ያስገቡ። (Please enter a valid amount.)');
            }
            withdrawState.delete(telegramId);
            return moveToGame(ctx, telegramId, amount);
        }

        if (state.step === 'amount') {
            const amount = Number(text.replace(/,/g, ''));
            if (!Number.isFinite(amount) || amount <= 0) {
                return ctx.reply('❌ እባክዎ ትክክለኛ የብር መጠን ያስገቡ። (Please enter a valid amount.)');
            }
            if (amount < AGENT_MIN_WITHDRAWAL) {
                return ctx.reply(`❌ ቢያንስ ${AGENT_MIN_WITHDRAWAL} ብር ማውጣት ይችላሉ። (Minimum is ${AGENT_MIN_WITHDRAWAL} birr.)`);
            }
            const user = await User.findOne({ telegramId, isAgent: true }).select('agentBalance').lean();
            const balance = round2(user?.agentBalance || 0);
            if (round2(amount) > balance) {
                return ctx.reply(`❌ በቂ የኤጀንት ሂሳብ የለዎትም። ሂሳብዎ: ${balance} ብር። (Not enough agent balance: ${balance} birr.)`);
            }
            withdrawState.set(telegramId, { step: 'account', amount: round2(amount), expiresAt: Date.now() + WITHDRAW_TIMEOUT_MS });
            return ctx.reply('📱 ገንዘቡ የሚላክበትን የቴሌብር ስልክ ቁጥር ይፃፉ። (Type the Telebirr phone number to send to.)\nምሳሌ (Example): 0912345678');
        }

        // step === 'account'
        const phone = text.replace(/[\s-]/g, '');
        if (!TELEBIRR_PHONE_RE.test(phone)) {
            return ctx.reply('❌ ትክክለኛ የቴሌብር ስልክ ቁጥር ያስገቡ። (Enter a valid Telebirr phone number.) ምሳሌ (Example): 0912345678');
        }
        withdrawState.delete(telegramId);

        const result = await agentService.requestAgentWithdrawal({
            telegramId,
            amount: state.amount,
            accountDetail: phone,
            username: ctx.from.username || ctx.from.first_name
        });
        if (!result.success) {
            const msg = {
                INSUFFICIENT: '❌ በቂ የኤጀንት ሂሳብ የለዎትም። (Not enough agent balance.)',
                NOT_AGENT: '❌ እርስዎ ኤጀንት አይደሉም። (You are not an agent.)',
                BELOW_MINIMUM: `❌ ቢያንስ ${AGENT_MIN_WITHDRAWAL} ብር ማውጣት ይችላሉ። (Minimum is ${AGENT_MIN_WITHDRAWAL} birr.)`
            }[result.error] || '❌ ጥያቄው አልተሳካም። ገንዘብዎ አልተቀነሰም። እባክዎ እንደገና ይሞክሩ። (Request failed, nothing was deducted. Please try again.)';
            return sendAgentMenu(ctx, msg);
        }

        const w = result.withdrawal;
        notifyAdmin(
            `🚨 አዲስ የኤጀንት ገንዘብ ማውጫ ጥያቄ! (New AGENT Withdrawal Request)\n\n` +
            `👤 ኤጀንት: ${ctx.from.username ? '@' + ctx.from.username : w.username}\n` +
            `🆔 ID: ${telegramId}\n` +
            `💰 መጠን: ${w.amount} ብር\n` +
            `📱 ዘዴ: ${w.method}\n` +
            `📍 አድራሻ: ${w.accountDetail}\n\n` +
            `⏳ ለማፅደቅ / ለመታገድ ወደ Admin Dashboard ይግቡ\n` +
            `#WD-${w._id}`
        );

        await ctx.reply(
            `✅ የማውጫ ጥያቄዎ ተመዝግቧል። (Withdrawal request submitted.)\n💰 ${w.amount} ብር → ${w.accountDetail}\n\n⏳ በአስተዳዳሪ ሲፀድቅ ይላካል። (Sent after admin approval.)\n👛 ቀሪ የኤጀንት ሂሳብ (Agent balance left): ${result.agentBalance} ብር`,
            Markup.inlineKeyboard([Markup.button.callback('❌ ጥያቄውን ሰርዝ (Cancel Request)', `agent_cancel_wd_${w._id}`)])
        );
        await sendAgentMenu(ctx);
    });

    agentBot.action(/^agent_cancel_wd_(.+)$/, async (ctx) => {
        const telegramId = ctx.from.id.toString();
        const result = await agentService.resolveAgentWithdrawal(ctx.match[1], 'cancel', {
            telegramId,
            comment: 'Cancelled by agent'
        }).catch(() => ({ success: false }));
        if (!result.success) {
            return ctx.answerCbQuery('ይህ ጥያቄ ቀደም ብሎ ተስተናግዷል። (This request was already processed.)', { show_alert: true });
        }
        notifyAdmin(`↩️ #WD-${result.withdrawal._id} በኤጀንቱ ተሰርዟል (CANCELLED BY AGENT) — ${result.withdrawal.amount} ብር ወደ ${telegramId} የኤጀንት ሂሳብ ተመልሷል`);
        await ctx.answerCbQuery('✅ ተሰርዟል! (Cancelled!)');
        await ctx.editMessageText(`↩️ ጥያቄው ተሰርዟል። ${result.withdrawal.amount} ብር ወደ ኤጀንት ሂሳብዎ ተመልሷል። (Request cancelled, money returned.)\n👛 የኤጀንት ሂሳብ (Agent balance): ${result.agentBalance} ብር`);
    });

    agentBot.catch((err, ctx) => {
        console.error(`[AgentBot] Error handling update ${ctx?.update?.update_id}:`, err.message);
    });
}

module.exports = { agentBot, notifyAgent, getAgentBotUsername };
