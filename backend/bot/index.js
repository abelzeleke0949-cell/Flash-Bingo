const { Telegraf, Markup } = require('telegraf');
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Withdrawal = require('../models/Withdrawal');
const bot = new Telegraf(process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN);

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
        // Create initial record to track referrer
        existingUser = new User({ telegramId, username, referredBy: referrerId, balance: 0 });
        await existingUser.save().catch(() => {});
    }

    if (!existingUser || !existingUser.phoneNumber) {
        await ctx.reply(
            "እንኳን ወደ ፊኒክስ ቢንጎ በደህና መጡ! ምዝገባውን ለማጠናቀቅ እባክዎ ስልክ ቁጥርዎን ያጋሩ።",
            Markup.keyboard([
                Markup.button.contactRequest("ስልክ ቁጥርዎን ያጋሩ 📱")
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
            balance: 20
        });
    } else {
        user.phoneNumber = phoneNumber;
        if (isNewRegistration) {
            user.balance = (user.balance || 0) + 20;
            if (user.referredBy) {
                const referrer = await User.findOne({ telegramId: user.referredBy });
                if (referrer) {
                    referrer.referralCount = (referrer.referralCount || 0) + 1;
                    await referrer.save();
                    try {
                        await bot.telegram.sendMessage(
                            referrer.telegramId,
                            `🎉 የተጋበዘ ጓደኛዎ ተመዝግቧል! አጠቃላይ የተጋበዙ ሰዎች ብዛት: ${referrer.referralCount} ሆነዋል።\n\nበየ 10 ሰው 20 ብር የቦነስ ሽልማት ያገኛሉ! ለመመልከት /invite ይበሉ።`
                        );
                    } catch (err) {}
                }
            }
        }
    }
    await user.save();

    if (isNewRegistration) {
        await ctx.reply(
            `ምዝገባው ተጠናቋል! 🎉 የእንኳን ደህና መጡ ሽልማት አግኝተዋል።`,
            Markup.inlineKeyboard([
                Markup.button.callback("ሽልማትዎን ይውሰዱ 🎁", "claim_reward")
            ])
        );
    } else {
        await ctx.reply("ስልክ ቁጥርዎ አัป데이트 ተደርጓል!");
        await sendMainMenu(ctx, user);
    }
});

bot.action('claim_reward', async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    
    if (user) {
        await ctx.editMessageText(`✅ የእንኳን ደህና መጡ 20 ብር ሽልማት ሂሳብዎ ላይ ገቢ ሆኗል! አጠቃላይ ሂሳብ: ${user.balance} ብር።`);
        await sendMainMenu(ctx, user);
    }
});

// Deposit flow (Restricted to Telebirr Only)
bot.hears(/^\/deposit|Deposit 💰/i, async (ctx) => {
    await ctx.reply(
        "የገንዘብ ማስገቢያ አማራጭ (Deposit Option):\nከ20 ብር እስከ 10,000 ብር ማስገባት ይችላሉ።\n\nየመክፈያ አማራጩን ይምረጡ:",
        Markup.inlineKeyboard([
            [Markup.button.callback("ቴሌብር (Telebirr) 📱", "pay_telebirr")]
        ])
    );
});

bot.action('pay_telebirr', async (ctx) => {
    const msg = `📱 የቴሌብር (Telebirr) መክፈያ አድራሻ:\n\n1. ስልክ ቁጥር: 0980126415 (ባለቤት: Abel Zeleke)\n2. ማስገባት የሚፈልጉትን ገንዘብ ይላኩ (20 - 10,000 ብር)\n\n⚠️ ጠቃሚ ማሳሰቢያ: ገንዘቡን ሲልኩ እዚህ ቦት ላይ በተመዘገቡበት (contact share ባደረጉበት) ስልክ ቁጥር ብቻ ይላኩ!\n\nገንዘብዎ እንደተላከ ሲስተሙ በራሱ ጊዜ ወዲያውኑ ወደ ሂሳብዎ ገቢ ያደርጋል። ምንም አይነት የትራንዛክሽን ቁጥር መላክ አያስፈልግዎትም! 🚀`;
    await ctx.reply(msg);
});

bot.command('pay', async (ctx) => {
    const amount = ctx.message.text.split(' ')[1];
    if (!amount || isNaN(amount) || amount < 20 || amount > 10000) {
        return ctx.reply("እባክዎ ትክክለኛ መጠን ያስገቡ (ከ20 - 10000 ብር)። ምሳሌ: /pay 100");
    }
    await ctx.reply(
        `የክፍያ ትዕዛዝዎ ተመዝግቧል።\n\nእባክዎ ${amount} ብር ከዚህ በታች ወዳለው የቴሌብር አድራሻ ይላኩ:\n👉 0980126415 (Abel Zeleke)\n\n⚠️ ማሳሰቢያ: እባክዎ በተመዘገቡበት ስልክ ቁጥር ብቻ ገንዘቡን ይላኩ። ሲልኩ ሲስተሙ ወዲያውኑ ፈልጎ ሂሳብዎን በራሱ ያሳድጋል! (የትራንዛክሽን ቁጥር አያስፈልግም)`
    );
});

// The /claim command has been completely removed in favor of automatic deposits based on masked phone numbers.


// Withdrawal flow with Admin Queue recording
bot.hears(/^\/withdraw|Withdraw 💸/i, async (ctx) => {
    await ctx.reply(
        "የገንዘብ ማውጫ አማራጭዎን ይምረጡ:",
        Markup.inlineKeyboard([
            [Markup.button.callback("ቴሌብር (Telebirr)", "withdraw_telebirr")],
            [Markup.button.callback("የኢትዮጵያ ንግድ ባንክ (CBE Account)", "withdraw_cbe_acc")],
            [Markup.button.callback("CBE Wallet", "withdraw_cbe_wallet")]
        ])
    );
});

bot.action('withdraw_telebirr', async (ctx) => {
    await ctx.reply("በቴሌብር ለማውጣት: እባክዎ ስልክ ቁጥርዎን በሚከተለው ትዕዛዝ ያስገቡ:\n/telebirr <የስልክ_ቁጥር>\n\nምሳሌ: /telebirr 0911234567");
});

bot.action('withdraw_cbe_acc', async (ctx) => {
    await ctx.reply("በCBE አካውንት ለማውጣት: እባክዎ የአካውንት ቁጥርዎን በሚከተለው ትዕዛዝ ያስገቡ:\n/cbe_acc <የአካውንት_ቁጥር>\n\nምሳሌ: /cbe_acc 1000123456789");
});

bot.action('withdraw_cbe_wallet', async (ctx) => {
    await ctx.reply("በCBE Wallet ለማውጣት: እባክዎ ስልክ ቁጥርዎን በሚከተለው ትዕዛዝ ያስገቡ:\n/cbe_wallet <ስልክ_ቁጥር>\n\nምሳሌ: /cbe_wallet 0911234567");
});

bot.command('telebirr', async (ctx) => {
    const phone = ctx.message.text.split(' ')[1];
    if (!phone) return ctx.reply("እባክዎ ስልክ ቁጥርዎን ያስገቡ። ምሳሌ: /telebirr 0911234567");

    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    if (!user) return ctx.reply("እባክዎ መጀመሪያ ይመዝገቡ (/start)");

    const amount = user.balance || 0;
    if (amount <= 0) {
        return ctx.reply("❌ ለማውጣት በቂ ቀሪ ሂሳብ የለዎትም (0 ብር ላይ ነዎት)።");
    }

    // ATOMIC: Freeze balance immediately to prevent double-spend
    const walletService = require('../services/walletService');
    const result = await walletService.freezeBalance(telegramId, amount);
    
    if (!result.success) {
        return ctx.reply("❌ የሂሳብ ማውጫ ጥያቄ አልተሳካም። እባክዎ እንደገና ይሞክሩ።");
    }

    await new Withdrawal({
        telegramId,
        username: user.username || ctx.from.first_name || "Unknown",
        amount: amount,
        method: 'Telebirr',
        accountDetail: phone
    }).save();

    await ctx.reply(`✅ የቴሌብር ማውጫ ጥያቄዎ ለገምጋሚ ተመዝግቧል። (${amount} ብር ወደ ${phone})\n\n⚠️ መጠኑ ከሂሳብዎ ተይዟል። በአስተዳዳሪ (Admin) ሲፀድቅ ይላካል!\nቀሪ ሂሳብ: ${result.user.balance} ብር`);
    await sendMainMenu(ctx, result.user);
});

bot.command('cbe_acc', async (ctx) => {
    const acc = ctx.message.text.split(' ')[1];
    if (!acc) return ctx.reply("እባክዎ የአካውንት ቁጥርዎን ያስገቡ። ምሳሌ: /cbe_acc 1000123456789");
    
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    if (!user) return ctx.reply("እባክዎ መጀመሪያ ይመዝገቡ (/start)");

    const amount = user.balance || 0;
    if (amount <= 0) {
        return ctx.reply("❌ ለማውጣት በቂ ቀሪ ሂሳብ የለዎትም (0 ብር ላይ ነዎት)።");
    }

    // ATOMIC: Freeze balance immediately to prevent double-spend
    const walletService = require('../services/walletService');
    const result = await walletService.freezeBalance(telegramId, amount);
    
    if (!result.success) {
        return ctx.reply("❌ የሂሳብ ማውጫ ጥያቄ አልተሳካም። እባክዎ እንደገና ይሞክሩ።");
    }

    await new Withdrawal({
        telegramId,
        username: user.username || ctx.from.first_name || "Unknown",
        amount: amount,
        method: 'CBE Account',
        accountDetail: acc
    }).save();

    await ctx.reply(`✅ የCBE አካውንት ማውጫ ጥያቄዎ ለገምጋሚ ተመዝግቧል። (${amount} ብር ወደ ${acc})\n\n⚠️ መጠኑ ከሂሳብዎ ተይዟል። በአስተዳዳሪ (Admin) ሲፀድቅ ይላካል!\nቀሪ ሂሳብ: ${result.user.balance} ብር`);
    await sendMainMenu(ctx, result.user);
});

bot.command('cbe_wallet', async (ctx) => {
    const phone = ctx.message.text.split(' ')[1];
    if (!phone) return ctx.reply("እባክዎ ስልክ ቁጥርዎን ያስገቡ። ምሳሌ: /cbe_wallet 0911234567");
    
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    if (!user) return ctx.reply("እባክዎ መጀመሪያ ይመዝገቡ (/start)");

    const amount = user.balance || 0;
    if (amount <= 0) {
        return ctx.reply("❌ ለማውጣት በቂ ቀሪ ሂሳብ የለዎትም (0 ብር ላይ ነዎት)።");
    }

    // ATOMIC: Freeze balance immediately to prevent double-spend
    const walletService = require('../services/walletService');
    const result = await walletService.freezeBalance(telegramId, amount);
    
    if (!result.success) {
        return ctx.reply("❌ የሂሳብ ማውጫ ጥያቄ አልተሳካም። እባክዎ እንደገና ይሞክሩ።");
    }

    await new Withdrawal({
        telegramId,
        username: user.username || ctx.from.first_name || "Unknown",
        amount: amount,
        method: 'CBE Wallet',
        accountDetail: phone
    }).save();

    await ctx.reply(`✅ የCBE Wallet ማውጫ ጥያቄዎ ለገምጋሚ ተመዝግቧል። (${amount} ብር ወደ ${phone})\n\n⚠️ መጠኑ ከሂሳብዎ ተይዟል። በአስተዳዳሪ (Admin) ሲፀድቅ ይላካል!\nቀሪ ሂሳብ: ${result.user.balance} ብር`);
    await sendMainMenu(ctx, result.user);
});

// Play and Balance commands
bot.hears(/^\/play|Play 🎮/i, async (ctx) => {
    await ctx.reply("ከታች ያለውን በመጫን ጨዋታውን ይጀምሩ:", Markup.inlineKeyboard([
        Markup.button.webApp("Phoenix Bingo 🎰", process.env.FRONTEND_URL)
    ]));
});

bot.hears(/^\/balance|Balance 💳/i, async (ctx) => {
    const user = await User.findOne({ telegramId: ctx.from.id.toString() });
    if (user) {
        await ctx.reply(`የእርስዎ ቀሪ ሂሳብ: ${user.balance} ብር ነው`);
    } else {
        await ctx.reply("ተጠቃሚው አልተገኘም። እባክዎ እንደገና /start ይበሉ።");
    }
});

// History Command
bot.hears(/^\/history|History 📜/i, async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const txns = await Transaction.find({ claimedBy: telegramId }).sort({ claimedAt: -1 }).limit(10);
    const withdrawals = await Withdrawal.find({ telegramId }).sort({ createdAt: -1 }).limit(5);

    let report = "";
    if (txns.length === 0 && withdrawals.length === 0) {
        return ctx.reply("📜 እስካሁን ምንም የገቢ/ወጪ ታሪክ የለም (No transaction history found)።");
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
            const statusAm = w.status === 'approved' ? 'የፀደቀ' : (w.status === 'rejected' ? 'ውድቅ የሆነ' : 'በሂደት ላይ (Pending)');
            report += `${i + 1}. -${w.amount} ብር | ${w.method} (${w.accountDetail}) - [${statusAm}]\n`;
        });
    }

    await ctx.reply(report);
});

// Invite / Referral Command
const handleInvite = async (ctx) => {
    const telegramId = ctx.from.id.toString();
    const user = await User.findOne({ telegramId });
    if (!user) return ctx.reply("እባክዎ መጀመሪያ ይመዝገቡ (/start)");

    const botUsername = ctx.botInfo ? ctx.botInfo.username : 'PhoenixBingoBot';
    const inviteLink = `https://t.me/${botUsername}?start=${telegramId}`;

    const totalInvited = user.referralCount || 0;
    const earnedBlocks = Math.floor(totalInvited / 10);
    const claimedBlocks = user.rewardsClaimedCount || 0;
    const unclaimedBlocks = Math.max(0, earnedBlocks - claimedBlocks);
    const rewardToClaim = unclaimedBlocks * 20;

    const msg = `🎉 ጓደኛ በመጋበዝ ይሸለሙ (Refer & Earn)!\n\nየእርስዎ መጋበዣ ሊнክ (Your Invite Link):\n${inviteLink}\n\n👥 የተጋበዙ ሰዎች ብዛት: ${totalInvited} ሰው(ዎች)\n🎯 የሽልማት ህግ: በየ 10 ግብዣ 20 ብር የቦነስ ሽልማት ያገኛሉ!\n\n🎁 ለመውሰድ የሚችሉት ሽልማት: ${rewardToClaim} ብር`;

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
    const rewardToClaim = unclaimedBlocks * 20;

    if (rewardToClaim <= 0) {
        return ctx.reply("ለጊዜው የሚወሰድ የግብዣ ሽልማት የለም። 10 ሰው እስኪሞላ ድረስ መጋበዝዎን ይቀጥሉ!");
    }

    user.balance = (user.balance || 0) + rewardToClaim;
    user.rewardsClaimedCount = earnedBlocks;
    await user.save();

    await ctx.reply(`✅ በተሳካ ሁኔታ የ ${rewardToClaim} ብር የግብዣ ሽልማት ተቀብለዋል! አዲሱ ቀሪ ሂሳብዎ: ${user.balance} ብር።`);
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
        await ctx.reply(`✅ ስምዎ በተሳካ ሁኔታ ወደ "${newName}" ተቀይሯል። በቢንጎ ጨዋታ ላይ ይህ ስም ይታያል!`);
    } else {
        await ctx.reply("እባክዎ መጀመሪያ /start ይበሉ።");
    }
});

// How to Play Command
bot.hears(/^\/how_to_play|How to Play 📖/i, async (ctx) => {
    const instructions = `📖 የፊኒክስ ቢንጎ (Phoenix Bingo) አጨዋወትና አጠቃቀም መመሪያ:\n\n` +
        `1️⃣ ገንዘብ ማስገባት (How to Deposit):\n` +
        `   • /deposit የሚለውን ይጫኑና ቴሌብር ይምረጡ።\n` +
        `   • ቴሌብር (Telebirr): 0980126415 (Abel Zeleke)\n` +
        `   • ⚠️ ጥብቅ ማሳሰቢያ: ገንዘቡን ሲልኩ ቦት ላይ በተመዘገቡበት (contact ባጋሩበት) ስልክ ቁጥር ብቻ ይላኩ!\n` +
        `   • ገንዘቡን እንደላኩ ሲስተሙ በራሱ ጊዜ ፈልጎ ወዲያውኑ ገቢ ያደርግልዎታል።\n\n` +
        `2️⃣ መግቢያና ምርጫ:\n` +
        `   • "BINGO 🎰" የሚለውን በመጫን ጨዋታውን ይክፈቱ።\n` +
        `   • መጫወት የሚፈልጉትን የክፍያ ክፍል (ለምሳሌ 10 ብር, 50 ብር ወዘተ) ይምረጡ።\n\n` +
        `3️⃣ ካርድ መግዛት:\n` +
        `   • በ10 ብር ክፍል በአንድ ዙር እስከ 4 ካርድ መግዛትና መጫወት ይችላሉ።\n` +
        `   • በ50፣ 100፣ 200 እና 500 ብር ክፍሎች በአንድ ዙር 1 ካርድ ብቻ ይገዙና ይጫወታሉ።\n\n` +
        `4️⃣ የጨዋታ ሂደት:\n` +
        `   • ጨዋታው ሲጀመር ቁጥሮች በቅደም ተከተል ይወጣሉ።\n` +
        `   • የወጡት ቁጥሮች ካርድዎ ላይ ካሉ በመጫን (Tap) ማርክ ያድርጉባቸው።\n\n` +
        `5️⃣ ማሸነፍ (BINGO!):\n` +
        `   • በካርድዎ ላይ በአግድም፣ ወደላይ/ታች ወይም በዲያጎናል በኩል ሙሉ መስመር (5 ቁጥሮች) ከተሟሉ፣ በፍጥነት "BINGO!" የሚለውን በተን ይጫኑ!\n` +
        `   • አሸናፊ ከሆኑ ወዲያውኑ የዙሩ አጠቃላይ ሽልማት ወደ ሂሳብዎ ገቢ ይሆናል።\n\n` +
        `መልካም እድል! 🍀`;
    await ctx.reply(instructions);
});

// Help Command with Owner Contact Info
bot.hears(/^\/help|Help ❓/i, async (ctx) => {
    const helpText = `❓ የረዳት እና መረጃ ማዕከል (Help & Support):\n\n` +
        `💰 ገንዘብ ለማስገባት (/deposit):\n` +
        `   • ቴሌብር (Telebirr) አማራጭን ይምረጡ።\n` +
        `   • በተሰጠው ስልክ ቁጥር (0980126415) በተመዘገቡበት ስልክዎ ገንዘቡን ይላኩ።\n` +
        `   • ሲስተሙ በራሱ ጊዜ ወዲያውኑ ገቢ ያደርግልዎታል!\n\n` +
        `💸 ገንዘብ ለማውጣት (/withdraw):\n` +
        `   • ያሸነፉትን ገንዘብ ወደ ሂሳብዎ ለማስገባት መጠየቂያ (ቴሌብር፣ CBE አካውንት፣ CBE Wallet)።\n\n` +
        `📖 አጨዋወት (/how_to_play):\n` +
        `   • ጨዋታውንና ማስገቢያውን እንዴት እንደሚጠቀሙ ለማየት።\n\n` +
        `📞 ለተጨማሪ እርዳታ እና ለጥያቄዎች የመረጃ ማዕከላችንን ያግኙ:\n` +
        `👉 ቴሌግራም አድራሻ (Telegram): @PhoenixBingoSupport\n` +
        `👉 ስልክ ቁጥር (Phone Support): 0980126415 (Abel Zeleke Asemaraw)`;
    await ctx.reply(helpText);
});

module.exports = bot;
