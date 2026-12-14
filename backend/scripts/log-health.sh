#!/usr/bin/env bash
# Read-only scan of the backend's pm2 logs for known problems. Changes nothing.
#
# Usage (on the server):
#   bash scripts/log-health.sh                          (last 20000 log lines)
#   bash scripts/log-health.sh 50000                    (more history)
#   bash scripts/log-health.sh 20000 Flash-Bingo-backend  (other pm2 process name)
#
# Groups every warning/error the backend can print by what it means, counts
# them, and shows the newest examples:
#   ❌ problem — money, crashes, database or security: look at it now
#   ⚠️ warning — robots left out, retries, failed messages: worth a look
#   ✅ none found
# Exits with code 1 if any ❌ was found.

LINES="${1:-20000}"
APP="${2:-Flash-Bingo-backend}"
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

if ! command -v pm2 >/dev/null 2>&1; then
    echo "pm2 not found — run this on the server" >&2
    exit 2
fi
# pm2 prints a "<file> last N lines:" header per log file — not a log line
pm2 logs "$APP" --lines "$LINES" --nostream --raw 2>/dev/null | grep -vE '\.pm2/logs/.* last [0-9]+ lines:?$' > "$LOG"
TOTAL=$(wc -l < "$LOG")
if [ "$TOTAL" -eq 0 ]; then
    echo "No log lines for '$APP'. Check the name with: pm2 list" >&2
    exit 2
fi

PROBLEMS=0
WARNINGS=0

section() { printf '\n━━ %s\n' "$1"; }

# check <problem|warning> <label> <extended-regex> [hint]
check() {
    local level="$1" label="$2" pattern="$3" hint="$4"
    local count
    count=$(grep -cE -- "$pattern" "$LOG")
    if [ "$count" -eq 0 ]; then
        printf '  ✅ %s: none\n' "$label"
        return
    fi
    if [ "$level" = "problem" ]; then
        PROBLEMS=$((PROBLEMS + 1)); printf '  ❌ %s: %s\n' "$label" "$count"
    else
        WARNINGS=$((WARNINGS + 1)); printf '  ⚠️  %s: %s\n' "$label" "$count"
    fi
    grep -E -- "$pattern" "$LOG" | tail -n 3 | cut -c1-220 | sed 's/^/       /'
    [ -n "$hint" ] && printf '       → %s\n' "$hint"
}

echo "Flash Bingo log check — $(date) — '$APP', last $TOTAL log line(s)"

# ------------------------------------------------------------------ process
section "Server process"
if command -v node >/dev/null 2>&1; then
    pm2 jlist 2>/dev/null | node -e '
        let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
            let list = []; try { list = JSON.parse(s); } catch (e) {}
            const p = list.find(x => x.name === process.argv[1]);
            if (!p) { console.log("  ⚠️  process not found in pm2 list"); return; }
            const env = p.pm2_env || {};
            const up = env.pm_uptime ? Math.round((Date.now() - env.pm_uptime) / 60000) : 0;
            const mem = p.monit ? Math.round(p.monit.memory / 1048576) : 0;
            const upText = up >= 1440 ? Math.round(up / 1440) + " day(s)" : up >= 60 ? Math.round(up / 60) + " h" : up + " min";
            console.log(`  ${env.status === "online" ? "✅" : "❌"} status ${env.status}, up ${upText}, memory ${mem} MB, CPU ${p.monit ? p.monit.cpu : "?"}%`);
            console.log(`  ${env.restart_time > 0 ? "⚠️ " : "✅"} restarted ${env.restart_time || 0} time(s) since pm2 started it${env.unstable_restarts ? `, ${env.unstable_restarts} crash-loop restart(s)` : ""}`);
            if (mem > 1024) console.log("  ⚠️  memory above 1 GB — watch for a leak");
        });' "$APP"
fi

# -------------------------------------------------------------------- money
section "Money (look at these first)"
check warning "Real player share not paid (robot also won)" '\[CREDIT-GUARD\]' \
      "by design when a robot shares the win — check the Winners tab if players complain"
check problem "Ludo payout or refund failed"              '\[Ludo\] (PAYOUT|REFUND) FAILED' \
      "the player is owed the amount shown — pay it from the dashboard (Adjust Balance)"
check problem "Agent credit or refund failed"             '\[Agent\] (CREDIT FAILED|REFUND FAILED|Refund for withdrawal)' \
      "the agent is owed the amount shown"
check problem "Transfer stuck or not refunded"            '\[Transfer\] (REFUND of|.* moved the money but|credit of .* failed)' \
      "run: node scripts/health-check.js — section 5 lists stuck transfers"
check problem "Balance update failed"                     '\[deductBalance\] atomic update failed|could not afford .* even after top-up'
check problem "Bonus, gift, cashback or streak not paid"  '\[Promotion\] Bonus .*(failed|crediting)|\[GiftBonus\] Could not|\[Cashback\] Could not pay|\[Streak\] (Could not credit|Reward for)'
check problem "Withdrawal record or cancel failed"        '\[Withdrawal\] |\[Cancel WD\]|\[Agent\] Withdrawal record failed'
check problem "Robot refund failed"                       '\[Engine\] Refund to robot'

# --------------------------------------------------------------- server/db
section "Server and database"
check problem "Crash (uncaught error)"                    'Uncaught Exception|Unhandled Rejection|FATAL|heap out of memory' \
      "read the lines after it in the full log: pm2 logs $APP --lines 200 --nostream"
check problem "Database connection trouble"               'MongoDB connection error|MongoNetworkError|MongoServerSelectionError|ECONNREFUSED|not primary|ETIMEDOUT' \
      "check the database server / Atlas status"
check warning "Database write retried"                    'failed \(attempt [0-9]+/[0-9]+\)' \
      "occasional = fine; many in a row = database slow or overloaded"
check problem "Security setting off"                      'SKIP_AUTH=true|DEV MODE: Skipping HMAC|WEBHOOK_SECRET not configured' \
      "turn it off in backend/.env and restart"
check warning "Rejected webhook or sign-in attempts"      'Unauthorized webhook attempt|HMAC verification failed'

# -------------------------------------------------------------------- rooms
section "Bingo rooms"
STARTS_DUP=$(grep -oE 'Starting game [0-9a-f]{24}' "$LOG" | sort | uniq -d | wc -l)
if [ "$STARTS_DUP" -gt 0 ]; then
    PROBLEMS=$((PROBLEMS + 1)); echo "  ❌ Rounds started twice: $STARTS_DUP"
else
    echo "  ✅ Rounds started twice: none"
fi
ROUNDS=$(grep -c '\[SETTLEMENT\]' "$LOG")
RESTARTS=$(grep -c 'Not enough players to start' "$LOG")
echo "  ℹ️  rounds finished: $ROUNDS, countdowns restarted for lack of players: $RESTARTS"
check problem "Round step failed"                         '\[Countdown\] Failed|\[CardLock\] Failed|\[ClosedRooms\] .*NOT refunded|\[RoundRefund\]|\[AbandonedRounds\] .*(FAILED|NOT refunded)|\[active-game\] error|countdownStarted error|claimOpened error'
check warning "Round history trim failed"                 '\[RoundHistory\] .*trim failed'

# ------------------------------------------------------------------- robots
section "Robots"
SHORT=$(grep -E 'birr: robots in round [0-9]+/[0-9]+' "$LOG" \
    | awk -F'round ' '{ split($2, a, "/"); if (a[1] + 0 < a[2] + 0) print }')
FULLCOUNT=$(grep -cE 'birr: robots in round [0-9]+/[0-9]+' "$LOG")
if [ -n "$SHORT" ]; then
    N=$(printf '%s\n' "$SHORT" | wc -l)
    WARNINGS=$((WARNINGS + 1))
    echo "  ⚠️  Rounds with robots left out: $N of $FULLCOUNT"
    printf '%s\n' "$SHORT" | grep -oE '[0-9]+ birr: robots in round [0-9]+/[0-9]+' | awk '{print $1}' | sort -n | uniq -c \
        | awk '{printf "       %s birr room: %s round(s)\n", $2, $1}'
    printf '%s\n' "$SHORT" | tail -n 3 | cut -c1-200 | sed 's/^/       /'
else
    echo "  ✅ Rounds with robots left out: none (of $FULLCOUNT)"
fi
check warning "Robot deleted before it could buy"         'skipped — account no longer exists' \
      "robot settings were saved during a countdown — fixed in the latest code"
check warning "Robot too late (countdown over)"           'skipped — countdown already over' \
      "database slow near the end of the countdown"
check warning "Robot lost its card 3 times"               'lost the race for its cards'
check warning "Room out of free cards"                    'room is full \('
check problem "Robot top-up failed"                       'top-up failed for bot'
check warning "Robot purchase error"                      'buy-in error|force-fill (buy failed|error)|cooldown card .* (buy failed|buy error)'
check warning "Robot claim error (robot win may be lost)" 'claim error for|claim for bot_.* refused' \
      "run: node scripts/missed-robot-wins.js 300"
check warning "Robot marks failed (caught up later)"      'robot marks failed|fallback marks failed|robot cards unavailable|catching up on missed marks'
check warning "Robot pool sync failed"                    'startup pool sync error|pool trim after round failed|round history unavailable'

# --------------------------------------------------------------------- ludo
section "Ludo"
check problem "Ludo table error"                          '\[Ludo\] (Timer on|Saving table|Action failed|Refunding unfinished)'

# ------------------------------------------------------------ other services
section "Other services"
check warning "Reward, promotion or agent job failed"     '\[Rewards\] .*failed|\[Promotion\] recordBonusPlay|\[Agent\] (payRoundCommissions|Earnings insert)|\[Wheel\] (Spin|Save) failed|\[Cashback\] (Check|Messages) failed|\[GiftBonus\] (error|Expiry)'
check warning "Deposit link lookup failed"                '\[DepositLink\]'
check warning "Deposit not credited automatically"       'Auto-claim failed for|not auto-credited' \
      "0 or 2+ players share the sender's last 4 digits — the money waits as unclaimed. Run: npm run health (section 5 lists deposits still unclaimed), then claim each one in the dashboard's deposit log"
check warning "Telegram bot error"                        'Bot Error for|\[AgentBot\] Error|bot launch failed|Failed to set (bot )?commands'
check warning "Telegram message not delivered"            'Could not send Telegram|Failed notifying|Could not notify|Message to .* failed|\[Broadcast\]' \
      "usually players who blocked the bot — fine in small numbers"
check warning "Chat assistant error"                      '\[Chat\] Assistant error'

# ---------------------------------------------------------- anything else
section "Other errors not listed above"
OTHER=$(grep -iE 'error|failed|exception' "$LOG" \
    | grep -vE 'RoundRefund|AbandonedRounds|Broadcast complete|Auto-claim failed|not auto-credited|CREDIT-GUARD|\[Ludo\]|\[Agent\]|\[Transfer\]|deductBalance|could not afford|\[Promotion\]|\[GiftBonus\]|\[Cashback\]|\[Streak\]|\[Withdrawal\]|\[Cancel WD\]|\[Engine\] Refund|Uncaught|Unhandled|FATAL|Mongo|ECONNREFUSED|ETIMEDOUT|attempt [0-9]+/|SKIP_AUTH|HMAC|webhook|\[Countdown\]|\[CardLock\]|\[ClosedRooms\]|\[active-game\]|\[RoundHistory\]|\[BotManager\]|\[Rewards\]|\[Wheel\]|\[DepositLink\]|Bot Error|\[AgentBot\]|launch failed|set (bot )?commands|Could not send|Failed notifying|Could not notify|Message to|\[Broadcast\]|\[Chat\]')
if [ -n "$OTHER" ]; then
    N=$(printf '%s\n' "$OTHER" | wc -l)
    WARNINGS=$((WARNINGS + 1))
    echo "  ⚠️  $N line(s) — most common:"
    printf '%s\n' "$OTHER" | sed -E 's/[0-9a-f]{24}/<id>/g; s/[0-9]+/N/g' | cut -c1-160 | sort | uniq -c | sort -rn | head -n 8 \
        | sed 's/^/       /'
else
    echo "  ✅ none"
fi

printf '\n━━ Summary\n'
if [ "$PROBLEMS" -eq 0 ] && [ "$WARNINGS" -eq 0 ]; then
    echo "  ✅ No problems found in the last $TOTAL log line(s)"
else
    echo "  $PROBLEMS problem type(s) ❌, $WARNINGS warning type(s) ⚠️"
    echo "  Also run the database check: cd /var/www/Flash-Bingo/backend && node scripts/health-check.js"
fi
[ "$PROBLEMS" -gt 0 ] && exit 1
exit 0
