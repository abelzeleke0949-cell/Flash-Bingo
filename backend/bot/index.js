const { Telegraf, Markup } = require('telegraf');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Withdrawal = require('../models/Withdrawal');
const walletService = require('../services/walletService');
const bot = new Telegraf(process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN);

// Admin Telegram chat id — withdrawal requests & processing events are
// forwarded here so the admin doesn't have to watch the dashboard.
const ADMIN_TELEGRAM_ID = process.env.ADMIN_TELEGRAM_ID || '653440963';

const round2 = (n) => Math.round(n * 100) / 100;

// Fire-and-forget admin notification — never throws into game/user flows
async function notifyAdmin(text) {
    try {
        await bot.telegram.sendMessage(ADMIN_TELEGRAM_ID, text);
    } catch (err) {
        console.warn(`Failed notifying admin (${ADMIN_TELEGRAM_ID}):`, err.message);
    }
}

// Main menu helper
async function sendMainMenu(ctx, user) {
    const menuCommands = [
        ['Start 🚀', 'Play 🎮'],
        ['Deposit 💰', 'Withdraw 💸'],
        ['Transfer 🔄', 'Balance 💳'],
        ['History 📜', 'Invite 👥'],
        ['How to Play 📖', 'Update Username ✏️'],
        ['Help ❓']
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
    let existingUser = await User.findOne({ telegramId });

    const referrerId = ctx.message.text.split(' ')[1];
    if (referrerId && referrerId !== telegramId && !existingUser) {
        existingUser = new User({ telegramId, username, referredBy: referrerId, balance: 0 });
        await existingUser.save().catch(() => {});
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
    const phoneNumber = ctx.message.contact.phone_number;

    let user = await User.findOne({ telegramId });
    const isNewRegistration = !user || !user.phoneNumber;

    if (!user) {
        user = new User({
            telegramId,
            username: ctx.from.username || ctx.from.first_name || "Unknown",
            phoneNumber,
            balance: 10,
            bonusBalance: 10
        });
    } else {
        user.phoneNumber = phoneNumber;
        if (isNewRegistration) {
            user.balance = (user.balance || 0) + 10;
            user.bonusBalance = (user.bonusBalance || 0) + 10;
            if (user.referredBy) {
                const referrer = await User.findOne({ telegramId: user.referredBy });
                if (referrer) {
                    referrer.referralCount = (referrer.referralCount || 0) + 1;
                    await referrer.save();
                    try {
                        await bot.telegram.sendMessage(
                            referrer.telegramId,
                            `⚡ Light Bingo: የተጋበዘ ጓደኛዎ ተመዝግቧል! አጠቃላይ የተጋበዙ ሰዎች ብዛት: ${referrer.referralCount} ሆነዋል።\n\nበየ 10 ሰው 5 ብር የቦነስ ሽልማት ያገኛሉ! ለመመልከት /invite ይበሉ።`
                        );
                    } catch (err) {}
                }
            }
        }
    }
    await user.save();

    if (isNewRegistration) {
        await ctx.reply(
            `⚡ Light Bingo ምዝገባው ተጠናቋል! 🎉 10 ብር የእንኳን ደህና መጡ ሽልማት አግኝተዋል።`,
            Markup.inlineKeyboard([
                Markup.button.callback("ሽልማትዎን ይውሰዱ 🎁", "claim_reward")
            ])
        );
    } else {
        await ctx.reply("ስልክ ቁጥርዎ ተሻሽሏል!");
        await sendMainMenu(ctx, user);
    }
});

bot.action('claim_reward', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    
    if (user) {
        await ctx.editMessageText(`✅ የእንኳን ደህና መጡ 10 ብር ሽልማት ሂሳብዎ ላይ ገቢ ሆኗል! አጠቃላይ ሂሳብ: ${user.balance} ብር።`);
        await sendMainMenu(ctx, user);
    }
});

// Deposit flow (Restricted to Telebirr Only)
bot.hears(/^\/deposit|Deposit 💰/i, async (ctx) => {
    await ctx.reply(
        "⚡ Light Bingo - የገንዘብ ማስገቢያ አማራጭ (Deposit Option):\nከ20 ብር እስከ 10,000 ብር ማስገባት ይችላሉ።\n\nየመክፈያ አማራጩን ይምረጡ:",
        Markup.inlineKeyboard([
            [Markup.button.callback("ቴሌብር (Telebirr) 📱", "pay_telebirr")]
        ])
    );
});

bot.action('pay_telebirr', async (ctx) => {
    const msg = `📱 Light Bingo - የቴሌብር (Telebirr) መክፈያ አድራሻ:\n\n1. ስልክ ቁጥር: 0973047204\n2. ማስገባት የሚፈልጉትን ገንዘብ ይላኩ (20 - 10,000 ብር)\n\n⚠️ ጠቃሚ ማሳሰቢያ: ገንዘቡን ሲልኩ እዚህ ቦት ላይ በተመዘገቡበት (contact share ባደረጉበት) ስልክ ቁጥር ብቻ ይላኩ!\n\nገንዘቡ እንደተላከ ሲስተሙ በራሱ ጊዜ ወዲያውኑ ወደ ሂሳብዎ ገቢ ያደርጋል። ምንም አይነት የትራንዛክሽን ቁጥር መላክ አያስፈልግዎትም! ⚡`;
    await ctx.reply(msg);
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


// Withdrawal flow with Admin Queue recording
bot.hears(/^\/withdraw|Withdraw 💸/i, async (ctx) => {
    await ctx.reply(
        "⚡ Light Bingo - የገንዘብ ማውጫ አማራጭዎን ይምረጡ:",
        Markup.inlineKeyboard([
            [Markup.button.callback("ቴሌብር (Telebirr)", "withdraw_telebirr")],
            [Markup.button.callback("የኢትዮጵያ ንግድ ባንክ (CBE Account)", "withdraw_cbe_acc")],
            [Markup.button.callback("CBE Wallet", "withdraw_cbe_wallet")]
        ])
    );
});

// State for conversational withdrawal
const withdrawalState = new Map();

bot.action('withdraw_telebirr', async (ctx) => {
    withdrawalState.set(ctx.from.id.toString(), 'Telebirr');
    await ctx.reply("ስንት ብር ማውጣት ይፈልጋሉ?\n\n⚠️ ዝቅተኛ (Minimum) ማውጣት: 30 ብር\n\nእባክዎ ማውጣት የሚፈልጉትን የብር መጠን ብቻ ይፃፉ (ምሳሌ: 50)");
});

bot.action('withdraw_cbe_wallet', async (ctx) => {
    withdrawalState.set(ctx.from.id.toString(), 'CBE Wallet');
    await ctx.reply("ስንት ብር ማውጣት ይፈልጋሉ?\n\n⚠️ ዝቅተኛ (Minimum) ማውጣት: 30 ብር\n\nእባክዎ ማውጣት የሚፈልጉትን የብር መጠን ብቻ ይፃፉ (ምሳሌ: 50)");
});

bot.action('withdraw_cbe_acc', async (ctx) => {
    withdrawalState.set(ctx.from.id.toString(), 'CBE Account');
    await ctx.reply("ስንት ብር ማውጣት ይፈልጋሉ? እና የCBE አካውንት ቁጥርዎን ይፃፉ\n\n⚠️ ዝቅተኛ (Minimum) ማውጣት: 30 ብር\n\nምሳሌ: 50 1000123456789");
});

bot.on('text', async (ctx, next) => {
    const telegramId = ctx.from.id.toString();
    if (!withdrawalState.has(telegramId)) {
        return next();
    }

    const method = withdrawalState.get(telegramId);
    const text = ctx.message.text.trim();
    
    // Cancel withdrawal state if they click a main menu button or send a command
    const reservedWords = ['play', 'deposit', 'withdraw', 'balance', 'history', 'invite', 'how', 'update', 'help', 'start'];
    if (text.startsWith('/') || reservedWords.some(word => text.toLowerCase().startsWith(word))) {
        withdrawalState.delete(telegramId);
        return next();
    }

    const user = await User.findOne({ telegramId });
    if (!user) return ctx.reply("እባክዎ መጀመሪያ ይመዝገቡ (/start)");

    let amount = 0;
    let accountDetail = user.phoneNumber || "No phone registered";

    if (method === 'CBE Account') {
        const parts = text.split(' ');
        amount = parseInt(parts[0]);
        if (parts.length > 1) {
            accountDetail = parts[1];
        } else {
            return ctx.reply("እባክዎ መጠኑን እና አካውንት ቁጥሩን በአንድ ላይ ይፃፉ! (ምሳሌ: 50 1000123456789)");
        }
    } else {
        amount = parseInt(text);
        if (!user.phoneNumber) {
            return ctx.reply("❌ ስልክ ቁጥር አልተመዘገበም። እባክዎ /start በመጫን ስልክዎን ያስመዝግቡ።");
        }
    }

    if (isNaN(amount) || amount <= 0) {
        return ctx.reply("እባክዎ ትክክለኛ የብር መጠን ያስገቡ! (ምሳሌ: 50)");
    }

    // Enforce a 30 birr minimum withdrawal. Leave withdrawalState intact so the
    // player can just retype a valid amount without restarting the flow.
    const MIN_WITHDRAW = 30;
    if (amount < MIN_WITHDRAW) {
        return ctx.reply(`❌ ቢያንስ ${MIN_WITHDRAW} ብር ማውጣት ይችላሉ። ከ${MIN_WITHDRAW} ብር በታች ማውጣት አይቻልም።`);
    }

    if (user.balance < amount) {
        return ctx.reply(`❌ ለማውጣት በቂ ቀሪ ሂሳብ የለዎትም። (ቀሪ ሂሳብዎ: ${user.balance} ብር ነው)`);
    }

    // Cap withdrawals to real deposits (+ a small bonus allowance) so bonus/
    // referral winnings can be played but not cashed straight out — see
    // walletService.getWithdrawableAmount() for how this is computed.
    const { realWallet } = await walletService.getWithdrawableAmount(telegramId);
    if (amount > realWallet) {
        // Leave withdrawalState intact, same as the other validation failures
        // above, so they can just retype a smaller amount without restarting.
        return ctx.reply(
            `❌ በአሁኑ ጊዜ ${realWallet} ብር ብቻ ማውጣት ይችላሉ።\n\n` +
            `የተቀረው ${round2(user.balance - realWallet)} ብር ከቦነስ/ከጨዋታ ያሸነፉት ገንዘብ ሲሆን ገንዘብ ካስገቡ (deposit) በኋላ ሙሉ በሙሉ ማውጣት ይችላሉ።\n\n` +
            `💰 ገንዘብ ለማስገባት: /deposit`
        );
    }

    const result = await walletService.freezeBalance(telegramId, amount);
    
    if (!result.success) {
        return ctx.reply("❌ የሂሳብ ማውጫ ጥያቄ አልተሳካም። እባክዎ እንደገና ይሞክሩ።");
    }

    const withdrawal = await new Withdrawal({
        telegramId,
        username: user.username || ctx.from.first_name || "Unknown",
        amount: amount,
        method: method,
        accountDetail: accountDetail
    }).save();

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

// Player-initiated cancellation of their own still-pending withdrawal —
// unfreezes the held funds back to balance. Only works while status is
// still 'pending'; once an admin approves/rejects it, this becomes a no-op
// so a stale cancel button can't undo an already-processed request.
bot.action(/^cancel_wd_(.+)$/, async (ctx) => {
    const withdrawalId = ctx.match[1];
    const telegramId = ctx.from.id.toString();

    const withdrawal = await Withdrawal.findOne({ _id: withdrawalId, telegramId });
    if (!withdrawal) {
        return ctx.answerCbQuery("ጥያቄው አልተገኘም።", { show_alert: true });
    }
    if (withdrawal.status !== 'pending') {
        return ctx.answerCbQuery("ይህ ጥያቄ ቀደም ብሎ ተስተናግዷል፣ መሰረዝ አይቻልም።", { show_alert: true });
    }

    const walletResult = await walletService.unfreezeBalance(telegramId, withdrawal.amount);
    if (!walletResult.success) {
        return ctx.answerCbQuery("መሰረዝ አልተቻለም። እባክዎ ደጋግመው ይሞክሩ ወይም ድጋፍ ያግኙ።", { show_alert: true });
    }

    withdrawal.status = 'cancelled';
    withdrawal.adminComment = 'Cancelled by player';
    withdrawal.processedAt = new Date();
    await withdrawal.save();

    notifyAdmin(`↩️ #WD-${withdrawal._id} በተጠቃሚው ተሰርዟል (CANCELLED BY PLAYER) — ${withdrawal.amount} ብር ወደ ${withdrawal.telegramId} ተመልሷል`);

    await ctx.answerCbQuery("✅ ጥያቄው ተሰርዟል!");
    await ctx.editMessageText(`↩️ ጥያቄው ተሰርዟል። ${withdrawal.amount} ብር ወደ ሂሳብዎ ተመልሷል።\nቀሪ ሂሳብ: ${walletResult.user.balance} ብር`);
});

// Play and Balance commands
bot.hears(/^\/play|Play 🎮/i, async (ctx) => {
    const webAppUrl = process.env.FRONTEND_URL && process.env.FRONTEND_URL.startsWith('https://') 
        ? process.env.FRONTEND_URL 
        : 'https://lightb.tech';

    await ctx.reply("ከታች ያለውን በመጫን ጨዋታውን ይጀምሩ:", Markup.inlineKeyboard([
        Markup.button.webApp("🎮 Light Bingo Play", webAppUrl)
    ]));
});

bot.hears(/^\/balance|Balance 💳/i, async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    if (!user) {
        return ctx.reply("ተጠቃሚው አልተገኘም። እባክዎ እንደገና /start ይበሉ።");
    }

    const { realWallet, bonusBalance } = await walletService.getWithdrawableAmount(telegramId);

    // Always show the three numbers separately (real / bonus / total) so
    // players never see one confusing lump sum — they can always see exactly
    // what's cashable now vs. what needs a deposit to unlock.
    let msg = `⚡ Light Bingo - የሂሳብ ዝርዝር (Balance)\n\n` +
        `💵 እውነተኛ ገንዘብ (ማውጣት የሚችሉት): ${round2(realWallet)} ብር\n` +
        `🎁 የቦነስ ገንዘብ (ገና ማውጣት የማይቻል): ${round2(bonusBalance)} ብር\n` +
        `━━━━━━━━━━━━━\n` +
        `💰 ጠቅላላ ሂሳብ (Total): ${round2(user.balance)} ብር`;

    if (bonusBalance > 0) {
        msg += `\n\nየቦነስ ገንዘብን ለማውጣት እባክዎ መጀመሪያ ገንዘብ ያስገቡ (/deposit)።`;
    }

    await ctx.reply(msg);
});

// History Command
bot.hears(/^\/history|History 📜/i, async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const txns = await Transaction.find({ claimedBy: telegramId }).sort({ claimedAt: -1 }).limit(10);
    const withdrawals = await Withdrawal.find({ telegramId }).sort({ createdAt: -1 }).limit(5);

    let report = "";
    if (txns.length === 0 && withdrawals.length === 0) {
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
    const earnedBlocks = Math.floor(totalInvited / 4);
    const claimedBlocks = user.rewardsClaimedCount || 0;
    const unclaimedBlocks = Math.max(0, earnedBlocks - claimedBlocks);
    const rewardToClaim = unclaimedBlocks * 10;

    const msg = `⚡ Light Bingo - ጓደኛ በመጋበዝ ይሸለሙ (Refer & Earn)!\n\nየእርስዎ መጋበዣ ሊንክ (Your Invite Link):\n${inviteLink}\n\n👥 የተጋበዙ ሰዎች ብዛት: ${totalInvited} ሰው(ዎች)\n🎯 የሽልማት ህግ: በየ 4 ግብዣ 10 ብር የቦነስ ሽልማት ያገኛሉ!\n\n🎁 ለመውሰድ የሚችሉት ሽልማት: ${rewardToClaim} ብር`;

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
    const earnedBlocks = Math.floor(totalInvited / 4);
    const claimedBlocks = user.rewardsClaimedCount || 0;
    const unclaimedBlocks = Math.max(0, earnedBlocks - claimedBlocks);
    const rewardToClaim = unclaimedBlocks * 10;

    if (rewardToClaim <= 0) {
        return ctx.reply("ለጊዜው የሚወሰድ የግብዣ ሽልማት የለም። 4 ሰው እስኪሞላ ድረስ መጋበዝዎን ይቀጥሉ!");
    }

    // Atomic update: only claim if rewardsClaimedCount hasn't changed since our read
    const updated = await User.findOneAndUpdate(
        { _id: user._id, rewardsClaimedCount: claimedBlocks },
        {
            $inc: { balance: rewardToClaim, bonusBalance: rewardToClaim, rewardsClaimedCount: unclaimedBlocks }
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
        `   • ቴሌብር (Telebirr): 09XXXXXXXX\n` +
        `   • ⚠️ ጥብቅ ማሳሰቢያ: ገንዘቡን ሲልኩ ቦት ላይ በተመዘገቡበት (contact ባጋሩበት) ስልክ ቁጥር ብቻ ይላኩ!\n` +
        `   • ገንዘቡን እንደላኩ ሲስተሙ በራሱ ጊዜ ፈልጎ ወዲያውኑ ገቢ ያደርግልዎታል።\n\n` +
        `2️⃣ መግቢያና ምርጫ:\n` +
        `   • "⚡ Light Bingo 🎮" የሚለውን በመጫን ጨዋታውን ይክፈቱ።\n` +
        `   • መጫወት የሚፈልጉትን የክፍያ ክፍል (ለምሳሌ 10 ብር) ይምረጡ።\n\n` +
        `3️⃣ ካርድ መግዛት:\n` +
        `   • በ10 ብር ክፍል በአንድ ዙር እስከ 4 ካርድ መግዛትና መጫወት ይችላሉ።\n` +
        `   • በ50፣ 100፣ 200 እና 500 ብር ክፍሎች በአንድ ዙር 1 ካርድ ብቻ ይገዙና ይጫወታሉ።\n\n` +
        `4️⃣ የጨዋታ ሂደት:\n` +
        `   • ጨዋታው ሲጀመር ቁጥሮች በቅደም ተከተል ይወጣሉ።\n` +
        `   • የወጡት ቁጥሮች ካርድዎ ላይ ካሉ በመጫን (Tap) ማርክ ያድርጉባቸው።\n\n` +
        `5️⃣ ማሸነፍ (BINGO!):\n` +
        `   • በካርድዎ ላይ በአግድም፣ ወደላይ/ታች ወይም በዲያጎናል በኩል ሙሉ መስመር (5 ቁጥሮች) ከተሟሉ፣ በፍጥነት "BINGO!" የሚለውን በተን ይጫኑ!\n` +
        `   • አሸናፊ ከሆኑ ወዲያውኑ የዙሩ አጠቃላይ ሽልማት ወደ ሂሳብዎ ገቢ ይሆናል።\n\n` +
        `⚡ መልካም እድል! 🍀`;
    await ctx.reply(instructions);
});

// Help Command
bot.hears(/^\/help|Help ❓/i, async (ctx) => {
    const helpText = `⚡ Light Bingo - የረዳት እና መረጃ ማዕከል (Help & Support):\n\n` +
        `💰 ገንዘብ ለማስገባት (/deposit):\n` +
        `   • ቴሌብር (Telebirr) አማራጭን ይምረጡ።\n` +
        `   • በተሰጠው ስልክ ቁጥር (0703431313) በተመዘገቡበት ስልክዎ ገንዘቡን ይላኩ።\n` +
        `   • ሲስተሙ በራሱ ጊዜ ወዲያውኑ ገቢ ያደርግልዎታል!\n\n` +
        `💸 ገንዘብ ለማውጣት (/withdraw):\n` +
        `   • ያሸነፉትን ገንዘብ ወደ ሂሳብዎ ለማስገባት መጠየቂያ (ቴሌብር፣ CBE አካውንት፣ CBE Wallet)።\n\n` +
        `📖 አጨዋወት (/how_to_play):\n` +
        `   • ጨዋታውንና ማስገቢያውን እንዴት እንደሚጠቀሙ ለማየት።\n\n` +
        `📞 ለተጨማሪ እርዳታ እና ለጥያቄዎች የ Light Bingo ድጋፍ ያግኙ:\n` +
        `👉 ቴሌግራም (Telegram): @LightBingoSupport\n` +
        `👉 ስልክ ቁጥር (Phone Support): 0703431313`;
    await ctx.reply(helpText);
});

// Global Error Handler to prevent the bot from crashing
bot.catch((err, ctx) => {
    console.error(`⚠️ Bot Error for ${ctx.updateType}:`, err.message);
});

module.exports = bot;
module.exports.notifyAdmin = notifyAdmin;
