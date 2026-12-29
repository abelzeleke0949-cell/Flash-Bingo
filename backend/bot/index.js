const { Telegraf, Markup } = require('telegraf');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Withdrawal = require('../models/Withdrawal');
const Transfer = require('../models/Transfer');
const DeletedPlayer = require('../models/DeletedPlayer');
const walletService = require('../services/walletService');
const { COMMISSION_TEXT } = require('../services/agentService');
const { recordBotStatus } = require('../services/leftPlayers');
const { FIRST_DEPOSIT_BONUS_PERCENT, FIRST_DEPOSIT_BONUS_MAX } = require('../services/promotionService');
const bot = new Telegraf(process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN);

// Admin Telegram chat id — withdrawal requests & processing events are
// forwarded here so the admin doesn't have to watch the dashboard.
const ADMIN_TELEGRAM_ID = process.env.ADMIN_TELEGRAM_ID || '653440963';

const round2 = (n) => Math.round(n * 100) / 100;
const WELCOME_BONUS = 5; // birr credited once, when a player first shares their phone

// Register the "/" command list so every action stays reachable even if the
// custom reply keyboard below (sendMainMenu) gets hidden by the Telegram
// client — that keyboard is just a per-client rendering hint and can vanish
// (keyboard-toggle tap, chat switch, some Desktop/Web versions), but this
// native command list is unaffected by that and always shows up.
bot.telegram.setMyCommands([
    { command: 'start', description: '🚀 ጨዋታውን ጀምር / Start' },
    { command: 'play', description: '🎮 ጨዋታ ክፈት / Play' },
    { command: 'deposit', description: '💰 ገንዘብ አስገባ / Deposit' },
    { command: 'withdraw', description: '💸 ገንዘብ አውጣ / Withdraw' },
    { command: 'transfer', description: '🔄 ገንዘብ አስተላልፍ / Transfer' },
    { command: 'balance', description: '💳 ቀሪ ሂሳብ / Balance' },
    { command: 'history', description: '📜 ታሪክ / History' },
    { command: 'invite', description: '👥 ጓደኛ ጋብዝ / Invite friends' },
    { command: 'how_to_play', description: '📖 እንዴት እንደሚጫወት / How to play' },
    { command: 'update_username', description: '✏️ ስም ቀይር / Update username' },
    { command: 'agent', description: '💼 እንደ ኤጀንት ይስሩ / Work as Agent' },
    { command: 'help', description: '❓ እርዳታ / Help' }
]).catch(err => console.warn('Failed to set bot commands:', err.message));

// Fire-and-forget admin notification — never throws into game/user flows
async function notifyAdmin(text) {
    try {
        await bot.telegram.sendMessage(ADMIN_TELEGRAM_ID, text);
    } catch (err) {
        console.warn(`Failed notifying admin (${ADMIN_TELEGRAM_ID}):`, err.message);
    }
}

// Transfer flow state (see the Transfer section below):
// telegramId -> { step: 'phone' } | { step: 'amount', toId, toLabel } |
//               { step: 'confirm', toId, toLabel, amount, nonce }
const transferState = new Map();

// Any other menu button or command ends a half-finished transfer. Registered
// ahead of every handler because the menu handlers above the transfer text
// handler (Start, Deposit, Withdraw) never pass the message on to it.
bot.on('text', (ctx, next) => {
    const text = ctx.message.text.trim();
    if (!/^\/transfer|Transfer 🔄/i.test(text)
        && (text.startsWith('/') || /^(play|deposit|withdraw|balance|history|invite|how|update|help|start|work)/i.test(text))) {
        transferState.delete(ctx.from.id.toString());
    }
    return next();
});

// Telegram sends this the moment a player blocks ('kicked') or unblocks
// ('member') the bot. The dashboard's "Left the Bot" list comes from it.
bot.on('my_chat_member', async (ctx) => {
    const { chat, new_chat_member: now, date } = ctx.myChatMember;
    if (chat.type !== 'private') return;
    if (now.status === 'kicked') await recordBotStatus(chat.id, true, new Date(date * 1000));
    else if (now.status === 'member') await recordBotStatus(chat.id, false);
});

// Main menu helper
async function sendMainMenu(ctx, user) {
    const menuCommands = [
        ['Start 🚀', 'Play 🎮'],
        ['Deposit 💰', 'Withdraw 💸'],
        ['Transfer 🔄', 'Balance 💳'],
        ['History 📜', 'Invite 👥'],
        ['How to Play 📖', 'Update Username ✏️'],
        ['Help ❓', 'Work as Agent 💼']
    ];

    await ctx.reply(
        "ዋና ማውጫ (Main Menu):",
        Markup.keyboard(menuCommands).resize()
    );
}

// Start Command
bot.hears(/^\/start|Start 🚀/i, async (ctx) => {
    if (ctx.message.text === 'Start 🚀') ctx.message.text = '/start';
    const telegramId = ctx.from.id.toString();
    const username = ctx.from.username || ctx.from.first_name || "Unknown";
    // They're here, so they can receive broadcasts again
    recordBotStatus(telegramId, false);
    let existingUser = await User.findOne({ telegramId });

    // Invite link payload = the inviter's telegramId. Only a brand-new user
    // gets referredBy, only for a real (non-robot) inviter, and never their
    // own id — it's set once here and never overwritten.
    const referrerId = ctx.message.text.split(' ')[1];
    if (referrerId && referrerId !== telegramId && !existingUser && /^\d+$/.test(referrerId)
        && await User.exists({ telegramId: referrerId, isBot: { $ne: true } })) {
        existingUser = await User.create({ telegramId, username, referredBy: referrerId, balance: 0 })
            .catch(() => User.findOne({ telegramId })); // lost a race with a concurrent /start
    }

    if (!existingUser || !existingUser.phoneNumber) {
        await ctx.reply(
            "እንኳን ወደ Light Bingo በደህና መጡ! ጨዋታውን ለመጀመር እባክዎ ስልክ ቁጥርዎን ያጋሩ::",
            Markup.keyboard([
                [Markup.button.contactRequest("📱 ስልክ ቁጥር ያጋሩ")]
            ]).resize().oneTime()
        );
    } else {
        if (!existingUser.username || existingUser.username !== username) {
            existingUser.username = username;
            await existingUser.save();
        }
        await sendMainMenu(ctx, existingUser);
    }
});

// Handle contact sharing
bot.on('contact', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const contact = ctx.message.contact;

    // Only the player's OWN contact counts. Telegram also lets a user forward
    // anyone's contact card, and deposits are matched to players by phone
    // number, so accepting someone else's number would route their deposits here.
    if (String(contact.user_id) !== telegramId) {
        return ctx.reply("❌ እባክዎ የራስዎን ስልክ ቁጥር በ \"📱 ስልክ ቁጥር ያጋሩ\" ቁልፍ ያጋሩ። (Please share your own number with the button.)");
    }
    const phoneNumber = contact.phone_number;

    // Make sure the user doc exists (no money involved yet). Two concurrent
    // upserts can collide on the unique telegramId — the loser is harmless.
    await User.updateOne(
        { telegramId },
        { $setOnInsert: { telegramId, username: ctx.from.username || ctx.from.first_name || "Unknown", balance: 0 } },
        { upsert: true }
    ).catch(err => { if (err.code !== 11000) throw err; });

    // A player an admin deleted who registers again already had the new-player
    // bonuses, and already counted as an invite
    const before = await DeletedPlayer.findOne({ telegramId, phoneNumber: { $nin: [null, ''] } }).lean();
    const welcomeBonus = before ? 0 : WELCOME_BONUS;
    const firstDepositBonusPending = before ? !!before.firstDepositBonusPending : true;

    // Registration = the single atomic update that gives a phone number to a
    // user who has none, together with the welcome bonus, and makes them
    // eligible for the first-deposit bonus. Two contact messages arriving at
    // once can't both match, so the welcome bonus is paid once.
    let user = await User.findOneAndUpdate(
        { telegramId, $or: [{ phoneNumber: { $exists: false } }, { phoneNumber: null }, { phoneNumber: '' }] },
        { $set: { phoneNumber, firstDepositBonusPending }, $inc: { balance: welcomeBonus } },
        { returnDocument: 'after' }
    );
    const isNewRegistration = !!user;
    if (!user) {
        user = await User.findOneAndUpdate({ telegramId }, { $set: { phoneNumber } }, { returnDocument: 'after' });
    }

    if (isNewRegistration && !before && user.referredBy) {
        const referrer = await User.findOneAndUpdate(
            { telegramId: user.referredBy },
            { $inc: { referralCount: 1 } },
            { returnDocument: 'after' }
        );
        if (referrer) {
            try {
                await bot.telegram.sendMessage(
                    referrer.telegramId,
                    `⚡ Light Bingo: የተጋበዘ ጓደኛዎ ተመዝግቧል! አጠቃላይ የተጋበዙ ሰዎች ብዛት: ${referrer.referralCount} ሆነዋል።\n\nበየ 10 ሰው 10 ብር ሽልማት ያገኛሉ! ለመመልከት /invite ይበሉ።`
                );
            } catch (err) {}
        }
    }

    if (isNewRegistration && before) {
        await ctx.reply(`⚡ እንኳን ደህና ተመለሱ! ምዝገባው ተጠናቋል። አጠቃላይ ሂሳብ: ${user.balance} ብር። (Welcome back! You are registered.)`);
        await sendMainMenu(ctx, user);
    } else if (isNewRegistration) {
        await ctx.reply(
            `⚡ Light Bingo ምዝገባው ተጠናቋል! 🎉 ${WELCOME_BONUS} ብር የእንኳን ደህና መጡ ሽልማት አግኝተዋል። አጠቃላይ ሂሳብ: ${user.balance} ብር።\n\n` +
            `🎁 ለመጀመሪያ ጊዜ ገንዘብ ሲያስገቡ ${FIRST_DEPOSIT_BONUS_PERCENT}% ቦነስ ያገኛሉ (እስከ ${FIRST_DEPOSIT_BONUS_MAX} ብር)!`
        );
        await sendMainMenu(ctx, user);
    } else {
        await ctx.reply("ስልክ ቁጥርዎ ተሻሽሏል!");
        await sendMainMenu(ctx, user);
    }
});

// Deposit flow — Telebirr (auto-credited by phone match) or CBE Account
bot.hears(/^\/deposit|Deposit 💰/i, async (ctx) => {
    await ctx.reply(
        "⚡ Light Bingo - የገንዘብ ማስገቢያ አማራጭ (Deposit Option):\nከ20 ብር እስከ 10,000 ብር ማስገባት ይችላሉ።\n\nየመክፈያ አማራጩን ይምረጡ:",
        Markup.inlineKeyboard([
            [Markup.button.callback("ቴሌብር (Telebirr) 📱", "pay_telebirr")],
            [Markup.button.callback("የኢትዮጵያ ንግድ ባንክ (CBE Account) 🏦", "pay_cbe")]
        ])
    );
});

bot.action('pay_telebirr', async (ctx) => {
    const msg = `📱 Light Bingo - የቴሌብር (Telebirr) መክፈያ አድራሻ:\n\n1. ስልክ ቁጥር: 0973047204\n2. ማስገባት የሚፈልጉትን ገንዘብ ይላኩ (20 - 10,000 ብር)\n\n⚠️ ጠቃሚ ማሳሰቢያ: ገንዘቡን ሲልኩ እዚህ ቦት ላይ በተመዘገቡበት (contact share ባደረጉበት) ስልክ ቁጥር ብቻ ይላኩ!\n\nገንዘቡ እንደተላከ ሲስተሙ በራሱ ጊዜ ወዲያውኑ ወደ ሂሳብዎ ገቢ ያደርጋል። ምንም አይነት የትራንዛክሽን ቁጥር መላክ አያስፈልግዎትም! ⚡`;
    await ctx.reply(msg);
});

// Conversational state: telegramIds currently expected to reply with their
// CBE account number, to link it for auto-detected deposits (see the
// sms-webhook's CBE branch in backend/index.js, which matches an incoming
// deposit notification's masked sender account against this field).
const cbeLinkState = new Set();

const CBE_DEPOSIT_INFO_MSG = `🏦 Light Bingo - የኢትዮጵያ ንግድ ባንክ (CBE) መክፈያ አድራሻ:\n\n1. አካውንት ቁጥር: 1000475368588\n   የባለቤት ስም: Abel Zeleke\n\n2. አካውንት ቁጥር: 1000413101038\n   የባለቤት ስም: Ezana Haile\n\nማስገባት የሚፈልጉትን ገንዘብ ወደ ማንኛውም አካውንት ይላኩ (20 - 10,000 ብር)።`;

// Registered players get the deposit info immediately. New ones must link
// their sending CBE account first — the deposit info only comes back after
// they reply with it (see the cbeLinkState text handler below), so a
// deposit never gets sent from an unlinked account and left unmatchable.
bot.action('pay_cbe', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });

    if (user && user.cbeAccountNumber) {
        await ctx.reply(`✅ የCBE አካውንትዎ ተመዝግቧል (የመጨረሻ 4 ቁጥር: ${user.cbeAccountNumber.slice(-4)})። ከዚህ አካውንት ሲልኩ ገንዘቡ ራሱ ወዲያውኑ ወደ ሂሳብዎ ይገባል!`);
        await ctx.reply(CBE_DEPOSIT_INFO_MSG);
    } else {
        cbeLinkState.add(telegramId);
        await ctx.reply(`⚡እባክህን የcbe አካውንት ቁጥር አስገባ`);
    }
});

bot.command('pay', async (ctx) => {
    const amount = ctx.message.text.split(' ')[1];
    if (!amount || isNaN(amount) || amount < 20 || amount > 10000) {
        return ctx.reply("እባክዎ ትክክለኛ መጠን ያስገቡ (ከ20 - 10000 ብር)። ምሳሌ: /pay 100");
    }
    await ctx.reply(
        `⚡ Light Bingo - የክፍያ ትዕዛዝዎ ተመዝግቧል።\n\nእባክዎ ${amount} ብር ከዚህ በታች ወዳለው የቴሌብር አድራሻ ይላኩ:\n👉 0973047204\n\n⚠️ ማሳሰቢያ: እባክዎ በተመዘገቡበት ስልክ ቁጥር ብቻ ገንዘቡን ይላኩ። ሲልኩ ሲስተሙ ወዲያውኑ ፈልጎ ሂሳብዎን በራሱ ያሳድጋል! (የትራንዛክሽን ቁጥር አያስፈልግም)`
    );
});

// The /claim command has been completely removed in favor of automatic deposits based on masked phone numbers.


// Shown when a player still has a first-deposit bonus to play before withdrawing
const bonusNotPlayedMsg = (remaining) =>
    `❌ ገንዘብ ከማውጣትዎ በፊት የተሰጠዎትን ቦነስ መጫወት አለብዎት። ቢያንስ ${round2(remaining)} ብር የሚያወጣ ካርድ ገዝተው ይጫወቱ፤ ከዚያ ማውጣት ይችላሉ።`;

// Withdrawal flow with Admin Queue recording
bot.hears(/^\/withdraw|Withdraw 💸/i, async (ctx) => {
    const user = await User.findOne({ telegramId: ctx.from.id.toString() }).select('bonusPlayRemaining').lean();
    if (user && user.bonusPlayRemaining > 0) {
        return ctx.reply(bonusNotPlayedMsg(user.bonusPlayRemaining));
    }
    await ctx.reply(
        "⚡ Light Bingo - የገንዘብ ማውጫ አማራጭዎን ይምረጡ:",
        Markup.inlineKeyboard([
            [Markup.button.callback("ቴሌብር (Telebirr)", "withdraw_telebirr")],
            [Markup.button.callback("የኢትዮጵያ ንግድ ባንክ (CBE Account)", "withdraw_cbe_acc")],
            [Markup.button.callback("ሌላ ባንክ (Other Bank)", "withdraw_other_bank")]
        ])
    );
});

// State for conversational withdrawal
const withdrawalState = new Map();

bot.action('withdraw_telebirr', async (ctx) => {
    withdrawalState.set(ctx.from.id.toString(), 'Telebirr');
    await ctx.reply("ስንት ብር ማውጣት ይፈልጋሉ?\n\n⚠️ ዝቅተኛ (Minimum) ማውጣት: 50 ብር\n\nእባክዎ ማውጣት የሚፈልጉትን የብር መጠን ብቻ ይፃፉ (ምሳሌ: 50)");
});

bot.action('withdraw_cbe_acc', async (ctx) => {
    withdrawalState.set(ctx.from.id.toString(), 'CBE Account');
    await ctx.reply("ስንት ብር ማውጣት ይፈልጋሉ? እና የCBE አካውንት ቁጥርዎን ይፃፉ\n\n⚠️ ዝቅተኛ (Minimum) ማውጣት: 50 ብር\n\nምሳሌ: 50 1000123456789");
});

bot.action('withdraw_other_bank', async (ctx) => {
    withdrawalState.set(ctx.from.id.toString(), 'Other Bank');
    await ctx.reply("ስንት ብር ማውጣት ይፈልጋሉ? የባንክ ስም እና የአካውንት ቁጥርዎን ይፃፉ\n\n⚠️ ዝቅተኛ (Minimum) ማውጣት: 50 ብር\n\nምሳሌ: 50 Awash Bank 1000123456789\n(መጠን, የባንክ ስም, አካውንት ቁጥር)");
});

bot.on('text', async (ctx, next) => {
    const telegramId = ctx.from.id.toString();
    if (!withdrawalState.has(telegramId)) {
        return next();
    }

    const method = withdrawalState.get(telegramId);
    const text = ctx.message.text.trim();
    
    // Cancel withdrawal state if they click a main menu button or send a command
    const reservedWords = ['play', 'deposit', 'withdraw', 'transfer', 'balance', 'history', 'invite', 'how', 'update', 'help', 'start', 'work'];
    if (text.startsWith('/') || reservedWords.some(word => text.toLowerCase().startsWith(word))) {
        withdrawalState.delete(telegramId);
        return next();
    }

    const user = await User.findOne({ telegramId });
    if (!user) return ctx.reply("እባክዎ መጀመሪያ ይመዝገቡ (/start)");

    let amount = 0;
    let accountDetail = user.phoneNumber || "No phone registered";

    if (method === 'CBE Account') {
        const parts = text.split(' ').filter(Boolean);
        amount = parseInt(parts[0]);
        if (parts.length > 1) {
            // Join everything after the amount — some players paste their
            // account number with spaces in it (e.g. "1000 1234 5678 9"),
            // and only keeping parts[1] silently dropped the rest of it.
            accountDetail = parts.slice(1).join('');
        } else {
            return ctx.reply("እባክዎ መጠኑን እና አካውንት ቁጥሩን በአንድ ላይ ይፃፉ! (ምሳሌ: 50 1000123456789)");
        }
    } else if (method === 'Other Bank') {
        const parts = text.split(' ').filter(Boolean);
        amount = parseInt(parts[0]);
        if (parts.length < 3) {
            return ctx.reply("እባክዎ መጠኑን፣ የባንክ ስም እና አካውንት ቁጥሩን በአንድ ላይ ይፃፉ! (ምሳሌ: 50 Awash Bank 1000123456789)");
        }
        const accountNumber = parts[parts.length - 1];
        const bankName = parts.slice(1, -1).join(' ');
        accountDetail = `${bankName} - ${accountNumber}`;
    } else {
        amount = parseInt(text);
        if (!user.phoneNumber) {
            return ctx.reply("❌ ስልክ ቁጥር አልተመዘገበም። እባክዎ /start በመጫን ስልክዎን ያስመዝግቡ።");
        }
    }

    if (isNaN(amount) || amount <= 0) {
        return ctx.reply("እባክዎ ትክክለኛ የብር መጠን ያስገቡ! (ምሳሌ: 50)");
    }

    // Enforce a 50 birr minimum withdrawal. Leave withdrawalState intact so the
    // player can just retype a valid amount without restarting the flow.
    const MIN_WITHDRAW = 50;
    if (amount < MIN_WITHDRAW) {
        return ctx.reply(`❌ ቢያንስ ${MIN_WITHDRAW} ብር ማውጣት ይችላሉ። ከ${MIN_WITHDRAW} ብር በታች ማውጣት አይቻልም።`);
    }

    if (user.bonusPlayRemaining > 0) {
        withdrawalState.delete(telegramId);
        return ctx.reply(bonusNotPlayedMsg(user.bonusPlayRemaining));
    }

    if (user.balance < amount) {
        return ctx.reply(`❌ ለማውጣት በቂ ቀሪ ሂሳብ የለዎትም። (ቀሪ ሂሳብዎ: ${user.balance} ብር ነው)`);
    }

    // Locked bonus money can be played but never withdrawn
    const { realWallet, bonusBalance } = walletService.computeWithdrawSplit(user);
    if (round2(realWallet) < amount) {
        return ctx.reply(`❌ ማውጣት የሚችሉት እስከ ${round2(realWallet)} ብር ብቻ ነው። (${round2(bonusBalance)} ብር የቦነስ ገንዘብ ለጨዋታ ብቻ ነው)`);
    }

    const result = await walletService.freezeBalance(telegramId, amount);

    if (!result.success) {
        if (result.error === 'BONUS_NOT_PLAYED') {
            withdrawalState.delete(telegramId);
            const fresh = await User.findOne({ telegramId }).select('bonusPlayRemaining').lean();
            return ctx.reply(bonusNotPlayedMsg(fresh?.bonusPlayRemaining || 0));
        }
        return ctx.reply("❌ የሂሳብ ማውጫ ጥያቄ አልተሳካም። እባክዎ እንደገና ይሞክሩ።");
    }

    // If creating the withdrawal record fails for any reason (DB hiccup,
    // validation edge case, etc), the freeze above has already happened —
    // without this rollback the player's money would be stuck frozen with
    // no request for the admin to approve/reject and no way to cancel it.
    let withdrawal;
    try {
        withdrawal = await new Withdrawal({
            telegramId,
            username: user.username || ctx.from.first_name || "Unknown",
            amount: amount,
            method: method,
            accountDetail: accountDetail
        }).save();
    } catch (err) {
        console.error(`[Withdrawal] Failed to save withdrawal request for ${telegramId}:`, err.message);
        await walletService.unfreezeBalance(telegramId, amount).catch(() => {});
        return ctx.reply("❌ የሂሳብ ማውጫ ጥያቄ አልተሳካም። ገንዘብዎ ወደ ሂሳብዎ ተመልሷል። እባክዎ እንደገና ይሞክሩ።");
    }

    withdrawalState.delete(telegramId);

    // Forward the request straight to the admin's Telegram
    notifyAdmin(
        `🚨 አዲስ የገንዘብ ማውጫ ጥያቄ! (New Withdrawal Request)\n\n` +
        `👤 ተጠቃሚ: ${user.username ? '@' + user.username : withdrawal.username}\n` +
        `🆔 ID: ${telegramId}\n` +
        `💰 መጠን: ${amount} ብር\n` +
        `📱 ዘዴ: ${method}\n` +
        `📍 አድራሻ: ${accountDetail}\n` +
        `🕒 ቀን: ${withdrawal.createdAt.toLocaleString('en-GB', { timeZone: 'Africa/Addis_Ababa' })}\n\n` +
        `⏳ ለማፅደቅ / ለመታገድ ወደ Admin Dashboard ይግቡ\n` +
        `#WD-${withdrawal._id}`
    );

    await ctx.reply(
        `✅ Light Bingo: የ ${method} ማውጫ ጥያቄዎ ለገምጋሚ ተመዝግቧል። (${amount} ብር ወደ ${accountDetail})\n\n⚠️ መጠኑ ከሂሳብዎ ተይዟል። በአስተዳዳሪ (Admin) ሲፀድቅ ይላካል!\nቀሪ ሂሳብ: ${result.user.balance} ብር`,
        Markup.inlineKeyboard([
            Markup.button.callback("❌ ጥያቄውን ሰርዝ (Cancel Request)", `cancel_wd_${withdrawal._id}`)
        ])
    );
    await sendMainMenu(ctx, result.user);
});

// Captures a player's reply after tapping "pay_cbe" — links their sending
// CBE account number so the sms-webhook can auto-match future deposits.
bot.on('text', async (ctx, next) => {
    const telegramId = ctx.from.id.toString();
    if (!cbeLinkState.has(telegramId)) {
        return next();
    }

    const text = ctx.message.text.trim();
    const reservedWords = ['play', 'deposit', 'withdraw', 'transfer', 'balance', 'history', 'invite', 'how', 'update', 'help', 'start', 'work'];
    if (text.startsWith('/') || reservedWords.some(word => text.toLowerCase().startsWith(word))) {
        cbeLinkState.delete(telegramId);
        return next();
    }

    const digits = text.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 16) {
        return ctx.reply("እባክዎ ትክክለኛ የCBE አካውንት ቁጥር ይላኩ (ቁጥሮች ብቻ፣ ለምሳሌ: 1000123456789)።");
    }

    cbeLinkState.delete(telegramId);
    await User.findOneAndUpdate({ telegramId }, { $set: { cbeAccountNumber: digits } });
    await ctx.reply(`✅ የCBE አካውንትዎ ተመዝግቧል (የመጨረሻ 4 ቁጥር: ${digits.slice(-4)})! ከዚህ አካውንት ሲልኩ ገንዘቡ ራሱ ወደ ሂሳብዎ ይገባል።`);
    await ctx.reply(CBE_DEPOSIT_INFO_MSG);
});

// Player-initiated cancellation of their own still-pending withdrawal —
// unfreezes the held funds back to balance. Only works while status is
// still 'pending'; once an admin approves/rejects it, this becomes a no-op
// so a stale cancel button can't undo an already-processed request.
bot.action(/^cancel_wd_(.+)$/, async (ctx) => {
    const withdrawalId = ctx.match[1];
    const telegramId = ctx.from.id.toString();

    const walletResult = await walletService.resolvePlayerWithdrawal(withdrawalId, 'cancel', {
        telegramId,
        comment: 'Cancelled by player'
    }).catch(err => ({ success: false, error: err.message }));
    if (walletResult.error === 'NOT_PENDING') {
        return ctx.answerCbQuery("ይህ ጥያቄ ቀደም ብሎ ተስተናግዷል፣ መሰረዝ አይቻልም።", { show_alert: true });
    }
    if (!walletResult.success) {
        console.error(`[Cancel WD] cancel failed for ${telegramId}, withdrawal ${withdrawalId}: ${walletResult.error}`);
        return ctx.answerCbQuery("መሰረዝ አልተቻለም። እባክዎ ደጋግመው ይሞክሩ ወይም ድጋፍ ያግኙ።", { show_alert: true });
    }
    const withdrawal = walletResult.withdrawal;

    notifyAdmin(`↩️ #WD-${withdrawal._id} በተጠቃሚው ተሰርዟል (CANCELLED BY PLAYER) — ${withdrawal.amount} ብር ወደ ${withdrawal.telegramId} ተመልሷል`);

    await ctx.answerCbQuery("✅ ጥያቄው ተሰርዟል!");
    await ctx.editMessageText(`↩️ ጥያቄው ተሰርዟል። ${withdrawal.amount} ብር ወደ ሂሳብዎ ተመልሷል።\nቀሪ ሂሳብ: ${walletResult.user.balance} ብር`);
});

// Transfer flow — send balance to another player, found by their registered
// phone number: phone -> amount -> confirm button. The money moves in
// walletService.transferBalance. State lives in transferState (top of file).

// Stored numbers may be "2519...", "+2519..." or "09..." — the last 9 digits identify the line
const phoneKey = (text) => {
    const digits = String(text || '').replace(/\D/g, '');
    return digits.length >= 9 && digits.length <= 12 ? digits.slice(-9) : null;
};
const playerLabel = (u) => `${u.username || 'Player'} (📱 ••••${String(u.phoneNumber || '').slice(-4)})`;

bot.hears(/^\/transfer|Transfer 🔄/i, async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    if (!user || !user.phoneNumber) {
        return ctx.reply("እባክዎ መጀመሪያ ይመዝገቡ (/start)");
    }
    transferState.set(telegramId, { step: 'phone' });
    await ctx.reply(
        `🔄 Light Bingo - ገንዘብ ማስተላለፍ (Transfer)\n\n` +
        `💰 ቀሪ ሂሳብ (Balance): ${round2(user.balance)} ብር\n` +
        `ከ${walletService.TRANSFER_MIN} እስከ ${walletService.TRANSFER_MAX.toLocaleString('en-US')} ብር መላክ ይችላሉ።\n\n` +
        `ገንዘቡን የሚቀበለውን ተጫዋች የተመዘገበ ስልክ ቁጥር ይፃፉ (Type the receiver's registered phone number)።\nምሳሌ: 0912345678`
    );
});

bot.on('text', async (ctx, next) => {
    const telegramId = ctx.from.id.toString();
    const state = transferState.get(telegramId);
    if (!state) return next();

    const text = ctx.message.text.trim();
    const reservedWords = ['play', 'deposit', 'withdraw', 'transfer', 'balance', 'history', 'invite', 'how', 'update', 'help', 'start', 'work'];
    if (text.startsWith('/') || reservedWords.some(word => text.toLowerCase().startsWith(word))) {
        transferState.delete(telegramId);
        return next();
    }

    if (state.step === 'phone') {
        const key = phoneKey(text);
        if (!key) {
            return ctx.reply("እባክዎ ትክክለኛ ስልክ ቁጥር ይፃፉ (Please type a valid phone number)። ምሳሌ: 0912345678");
        }
        const matches = await User.find({ phoneNumber: new RegExp(`${key}$`), isBot: { $ne: true } })
            .select('telegramId username phoneNumber').limit(2).lean();
        if (matches.length !== 1) {
            return ctx.reply("❌ ይህ ስልክ ቁጥር ያለው ተጫዋች አልተገኘም። ቁጥሩን አረጋግጠው እንደገና ይፃፉ። (No single player is registered with this number — check it and try again.)");
        }
        const receiver = matches[0];
        if (receiver.telegramId === telegramId) {
            return ctx.reply("❌ ለራስዎ ገንዘብ መላክ አይችሉም። (You can't send money to yourself.) የሌላ ተጫዋች ቁጥር ይፃፉ።");
        }
        const toLabel = playerLabel(receiver);
        transferState.set(telegramId, { step: 'amount', toId: receiver.telegramId, toLabel });
        return ctx.reply(`👤 ተቀባይ (Receiver): ${toLabel}\n\nስንት ብር መላክ ይፈልጋሉ? (How much do you want to send?)\nከ${walletService.TRANSFER_MIN} እስከ ${walletService.TRANSFER_MAX.toLocaleString('en-US')} ብር — የብር መጠኑን ብቻ ይፃፉ (ምሳሌ: 50)`);
    }

    if (state.step === 'amount') {
        if (!/^\d+$/.test(text)) {
            return ctx.reply("እባክዎ ሙሉ የብር መጠን ብቻ ይፃፉ! (Whole birr only, e.g. 50)");
        }
        const amount = parseInt(text, 10);
        if (amount < walletService.TRANSFER_MIN || amount > walletService.TRANSFER_MAX) {
            return ctx.reply(`❌ ከ${walletService.TRANSFER_MIN} እስከ ${walletService.TRANSFER_MAX.toLocaleString('en-US')} ብር ብቻ መላክ ይቻላል። (Allowed: ${walletService.TRANSFER_MIN} - ${walletService.TRANSFER_MAX} birr)`);
        }
        const user = await User.findOne({ telegramId }).select('balance').lean();
        if (!user || (user.balance || 0) < amount) {
            return ctx.reply(`❌ በቂ ቀሪ ሂሳብ የለዎትም። (Not enough balance.) ቀሪ ሂሳብዎ: ${round2(user?.balance || 0)} ብር`);
        }
        const nonce = Date.now().toString(36);
        transferState.set(telegramId, { ...state, step: 'confirm', amount, nonce });
        return ctx.reply(
            `🔄 እባክዎ ያረጋግጡ (Please confirm):\n\n💰 መጠን (Amount): ${amount} ብር\n👤 ወደ (To): ${state.toLabel}\n\n⚠️ ከተላከ በኋላ መመለስ አይቻልም። (A sent transfer can't be undone.)`,
            Markup.inlineKeyboard([
                [Markup.button.callback("✅ አረጋግጥ (Confirm)", `tr_ok_${nonce}`)],
                [Markup.button.callback("❌ ሰርዝ (Cancel)", `tr_no_${nonce}`)]
            ])
        );
    }

    // Waiting on the confirm button — remind instead of guessing
    return ctx.reply("እባክዎ ከላይ ያለውን \"✅ አረጋግጥ\" ወይም \"❌ ሰርዝ\" ቁልፍ ይጫኑ። (Tap Confirm or Cancel above.)");
});

bot.action(/^tr_(ok|no)_(.+)$/, async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const state = transferState.get(telegramId);
    // A button from an older transfer, a double tap, or a bot restart
    if (!state || state.step !== 'confirm' || state.nonce !== ctx.match[2]) {
        return ctx.answerCbQuery("ይህ ጥያቄ ጊዜው አልፎበታል። እንደገና Transfer 🔄 ይጫኑ። (This request expired.)", { show_alert: true });
    }
    transferState.delete(telegramId);

    if (ctx.match[1] === 'no') {
        await ctx.answerCbQuery("ተሰርዟል (Cancelled)");
        return ctx.editMessageText("↩️ ማስተላለፉ ተሰርዟል። ምንም ገንዘብ አልተላከም። (Transfer cancelled — nothing was sent.)").catch(() => {});
    }

    const result = await walletService.transferBalance(telegramId, state.toId, state.amount)
        .catch(err => ({ success: false, error: err.message }));
    if (!result.success) {
        console.warn(`[Transfer] ${telegramId} -> ${state.toId} (${state.amount} birr) failed: ${result.error}`);
        const why = result.error === 'INSUFFICIENT_BALANCE'
            ? "በቂ ቀሪ ሂሳብ የለዎትም። (Not enough balance.)"
            : "ማስተላለፉ አልተሳካም፣ ምንም ገንዘብ አልተላከም። እባክዎ እንደገና ይሞክሩ። (Transfer failed — nothing was sent. Please try again.)";
        await ctx.answerCbQuery("❌", { show_alert: false });
        return ctx.editMessageText(`❌ ${why}`).catch(() => {});
    }

    const { transfer, sender, receiver } = result;
    const bonusNote = transfer.bonusAmount > 0
        ? `\n🎁 ከዚህ ውስጥ ${round2(transfer.bonusAmount)} ብር የቦነስ ገንዘብ ነው — ለጨዋታ ብቻ። (${round2(transfer.bonusAmount)} birr of it is bonus money, play only.)`
        : '';
    await ctx.answerCbQuery("✅ ተልኳል! (Sent)");
    await ctx.editMessageText(
        `✅ ${transfer.amount} ብር ወደ ${state.toLabel} ተልኳል! (Sent)${bonusNote}\n\n💰 ቀሪ ሂሳብ (Balance): ${round2(sender.balance)} ብር`
    ).catch(() => {});

    bot.telegram.sendMessage(
        receiver.telegramId,
        `💰 Light Bingo: ${playerLabel(sender)} ${transfer.amount} ብር ልኮልዎታል! (sent you ${transfer.amount} birr)${bonusNote}\n\n💰 ቀሪ ሂሳብ (Balance): ${round2(receiver.balance)} ብር`
    ).catch(err => console.warn(`[Transfer] couldn't notify receiver ${receiver.telegramId}:`, err.message));

    notifyAdmin(
        `🔄 አዲስ ማስተላለፍ (New Transfer)\n\n` +
        `👤 ከ (From): ${playerLabel(sender)} — ${sender.telegramId}\n` +
        `👤 ወደ (To): ${playerLabel(receiver)} — ${receiver.telegramId}\n` +
        `💰 መጠን: ${transfer.amount} ብር${transfer.bonusAmount > 0 ? ` (ቦነስ ${round2(transfer.bonusAmount)})` : ''}\n` +
        `#TR-${transfer._id}`
    );
});

// Play and Balance commands
bot.hears(/^\/play|Play 🎮/i, async (ctx) => {
    const webAppUrl = process.env.FRONTEND_URL && process.env.FRONTEND_URL.startsWith('https://') 
        ? process.env.FRONTEND_URL 
        : 'https://lightb.tech';

    const buttons = [[Markup.button.webApp("🎮 Light Bingo Play", webAppUrl)]];

    // Ludo shortcut, only while Ludo is open: ?open=ludo makes the mini app
    // go straight to Ludo (frontend/src/App.jsx)
    const ludoOpen = await require('../ludo/ludoManager').getSettings()
        .then(s => s.enabled)
        .catch(() => false);
    if (ludoOpen) {
        const ludoUrl = new URL(webAppUrl);
        ludoUrl.searchParams.set('open', 'ludo');
        buttons.push([Markup.button.webApp("🎲 Play Ludo (ሉዶ ይጫወቱ)", ludoUrl.toString())]);
    }

    await ctx.reply("ከታች ያለውን በመጫን ጨዋታውን ይጀምሩ:", Markup.inlineKeyboard(buttons));
});

bot.hears(/^\/balance|Balance 💳/i, async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    if (!user) {
        return ctx.reply("ተጠቃሚው አልተገኘም። እባክዎ እንደገና /start ይበሉ።");
    }

    // Show the withdrawable / play-only split only when there is locked bonus money
    const { realWallet, bonusBalance } = walletService.computeWithdrawSplit(user);
    const splitLines = bonusBalance > 0
        ? `\n💵 ማውጣት የሚቻል (Withdrawable): ${round2(realWallet)} ብር\n🎁 ቦነስ - ለጨዋታ ብቻ (Bonus, play only): ${round2(bonusBalance)} ብር`
        : '';
    const playLine = user.bonusPlayRemaining > 0
        ? `\n\n⚠️ ገንዘብ ለማውጣት ቢያንስ ${round2(user.bonusPlayRemaining)} ብር የሚያወጣ ካርድ መጫወት አለብዎት።`
        : '';
    await ctx.reply(`⚡ Light Bingo - የሂሳብ ዝርዝር (Balance)\n\n💰 ቀሪ ሂሳብ (Balance): ${round2(user.balance)} ብር${splitLines}${playLine}`);
});

// History Command
bot.hears(/^\/history|History 📜/i, async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const txns = await Transaction.find({ claimedBy: telegramId }).sort({ claimedAt: -1 }).limit(10);
    const withdrawals = await Withdrawal.find({ telegramId, source: { $ne: 'agent' } }).sort({ createdAt: -1 }).limit(5);
    const transfers = await Transfer.find({ $or: [{ fromId: telegramId }, { toId: telegramId }], status: 'completed' })
        .sort({ createdAt: -1 }).limit(5);

    let report = "";
    if (txns.length === 0 && withdrawals.length === 0 && transfers.length === 0) {
        return ctx.reply("📜 Light Bingo: እስካሁን ምንም የገቢ/ወጪ ታሪክ የለም (No transaction history found)።");
    }

    if (txns.length > 0) {
        report += "📜 የቅርብ ጊዜ የገቢ ታሪክ (Recent Deposits):\n";
        txns.forEach((t, i) => {
            const date = t.claimedAt ? new Date(t.claimedAt).toLocaleDateString() : 'Recent';
            report += `${i + 1}. +${t.amount} ብር | TXN: ${t.txnId} (${date})\n`;
        });
        report += "\n";
    }

    if (withdrawals.length > 0) {
        report += "💸 የቅርብ ጊዜ የማውጣት ጥያቄዎች (Recent Withdrawals):\n";
        withdrawals.forEach((w, i) => {
            const statusAm = w.status === 'approved' ? 'የፀደቀ'
                : w.status === 'rejected' ? 'ውድቅ የሆነ'
                : w.status === 'cancelled' ? 'በተጠቃሚው የተሰረዘ'
                : 'በሂደት ላይ (Pending)';
            report += `${i + 1}. -${w.amount} ብር | ${w.method} (${w.accountDetail}) - [${statusAm}]\n`;
        });
        report += "\n";
    }

    if (transfers.length > 0) {
        report += "🔄 የቅርብ ጊዜ ማስተላለፎች (Recent Transfers):\n";
        transfers.forEach((t, i) => {
            const date = new Date(t.createdAt).toLocaleDateString();
            report += t.fromId === telegramId
                ? `${i + 1}. -${t.amount} ብር | ወደ (to) ${t.toName || 'Player'} (${date})\n`
                : `${i + 1}. +${t.amount} ብር | ከ (from) ${t.fromName || 'Player'} (${date})\n`;
        });
    }

    await ctx.reply(report);

    // Offer a cancel button for any still-pending withdrawal, in case the
    // player navigated away from the original confirmation message.
    const pendingWithdrawals = withdrawals.filter(w => w.status === 'pending');
    for (const w of pendingWithdrawals) {
        await ctx.reply(
            `⏳ በሂደት ላይ: ${w.amount} ብር (${w.method})`,
            Markup.inlineKeyboard([
                Markup.button.callback("❌ ጥያቄውን ሰርዝ (Cancel Request)", `cancel_wd_${w._id}`)
            ])
        );
    }
});

// Invite / Referral Command
const handleInvite = async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    if (!user) return ctx.reply("እባክዎ መጀመሪያ ይመዝገቡ (/start)");

    const botUsername = ctx.botInfo ? ctx.botInfo.username : 'LightBingoBot';
    const inviteLink = `https://t.me/${botUsername}?start=${telegramId}`;

    const totalInvited = user.referralCount || 0;
    const earnedBlocks = Math.floor(totalInvited / 10);
    const claimedBlocks = user.rewardsClaimedCount || 0;
    const unclaimedBlocks = Math.max(0, earnedBlocks - claimedBlocks);
    const rewardToClaim = unclaimedBlocks * 10;

    const msg = `⚡ Light Bingo - ጓደኛ በመጋበዝ ይሸለሙ (Refer & Earn)!\n\nየእርስዎ መጋበዣ ሊንክ (Your Invite Link):\n${inviteLink}\n\n👥 የተጋበዙ ሰዎች ብዛት: ${totalInvited} ሰው(ዎች)\n🎯 የሽልማት ህግ: በየ 10 ግብዣ 10 ብር ሽልማት ያገኛሉ!\n\n🎁 ለመውሰድ የሚችሉት ሽልማት: ${rewardToClaim} ብር`;

    if (rewardToClaim > 0) {
        await ctx.reply(msg, {
            reply_markup: {
                inline_keyboard: [
                    [Markup.button.callback(`🎁 የጋበዙበትን ሽልማት ይውሰዱ (+${rewardToClaim} ብር)`, "claim_referral")]
                ]
            }
        });
    } else {
        await ctx.reply(msg);
    }
};

bot.hears(/^\/invite|\/invitations|Invite 👥/i, handleInvite);

bot.action('claim_referral', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    if (!user) return;

    const totalInvited = user.referralCount || 0;
    const earnedBlocks = Math.floor(totalInvited / 10);
    const claimedBlocks = user.rewardsClaimedCount || 0;
    const unclaimedBlocks = Math.max(0, earnedBlocks - claimedBlocks);
    const rewardToClaim = unclaimedBlocks * 10;

    if (rewardToClaim <= 0) {
        return ctx.reply("ለጊዜው የሚወሰድ የግብዣ ሽልማት የለም። 10 ሰው እስኪሞላ ድረስ መጋበዝዎን ይቀጥሉ!");
    }

    // Atomic update: only claim if rewardsClaimedCount hasn't changed since our read
    const updated = await User.findOneAndUpdate(
        { _id: user._id, rewardsClaimedCount: claimedBlocks },
        {
            $inc: { balance: rewardToClaim, rewardsClaimedCount: unclaimedBlocks }
        },
        { returnDocument: 'after' }
    );

    if (!updated) {
        return ctx.reply("እባክዎ እንደገና ይሞክሩ።");
    }

    await ctx.reply(`✅ Light Bingo: በተሳካ ሁኔታ የ ${rewardToClaim} ብር የግብዣ ሽልማት ተቀብለዋል! አዲሱ ቀሪ ሂሳብዎ: ${updated.balance} ብር።`);
    await ctx.deleteMessage().catch(() => {});
});

// Update Username Command
bot.hears(/^\/update_username|Update Username ✏️/i, async (ctx) => {
    let newName = '';
    const text = ctx.message.text;
    
    if (text.toLowerCase().startsWith('/update_username ')) {
        newName = text.split(' ').slice(1).join(' ').trim();
    }
    
    if (!newName) {
        return ctx.reply("እባክዎ መቀየር የሚፈልጉትን ስም ከትዕዛዙ አብረው ያስገቡ።\n\nምሳሌ (Example):\n/update_username Abebe");
    }

    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    if (user) {
        user.username = newName;
        await user.save();
        await ctx.reply(`✅ ስምዎ በተሳካ ሁኔታ ወደ "${newName}" ተቀይሯል። በ Light Bingo ጨዋታ ላይ ይህ ስም ይታያል!`);
    } else {
        await ctx.reply("እባክዎ መጀመሪያ /start ይበሉ።");
    }
});

// How to Play Command
bot.hears(/^\/how_to_play|How to Play 📖/i, async (ctx) => {
    const instructions = `📖 Light Bingo - አጨዋወትና አጠቃቀም መመሪያ:\n\n` +
        `1️⃣ ገንዘብ ማስገባት (How to Deposit):\n` +
        `   • /deposit የሚለውን ይጫኑና ቴሌብር ይምረጡ።\n` +
        `   • ቴሌብር (Telebirr): 0973047204\n` +
        `   • ⚠️ ጥብቅ ማሳሰቢያ: ገንዘቡን ሲልኩ ቦት ላይ በተመዘገቡበት (contact ባጋሩበት) ስልክ ቁጥር ብቻ ይላኩ!\n` +
        `   • ገንዘቡን እንደላኩ ሲስተሙ በራሱ ጊዜ ፈልጎ ወዲያውኑ ገቢ ያደርግልዎታል።\n\n` +
        `2️⃣ መግቢያና ምርጫ:\n` +
        `   • "⚡ Light Bingo 🎮" የሚለውን በመጫን ጨዋታውን ይክፈቱ።\n` +
        `   • መጫወት የሚፈልጉትን የክፍያ ክፍል (ለምሳሌ 10 ብር) ይምረጡ።\n\n` +
        `3️⃣ ካርድ መግዛት:\n` +
        `   • በ5 እና 10 ብር ክፍሎች በአንድ ዙር እስከ 6 ካርድ መግዛትና መጫወት ይችላሉ።\n` +
        `   • በ30 ብር ክፍል በአንድ ዙር እስከ 4 ካርድ መግዛትና መጫወት ይችላሉ።\n\n` +
        `4️⃣ የጨዋታ ሂደት:\n` +
        `   • ጨዋታው ሲጀመር ቁጥሮች በቅደም ተከተል ይወጣሉ።\n` +
        `   • የወጡት ቁጥሮች ካርድዎ ላይ ካሉ በመጫን (Tap) ማርክ ያድርጉባቸው።\n\n` +
        `5️⃣ ማሸነፍ (BINGO!):\n` +
        `   • መስመር ማለት በአግድም፣ ወደላይ/ታች ወይም በዲያጎናል ሙሉ (5 ቁጥሮች) ነው፤ 4ቱ ማዕዘኖችም እንደ አንድ መስመር ይቆጠራሉ።\n` +
        `   • ለማሸነፍ የሚያስፈልገው የመስመር ብዛት: 5 እና 10 ብር - 1 መስመር፣ 30 ብር - 2 መስመር።\n` +
        `   • የክፍሉን መስመሮች ካሟሉ፣ በፍጥነት "BINGO!" የሚለውን በተን ይጫኑ!\n` +
        `   • አሸናፊ ከሆኑ ወዲያውኑ የዙሩ አጠቃላይ ሽልማት ወደ ሂሳብዎ ገቢ ይሆናል።\n\n` +
        `⚡ መልካም እድል! 🍀`;
    await ctx.reply(instructions);
});

// Help Command
bot.hears(/^\/help|Help ❓/i, async (ctx) => {
    const helpText = `⚡ Light Bingo - የረዳት እና መረጃ ማዕከል (Help & Support):\n\n` +
        `💰 ገንዘብ ለማስገባት (/deposit):\n` +
        `   • ቴሌብር (Telebirr) አማራጭን ይምረጡ።\n` +
        `   • በተሰጠው ስልክ ቁጥር (0973047204) በተመዘገቡበት ስልክዎ ገንዘቡን ይላኩ።\n` +
        `   • ሲስተሙ በራሱ ጊዜ ወዲያውኑ ገቢ ያደርግልዎታል!\n\n` +
        `💸 ገንዘብ ለማውጣት (/withdraw):\n` +
        `   • ያሸነፉትን ገንዘብ ወደ ሂሳብዎ ለማስገባት መጠየቂያ (ቴሌብር፣ CBE አካውንት፣ ሌላ ባንክ)።\n\n` +
        `🔄 ገንዘብ ለማስተላለፍ (/transfer):\n` +
        `   • የተቀባዩን የተመዘገበ ስልክ ቁጥር በመፃፍ ለሌላ ተጫዋች ገንዘብ ይላኩ (ከ${walletService.TRANSFER_MIN} እስከ ${walletService.TRANSFER_MAX.toLocaleString('en-US')} ብር)።\n\n` +
        `📖 አጨዋወት (/how_to_play):\n` +
        `   • ጨዋታውንና ማስገቢያውን እንዴት እንደሚጠቀሙ ለማየት።\n\n` +
        `📞 ለተጨማሪ እርዳታ እና ለጥያቄዎች የ Light Bingo ድጋፍ ያግኙ:\n` +
        `👉 ቴሌግራም (Telegram): @LightBingoSupport\n` +
        `👉 ስልክ ቁጥር (Phone Support): 0973047204`;
    await ctx.reply(helpText);
});

// Agent program lives in its own bot (bot/agentBot.js) — point players there.
// Lazy require: agentBot.js requires this module.
bot.hears(/^\/agent|Work as Agent 💼/i, async (ctx) => {
    const agentBotUsername = await require('./agentBot').getAgentBotUsername();
    if (!agentBotUsername) {
        return ctx.reply("⚠️ የኤጀንት ፕሮግራሙ ለጊዜው አይገኝም። (The agent program is not available right now.)");
    }
    await ctx.reply(
        `💼 Light Bingo ኤጀንት ይሁኑ! (Work as an Agent)\n\n` +
        `ጓደኞችዎን በግል ሊንክዎ ይጋብዙ። ${COMMISSION_TEXT.am} (Invite friends with your link. ${COMMISSION_TEXT.en})\n\n` +
        `ለመቀላቀል ከታች ያለውን ቁልፍ ይጫኑ። (Tap the button below to join.)`,
        Markup.inlineKeyboard([Markup.button.url('💼 ኤጀንት ቦት ክፈት (Open Agent Bot)', `https://t.me/${agentBotUsername}`)])
    );
});

// Global Error Handler to prevent the bot from crashing
bot.catch((err, ctx) => {
    console.error(`⚠️ Bot Error for ${ctx.updateType}:`, err.message);
});

module.exports = bot;
module.exports.notifyAdmin = notifyAdmin;
