import React, { useState, useEffect, useRef } from 'react';
import { io } from 'socket.io-client';
import './App.css';

// An empty input box (robot range Min/Max)
const blank = (v) => v === '' || v === null || v === undefined;
// The mini app's banner, so the Promotions tab previews exactly what players
// see (vite.config.js lets the dev server read from ../frontend)
import PromoBanner, { PROMO_STYLES } from '../../frontend/src/components/PromoBanner.jsx';

const API_BASE = import.meta.env.VITE_API_URL || '/api/admin';

// A stored date as the "YYYY-MM-DDTHH:mm" a datetime-local input wants, in
// the admin's own time zone ('' when there's no date)
function toLocalInput(value) {
  if (!value) return '';
  const d = new Date(value);
  if (isNaN(d)) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// The dashboard is deployed separately from the game backend (admin.lightb.tech
// vs lightb.tech), so the socket has to follow the admin API's origin rather
// than this page's own. A relative VITE_API_URL keeps it same-origin.
const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || (() => {
  try {
    return new URL(API_BASE, window.location.origin).origin;
  } catch {
    return window.location.origin;
  }
})();

export default function App() {
  const [adminKey, setAdminKey] = useState(localStorage.getItem('light_admin_key') || '');
  const [isAuth, setIsAuth] = useState(false);
  const [loginInput, setLoginInput] = useState('');
  const [activeTab, setActiveTab] = useState('overview');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [loading, setLoading] = useState(false);

  // Data states
  const [stats, setStats] = useState(null);
  const [users, setUsers] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [depositFilter, setDepositFilter] = useState('all');
  const [usersTotal, setUsersTotal] = useState(null);
  const [withdrawals, setWithdrawals] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [gamesData, setGamesData] = useState({ activeRooms: [], recentFinished: [] });
  const [profitData, setProfitData] = useState(null);
  const [newPlayersData, setNewPlayersData] = useState(null);  const [botConfigs, setBotConfigs] = useState([]);
  const [botConfigDrafts, setBotConfigDrafts] = useState({});
  const [botNames, setBotNames] = useState([]);
  const [newBotName, setNewBotName] = useState('');
  const [botProfitData, setBotProfitData] = useState(null);
  const [botPlayers, setBotPlayers] = useState([]);
  const [botRoomFilter, setBotRoomFilter] = useState('all');
  const [agents, setAgents] = useState([]);
  // Left the Bot tab: the current page of players, its filters, ticked players
  const [leftData, setLeftData] = useState(null);
  const [leftFilter, setLeftFilter] = useState('all');
  const [leftSearch, setLeftSearch] = useState('');
  const [leftPage, setLeftPage] = useState(1);
  const [leftSelected, setLeftSelected] = useState([]);
  const [leftDeleting, setLeftDeleting] = useState(false);
  // Deposit-bonus promotion: the form's values and whether it's running now
  const [promoDraft, setPromoDraft] = useState(null);
  const [promoActive, setPromoActive] = useState(false);

  // Balance modal state
  const [selectedUser, setSelectedUser] = useState(null);
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [modalOpen, setModalOpen] = useState(false);

  // Gift bonus (Players & Wallets): one click gives every real depositor a
  // bonus that's taken back after an hour unless they play a round
  const [giftInfo, setGiftInfo] = useState(null);
  const [giftAmount, setGiftAmount] = useState('10');
  const [giftMsg, setGiftMsg] = useState('');
  const [giftStatus, setGiftStatus] = useState('');
  const [giftSending, setGiftSending] = useState(false);

  // Deposits tab: senders remembered by a manual claim (auto-credited from then on)
  const [depositLinks, setDepositLinks] = useState([]);

  // Rewards tab: daily streak + weekly cashback (settings, drafts, status)
  const [rewardsData, setRewardsData] = useState(null);
  const [streakDraft, setStreakDraft] = useState(null);
  const [cashbackDraft, setCashbackDraft] = useState(null);
  const [rewardsStatus, setRewardsStatus] = useState('');
  // Ludo tab: settings form, live tables, earnings
  const [ludoData, setLudoData] = useState(null);
  const [ludoDraft, setLudoDraft] = useState(null);
  const [ludoStatus, setLudoStatus] = useState('');

  // Rig Settings tab: call-count ranges per room
  const [rigSettings, setRigSettings] = useState(null);
  const [rigDrafts, setRigDrafts] = useState({});
  const [rigStatus, setRigStatus] = useState('');

  // Spin the wheel (also on the Rewards tab)
  const [wheelData, setWheelData] = useState(null);
  const [wheelDraft, setWheelDraft] = useState(null);

  // Broadcast state
  const [broadcastMsg, setBroadcastMsg] = useState('');
  const [broadcastStatus, setBroadcastStatus] = useState('');
  // Optional broadcast image as a data URL (sent as a Telegram photo)
  const [broadcastImage, setBroadcastImage] = useState(null);
  const broadcastImageInput = useRef(null);

  // Socket.IO reference and connection status
  const socketRef = useRef(null);
  const [socketConnected, setSocketConnected] = useState(false);

  // The socket handlers must see the current tab and the current loader without
  // tearing the connection down on every tab switch, so they read these refs
  // instead of closing over the values.
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const loadTabDataRef = useRef(null);
  // Socket events arrive several times a second across the watched rooms, so
  // reloads they trigger are coalesced per tab (see the socket effect).
  const reloadTimersRef = useRef({});
  // Live state of each room straight from the socket's 'gameState' pushes,
  // keyed by stake — the rooms tab renders this without re-fetching /games
  const [liveRooms, setLiveRooms] = useState({});
  // Real players vs robots in each room's current round, keyed by stake.
  // Admin-only data (the socket push goes to players too), so it's polled.
  const [roomPlayers, setRoomPlayers] = useState({});
  // Winners table filter: 'all' | 'real' | 'robot'
  const [winnerFilter, setWinnerFilter] = useState('all');
  // Winners history pagination
  const [histPage, setHistPage] = useState(1);

  // Helper for API calls
  const apiFetch = async (endpoint, options = {}) => {
    try {
      const res = await fetch(`${API_BASE}${endpoint}`, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          'x-admin-key': adminKey,
          ...options.headers
        }
      });
      if (res.status === 401) {
        setIsAuth(false);
        localStorage.removeItem('light_admin_key');
        throw new Error('Invalid Admin PIN / Unauthorized');
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Server error');
      return data;
    } catch (err) {
      if (err.message.includes('Failed to fetch') || err.name === 'TypeError') {
        throw new Error('Failed to connect to backend server. Please make sure your Node backend server is running on port 3000.');
      }
      throw err;
    }
  };

  // Socket.IO real-time connection for live updates
  useEffect(() => {
    if (!isAuth || !adminKey) return;

    const reload = (tab) => loadTabDataRef.current?.(tab);
    // Coalesce reloads of a tab: the first event schedules one reload after
    // `waitMs`, later events in that window ride along with it. Unlike a
    // "skip if we just reloaded" check, the last change before things go
    // quiet is never dropped — that's what left the rooms tab frozen.
    const scheduleReload = (tab, waitMs) => {
      const timers = reloadTimersRef.current;
      if (timers[tab]) return;
      timers[tab] = setTimeout(() => {
        timers[tab] = null;
        if (activeTabRef.current === tab) reload(tab);
      }, waitMs);
    };

    // Initialize Socket.IO connection. The dashboard isn't a Telegram WebApp,
    // so it authenticates with the admin key instead of Telegram initData.
    // Keeps retrying forever (backing off to 10s) — it used to give up for
    // good after 5 failed attempts, leaving the dashboard silently stale.
    const socket = io(SOCKET_URL, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
      reconnectionAttempts: Infinity,
      timeout: 10000,
      auth: { adminKey }
    });

    socketRef.current = socket;

    socket.on('connect', () => {
      console.log('✅ Admin Dashboard connected to Socket.IO');
      setSocketConnected(true);
      // A player socket can only sit in one room, so ask for the admin-only
      // watch that subscribes to every room at once (it also sends every
      // room's current state, so the rooms tab is fresh again).
      socket.emit('adminWatch');
      // Catch up on whatever changed while we were disconnected
      reload(activeTabRef.current);
    });

    socket.on('connect_error', (err) => {
      console.error('❌ Admin Dashboard socket auth/connection failed:', err.message);
      setSocketConnected(false);
    });

    socket.on('disconnect', () => {
      console.log('❌ Admin Dashboard disconnected from Socket.IO');
      setSocketConnected(false);
    });

    // Every room pushes its full state (countdown, cards, pot, players) here.
    // The rooms tab renders it directly, so no API call is needed for it.
    socket.on('gameState', (state) => {
      if (!state || !state.stakePerCard) return;
      setLiveRooms(prev => ({ ...prev, [state.stakePerCard]: state }));
    });

    // The rooms the server runs (sent on every (re)connect). A dashboard left
    // open across a restart drops rooms that were closed (e.g. 50/100 birr).
    socket.on('adminWatching', (stakes) => {
      if (!Array.isArray(stakes)) return;
      const open = new Set(stakes.map(Number));
      setLiveRooms(prev => Object.fromEntries(Object.entries(prev).filter(([stake]) => open.has(Number(stake)))));
      setRoomPlayers(prev => Object.fromEntries(Object.entries(prev).filter(([stake]) => open.has(Number(stake)))));
    });

    // A round ended: refresh the winners list (and totals) once things settle
    socket.on('gameEnded', () => {
      scheduleReload('rooms', 1500);
      scheduleReload('profit', 1500);
      scheduleReload('overview', 1500);
    });

    // Listen for balance updates
    socket.on('balanceUpdate', ({ userId, balance }) => {
      const tab = activeTabRef.current;
      if (tab === 'players') {
        // Update the specific user's balance without full reload
        setUsers(prevUsers =>
          prevUsers.map(u =>
            u.telegramId === userId ? { ...u, balance } : u
          )
        );
      }
      if (tab === 'overview') {
        scheduleReload('overview', 3000);
      }
    });

    return () => {
      // Cleanup: disconnect when component unmounts or auth changes
      Object.values(reloadTimersRef.current).forEach(t => t && clearTimeout(t));
      reloadTimersRef.current = {};
      socket.disconnect();
      socketRef.current = null;
      setSocketConnected(false);
    };
  }, [isAuth, adminKey]);

  useEffect(() => {
    if (adminKey) {
      verifyAuth();
    }
  }, [adminKey]);

  const verifyAuth = async () => {
    try {
      setLoading(true);
      await apiFetch('/stats');
      setIsAuth(true);
      setErrorMsg('');
      loadTabData(activeTab);
    } catch (err) {
      setErrorMsg(err.message);
      setIsAuth(false);
    } finally {
      setLoading(false);
    }
  };

  const handleLogin = (e) => {
    e.preventDefault();
    setAdminKey(loginInput.trim());
    localStorage.setItem('light_admin_key', loginInput.trim());
  };

  const handleLogout = () => {
    setAdminKey('');
    setIsAuth(false);
    localStorage.removeItem('light_admin_key');
  };

  useEffect(() => {
    if (isAuth) {
      loadTabData(activeTab);
    }
  }, [activeTab, isAuth]);

  // While the live socket is down, refresh the rooms tab every 5s so it
  // never sits frozen; live pushes take over again once it reconnects
  useEffect(() => {
    if (!isAuth || socketConnected || activeTab !== 'rooms') return;
    const t = setInterval(() => loadTabDataRef.current?.('rooms'), 5000);
    return () => clearInterval(t);
  }, [isAuth, socketConnected, activeTab]);

  // Who's in each room changes with every card bought, but that list isn't in
  // the live socket push (players get that push too), so poll it every 4s
  useEffect(() => {
    if (!isAuth || activeTab !== 'rooms') return;
    const t = setInterval(async () => {
      try {
        const players = await apiFetch('/room-players');
        setRoomPlayers(Object.fromEntries((players.rooms || []).map(r => [r.stake, r])));
      } catch (err) {
        // Next tick tries again
      }
    }, 4000);
    return () => clearInterval(t);
  }, [isAuth, activeTab]);

  // Reload the winners list as soon as its real/robot filter changes (and reset to page 1)
  useEffect(() => {
    if (isAuth && activeTab === 'rooms') {
      setHistPage(1);
      loadTabData('rooms');
    }
  }, [winnerFilter]);

  // Reload when page changes
  useEffect(() => {
    if (isAuth && activeTab === 'rooms') {
      loadTabData('rooms');
    }
  }, [histPage]);

  // New players today: refresh every minute while the tab is open, so new
  // sign-ups appear and the list empties itself after midnight
  useEffect(() => {
    if (!isAuth || activeTab !== 'newPlayers') return;
    const timer = setInterval(() => loadTabData('newPlayers'), 60000);
    return () => clearInterval(timer);
  }, [activeTab, isAuth]);

  // Left the Bot: keep the list current while it's open, and reload it as soon
  // as the filter or page changes
  useEffect(() => {
    if (!isAuth || activeTab !== 'leftPlayers') return;
    const timer = setInterval(() => loadTabDataRef.current('leftPlayers'), 30000);
    return () => clearInterval(timer);
  }, [activeTab, isAuth]);
  useEffect(() => {
    if (isAuth && activeTab === 'leftPlayers') loadTabData('leftPlayers');
  }, [leftFilter, leftPage]);

  // Reload the player list as soon as the deposit filter changes
  useEffect(() => {
    if (isAuth && activeTab === 'players') loadTabData('players');
  }, [depositFilter]);

  // On phones the tables turn into stacked cards (see App.css). Each cell needs
  // its column's header text as a label, so copy it over after every render.
  useEffect(() => {
    document.querySelectorAll('.data-table').forEach((table) => {
      const labels = Array.from(table.querySelectorAll('thead th')).map((th) => th.textContent.trim());
      table.querySelectorAll('tbody tr').forEach((row) => {
        Array.from(row.children).forEach((cell, i) => {
          if (cell.colSpan > 1) return;
          if (labels[i] && cell.getAttribute('data-label') !== labels[i]) {
            cell.setAttribute('data-label', labels[i]);
          }
        });
      });
    });
  });

  const loadTabData = async (tab) => {
    try {
      setLoading(true);
      setErrorMsg('');
      if (tab === 'overview') {
        const data = await apiFetch('/stats');
        setStats(data);
      } else if (tab === 'players') {
        const params = new URLSearchParams();
        if (searchQuery) params.set('search', searchQuery);
        if (depositFilter !== 'all') params.set('deposit', depositFilter);
        const qs = params.toString();
        const [data, gift] = await Promise.all([
          apiFetch(`/users${qs ? `?${qs}` : ''}`),
          apiFetch('/gift-bonus').catch(() => null)
        ]);
        setUsersTotal(typeof data.total === 'number' ? data.total : null);
        setUsers(data.users || (Array.isArray(data) ? data : []));
        if (gift) setGiftInfo(gift);
      } else if (tab === 'withdrawals') {
        const data = await apiFetch('/withdrawals');
        setWithdrawals(data.withdrawals || (Array.isArray(data) ? data : []));
      } else if (tab === 'deposits') {
        const [data, links] = await Promise.all([
          apiFetch('/transactions'),
          apiFetch('/deposit-links').catch(() => null)
        ]);
        setTransactions(data.txns || data.transactions || (Array.isArray(data) ? data : []));
        if (links) setDepositLinks(links.links || []);
      } else if (tab === 'rooms') {
        const [data, players] = await Promise.all([
          apiFetch(`/games?winners=${winnerFilter}&page=${histPage}`),
          apiFetch('/room-players')
        ]);
        setGamesData(data);
        // Seed the live room cards; socket 'gameState' pushes keep them current
        setLiveRooms(Object.fromEntries((data.activeRooms || []).map(r => [r.stakePerCard, r])));
        setRoomPlayers(Object.fromEntries((players.rooms || []).map(r => [r.stake, r])));
      } else if (tab === 'profit') {
        const data = await apiFetch('/profit-report');
        setProfitData(data);
      } else if (tab === 'newPlayers') {
        const data = await apiFetch('/new-players-today');
        setNewPlayersData(data);
      } else if (tab === 'bots') {
        const [configData, namesData, playersData] = await Promise.all([
          apiFetch('/bot-config'),
          apiFetch('/bot-names'),
          apiFetch('/bot-players')
        ]);
        setBotConfigs(configData.configs || []);
        const drafts = {};
        (configData.configs || []).forEach(c => {
        drafts[c.stake] = { enabled: c.enabled, botCount: c.botCount, botCountMin: c.botCountMin ?? '', botCountMax: c.botCountMax ?? '', topUpAmount: c.topUpAmount, markDelayMin: c.markDelayMin, markDelayMax: c.markDelayMax, claimDelayMin: c.claimDelayMin, claimDelayMax: c.claimDelayMax };
        });
        setBotConfigDrafts(drafts);
        setBotNames(namesData.names || []);
        setBotPlayers(playersData.bots || []);
      } else if (tab === 'botProfit') {
        const data = await apiFetch('/bot-profit-report');
        setBotProfitData(data);
      } else if (tab === 'agents') {
        const data = await apiFetch('/agents');
        setAgents(data.agents || []);
      } else if (tab === 'leftPlayers') {
        // The filter is kept with the list it produced: "Delete all" must act on
        // the list on screen, not on text typed since
        const filter = { deposit: leftFilter, search: leftSearch.trim() };
        const data = await apiFetch(`/left-players?${new URLSearchParams({ ...filter, page: leftPage })}`);
        setLeftData({ ...data, filter });
        // Untick anyone no longer on the page (deleted, or came back)
        const shown = new Set(data.players.map(p => p.telegramId));
        setLeftSelected(prev => prev.filter(id => shown.has(id)));
      } else if (tab === 'ludo') {
        applyLudoData(await apiFetch('/ludo'));
      } else if (tab === 'rigSettings') {
        const data = await apiFetch('/rig-settings');
        setRigSettings(data.settings);
        const drafts = {};
        for (const s of data.settings) {
          drafts[s.stake] = {
            commonMin: String(s.commonMin),
            commonMax: String(s.commonMax),
            rareValues: s.rareValues.map(rv => ({ calls: String(rv.calls), weight: String(rv.weight) })),
          };
        }
        setRigDrafts(drafts);
      } else if (tab === 'rewards') {
        const [rewards, wheel] = await Promise.all([apiFetch('/rewards'), apiFetch('/wheel')]);
        applyRewardsData(rewards);
        applyWheelData(wheel);
      } else if (tab === 'promotion') {
        const data = await apiFetch('/promotion');
        const p = data.promotion || {};
        setPromoDraft({
          enabled: !!p.enabled,
          bannerText: p.bannerText || '',
          bannerStyle: p.bannerStyle || 'gold',
          depositBonusPercent: p.depositBonusPercent ?? 0,
          maxBonusPerDeposit: p.maxBonusPerDeposit ?? 0,
          startsAt: toLocalInput(p.startsAt),
          endsAt: toLocalInput(p.endsAt)
        });
        setPromoActive(!!data.active);
      }
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setLoading(false);
    }
  };

  // Socket handlers above reload through this ref so they always call the
  // current closure (fresh filters, fresh admin key) without re-subscribing.
  loadTabDataRef.current = loadTabData;

  const handleAdjustBalance = async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/user/balance', {
        method: 'POST',
        body: JSON.stringify({
          telegramId: selectedUser.telegramId,
          adjustmentAmount: Number(adjustAmount),
          reason: adjustReason
        })
      });
      setModalOpen(false);
      setAdjustAmount('');
      setAdjustReason('');
      loadTabData('players');
      alert(`✅ Successfully modified balance for user ${selectedUser.username} and alerted them on Telegram!`);
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  // Permanently deletes the player's account. Server-side blocks this if
  // they have a pending withdrawal request.
  const handleDeletePlayer = async (user) => {
    if (!window.confirm(
      `Delete player ${user.username || user.telegramId}?\n\n` +
      `Telegram ID: ${user.telegramId}\n` +
      `Current balance: ${user.balance} ETB\n\n` +
      `This permanently deletes their account. This cannot be undone.`
    )) return;

    try {
      await apiFetch(`/user/${user.telegramId}`, { method: 'DELETE' });
      loadTabData('players');
      alert(`✅ Deleted ${user.username || user.telegramId}.`);
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const deleteLeftPlayers = async (body) => {
    setLeftDeleting(true);
    try {
      const { deleted, skipped } = await apiFetch('/left-players/delete', { method: 'POST', body: JSON.stringify(body) });
      const kept = [
        skipped.money && `${skipped.money} still have money in their account`,
        skipped.withdrawal && `${skipped.withdrawal} have a pending withdrawal`,
        skipped.playing && `${skipped.playing} are in a round right now`,
        skipped.returned && `${skipped.returned} came back or were already deleted`
      ].filter(Boolean);
      setLeftSelected([]);
      if (leftPage === 1) await loadTabData('leftPlayers');
      else setLeftPage(1);
      alert(`✅ Deleted ${deleted} player(s).${kept.length ? `\n\nNot deleted:\n• ${kept.join('\n• ')}` : ''}`);
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    } finally {
      setLeftDeleting(false);
    }
  };

  const handleDeleteLeftSelected = (players) => {
    const money = players.reduce((sum, p) => sum + (p.balance || 0) + (p.agentBalance || 0), 0);
    const who = players.length === 1 ? (players[0].username || players[0].telegramId) : `${players.length} players`;
    if (!window.confirm(
      `Delete ${who}?\n\n` +
      `Money in ${players.length === 1 ? 'this account' : 'these accounts'}: ${Math.round(money * 100) / 100} ETB (it is deleted too)\n\n` +
      `This cannot be undone.`
    )) return;
    deleteLeftPlayers({ telegramIds: players.map(p => p.telegramId) });
  };

  const handleDeleteLeftAll = () => {
    const typed = window.prompt(
      `Delete ALL ${leftData.total} players in this list${leftData.filter.search ? ` (search: "${leftData.filter.search}")` : ''}?\n\n` +
      `Accounts holding more than 5 ETB, or any agent balance, are kept. This cannot be undone.\n\n` +
      `Type DELETE to confirm:`
    );
    if (typed === null) return;
    if (typed.trim() !== 'DELETE') { alert('Nothing was deleted: you did not type DELETE.'); return; }
    deleteLeftPlayers({ all: true, ...leftData.filter });
  };

  const handleWithdrawalAction = async (id, action) => {
    const reason = action === 'reject' ? prompt('Enter rejection reason for user:') : null;
    if (action === 'reject' && reason === null) return; // cancelled

    try {
      await apiFetch(`/withdrawals/${id}/${action}`, {
        method: 'POST',
        body: JSON.stringify({ reason })
      });
      loadTabData('withdrawals');
      alert(`✅ Withdrawal request ${action}ed! Telegram notification sent to player.`);
    } catch (err) {
      alert(`❌ Error processing withdrawal: ${err.message}`);
    }
  };

  const handleAgentAdjust = async (agent) => {
    const raw = prompt(`Adjust agent wallet for ${agent.username || agent.telegramId} (current ${agent.agentBalance} ETB).\nEnter a positive amount to add or a negative amount to deduct:`);
    if (raw === null) return;
    const delta = Number(raw);
    if (!Number.isFinite(delta) || delta === 0) {
      alert('❌ Enter a non-zero number, e.g. 25 or -10');
      return;
    }
    const reason = prompt('Reason (sent to the agent):');
    if (reason === null) return;
    if (!reason.trim()) {
      alert('❌ A reason is required');
      return;
    }
    try {
      const data = await apiFetch(`/agents/${agent.telegramId}/adjust`, {
        method: 'POST',
        body: JSON.stringify({ delta, reason })
      });
      loadTabData('agents');
      alert(`✅ Agent balance is now ${data.agentBalance} ETB. The agent was notified.`);
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleShuffleCards = async () => {
    if (!window.confirm('Shuffle all card numbers? Every card gets a new set of numbers in every room, starting from each room\'s next round. Cards in the round counting down now keep their numbers.')) return;
    try {
      const data = await apiFetch('/cards/shuffle', { method: 'POST' });
      setGamesData(prev => ({ ...prev, cardsShuffledAt: data.cardsShuffledAt }));
      alert('✅ Cards shuffled. New numbers apply from each room\'s next round.');
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleReshuffleNumbers = async () => {
    if (!window.confirm('Reshuffle the numbers not yet called in every room playing now? The new order applies from the next call.')) return;
    try {
      const data = await apiFetch('/numbers/reshuffle', { method: 'POST' });
      const lines = (data.rooms || []).map(r => r.reshuffled
        ? `${r.stake} birr: ${r.remaining} numbers reshuffled`
        : `${r.stake} birr: not playing`);
      alert(`✅ Call order reshuffled.\n\n${lines.join('\n')}`);
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleAgentRevoke = async (agent) => {
    if (!window.confirm(`Revoke agent status for ${agent.username || agent.telegramId}? They stop earning new commission. Their ${agent.agentBalance} ETB agent balance is kept.`)) return;
    try {
      await apiFetch(`/agents/${agent.telegramId}/revoke`, { method: 'POST' });
      loadTabData('agents');
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleDeleteTransaction = async (id) => {
    if (!window.confirm('Delete this deposit record permanently? This cannot be undone.')) return;
    try {
      await apiFetch(`/transactions/${id}`, { method: 'DELETE' });
      loadTabData('deposits');
    } catch (err) {
      alert(`❌ Error deleting transaction: ${err.message}`);
    }
  };

  // Manually assigns an unclaimed deposit (e.g. a CBE deposit that had no
  // linked account, or a Telebirr one that failed to auto-match) to a
  // specific player, by their Telegram ID or phone number.
  const handleClaimTransaction = async (txn) => {
    const identifier = prompt(
      `Claim this ${txn.amount} ETB deposit (${txn.senderInfo || txn.txnId}) for which player?\n\nEnter their Telegram ID or phone number:`
    );
    if (identifier === null) return; // cancelled
    if (!identifier.trim()) {
      alert('❌ Enter a Telegram ID or phone number.');
      return;
    }
    try {
      const res = await apiFetch(`/transactions/${txn._id}/claim`, {
        method: 'POST',
        body: JSON.stringify({ identifier: identifier.trim() })
      });
      loadTabData('deposits');
      const linkNote = res.linked
        ? `\n\n🔗 Remembered: future ${res.linked.provider === 'cbe' ? 'CBE' : 'Telebirr'} deposits from "${res.linked.senderName}" (…${res.linked.last4}) will be credited to this player automatically.`
        : '\n\n(The SMS has no sender name and digits, so this sender could not be remembered.)';
      alert(`✅ Claimed ${txn.amount} ETB for ${res.user.username || res.user.telegramId}. New balance: ${res.user.balance} ETB. Player notified on Telegram.${linkNote}`);
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleRemoveDepositLink = async (link) => {
    if (!window.confirm(`Stop auto-crediting deposits from "${link.senderName}" (…${link.last4}) to ${link.player || link.telegramId}?\n\nTheir next deposit will need a manual claim again.`)) return;
    try {
      await apiFetch(`/deposit-links/${link.id}`, { method: 'DELETE' });
      setDepositLinks(prev => prev.filter(l => l.id !== link.id));
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  // Telegram photo limits (kept in step with backend/services/broadcastService.js)
  const BROADCAST_IMAGE_MAX_MB = 10;
  const BROADCAST_CAPTION_MAX = 900;

  const clearBroadcastImage = () => {
    setBroadcastImage(null);
    if (broadcastImageInput.current) broadcastImageInput.current.value = '';
  };

  const handleBroadcastImage = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      setBroadcastStatus('❌ Image must be a JPG, PNG or WebP file.');
      clearBroadcastImage();
      return;
    }
    if (file.size > BROADCAST_IMAGE_MAX_MB * 1024 * 1024) {
      setBroadcastStatus(`❌ Image is larger than ${BROADCAST_IMAGE_MAX_MB} MB.`);
      clearBroadcastImage();
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setBroadcastImage({ dataUrl: reader.result, name: file.name });
      setBroadcastStatus('');
    };
    reader.onerror = () => setBroadcastStatus('❌ Could not read the image.');
    reader.readAsDataURL(file);
  };

  const handleGiftBonus = async (e) => {
    e.preventDefault();
    if (giftSending) return;
    const amount = Number(giftAmount);
    const min = giftInfo?.minAmount ?? 1;
    const max = giftInfo?.maxAmount ?? 100;
    if (!Number.isFinite(amount) || amount < min || amount > max) {
      setGiftStatus(`❌ Amount must be between ${min} and ${max} birr.`);
      return;
    }
    const who = giftInfo ? `${giftInfo.depositors} real depositors` : 'every real depositor';
    if (!window.confirm(`Give ${amount} birr bonus to ${who}?\n\nPlayers who don't play a round within 1 hour lose it.`)) return;
    try {
      setGiftSending(true);
      setGiftStatus('⏳ Giving the bonus...');
      const res = await apiFetch('/gift-bonus', {
        method: 'POST',
        body: JSON.stringify({ amount, message: giftMsg })
      });
      setGiftStatus(`✅ ${res.message}`);
      setGiftMsg('');
      const gift = await apiFetch('/gift-bonus').catch(() => null);
      if (gift) setGiftInfo(gift);
    } catch (err) {
      setGiftStatus(`❌ ${err.message}`);
    } finally {
      setGiftSending(false);
    }
  };

  const handleBroadcast = async (e) => {
    e.preventDefault();
    if (!broadcastMsg.trim() && !broadcastImage) return;
    if (broadcastImage && broadcastMsg.trim().length > BROADCAST_CAPTION_MAX) {
      setBroadcastStatus(`❌ With an image the text can be at most ${BROADCAST_CAPTION_MAX} characters.`);
      return;
    }
    try {
      setBroadcastStatus('⏳ Broadcasting to players...');
      const res = await apiFetch('/broadcast', {
        method: 'POST',
        body: JSON.stringify({ message: broadcastMsg, image: broadcastImage ? broadcastImage.dataUrl : undefined })
      });
      setBroadcastStatus(`✅ Broadcast started successfully! Targeting ${res.totalTargeted || 'all'} Telegram active users.`);
      setBroadcastMsg('');
      clearBroadcastImage();
    } catch (err) {
      setBroadcastStatus(`❌ Broadcast failed: ${err.message}`);
    }
  };

  const handleBotDraftChange = (stake, field, value) => {
    setBotConfigDrafts(prev => {
      // Seed from the loaded row, not from {}. Spreading an absent draft used
      // to yield a draft holding only the field just touched, so saving after
      // editing one box sent the other two as undefined.
      const base = prev[stake] || botConfigs.find(c => c.stake === stake) || {};
      return { ...prev, [stake]: { ...base, [field]: value } };
    });
  };

  const handlePromoChange = (field, value) => {
    setPromoDraft(prev => ({ ...prev, [field]: value }));
  };

  // Rewards tab: the server's settings become the form drafts
  const applyRewardsData = (data) => {
    setRewardsData(data);
    const s = data.settings;
    setStreakDraft({ enabled: s.streak.enabled, amounts: s.streak.amounts.map(String) });
    setCashbackDraft({
      enabled: s.cashback.enabled,
      percent: String(s.cashback.percent),
      weekday: String(s.cashback.weekday),
      hour: String(s.cashback.hour),
      minLoss: String(s.cashback.minLoss),
      maxCashback: String(s.cashback.maxCashback),
      message: s.cashback.message || ''
    });
  };

  const handleSaveStreak = async (e) => {
    e.preventDefault();
    try {
      setRewardsStatus('⏳ Saving daily streak...');
      const data = await apiFetch('/rewards/streak', {
        method: 'PUT',
        body: JSON.stringify({ enabled: streakDraft.enabled, amounts: streakDraft.amounts.map(Number) })
      });
      applyRewardsData(data);
      setRewardsStatus('✅ Daily streak saved.');
    } catch (err) {
      setRewardsStatus(`❌ ${err.message}`);
    }
  };

  const handleSaveCashback = async (e) => {
    e.preventDefault();
    try {
      setRewardsStatus('⏳ Saving weekly cashback...');
      const data = await apiFetch('/rewards/cashback', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: cashbackDraft.enabled,
          percent: Number(cashbackDraft.percent),
          weekday: Number(cashbackDraft.weekday),
          hour: Number(cashbackDraft.hour),
          minLoss: Number(cashbackDraft.minLoss),
          maxCashback: Number(cashbackDraft.maxCashback),
          message: cashbackDraft.message
        })
      });
      applyRewardsData(data);
      setRewardsStatus('✅ Weekly cashback saved.');
    } catch (err) {
      setRewardsStatus(`❌ ${err.message}`);
    }
  };

  const applyLudoData = (data) => {
    setLudoData(data);
    setLudoDraft({
      enabled: data.settings.enabled,
      stakes: data.settings.stakes.join(', '),
      commissionPercent: String(data.settings.commissionPercent)
    });
  };

  const handleSaveLudo = async (e) => {
    e.preventDefault();
    const stakes = ludoDraft.stakes.split(/[,\s]+/).filter(Boolean).map(Number);
    if (ludoDraft.enabled && !ludoData.settings.enabled &&
      !window.confirm('Open Ludo to players now? Real-money tables become available in the mini app.')) return;
    try {
      setLudoStatus('⏳ Saving...');
      const data = await apiFetch('/ludo', {
        method: 'PUT',
        body: JSON.stringify({ enabled: ludoDraft.enabled, stakes, commissionPercent: Number(ludoDraft.commissionPercent) })
      });
      applyLudoData(data);
      setLudoStatus('✅ Ludo settings saved.');
    } catch (err) {
      setLudoStatus(`❌ ${err.message}`);
    }
  };

  const applyWheelData = (data) => {
    setWheelData(data);
    const s = data.settings;
    setWheelDraft({
      enabled: s.enabled,
      budget: String(s.budget),
      message: s.message || '',
      prizes: s.prizes.map(p => ({ label: p.label, amount: String(p.amount), weight: String(p.weight) }))
    });
  };

  const updateWheelPrize = (i, field, value) => {
    setWheelDraft(prev => ({ ...prev, prizes: prev.prizes.map((p, j) => (j === i ? { ...p, [field]: value } : p)) }));
  };

  const handleSaveWheel = async (e) => {
    e.preventDefault();
    const turningOn = wheelDraft.enabled && !wheelData.settings.enabled;
    if (turningOn && !window.confirm(
      `Switch the wheel on?\n\nThis starts a new round: every real depositor (${wheelData.depositors}) can spin once, ` +
      `and they are all messaged on Telegram now. Prizes are real money.`
    )) return;
    try {
      setRewardsStatus('⏳ Saving the wheel...');
      const data = await apiFetch('/wheel', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: wheelDraft.enabled,
          budget: Number(wheelDraft.budget),
          message: wheelDraft.message,
          prizes: wheelDraft.prizes.map(p => ({ label: p.label, amount: Number(p.amount), weight: Number(p.weight) }))
        })
      });
      applyWheelData(data);
      setRewardsStatus(data.opened
        ? `✅ The wheel is on. Messaging ${data.messaging} real depositors now.`
        : '✅ Wheel saved.');
    } catch (err) {
      setRewardsStatus(`❌ ${err.message}`);
    }
  };

  // Ethiopia time (UTC+3) for dates shown on the Rewards tab
  const fmtEthiopia = (d) => d
    ? new Date(new Date(d).getTime() + 3 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ')
    : '—';

  const handleSavePromotion = async (e) => {
    e.preventDefault();
    try {
      const data = await apiFetch('/promotion', {
        method: 'PUT',
        body: JSON.stringify({
          ...promoDraft,
          depositBonusPercent: Number(promoDraft.depositBonusPercent),
          maxBonusPerDeposit: Number(promoDraft.maxBonusPerDeposit),
          // datetime-local is the admin's local time; send it as an exact moment
          startsAt: promoDraft.startsAt ? new Date(promoDraft.startsAt).toISOString() : null,
          endsAt: promoDraft.endsAt ? new Date(promoDraft.endsAt).toISOString() : null
        })
      });
      setPromoActive(!!data.active);
      alert(data.active
        ? '✅ Promotion saved — it is running now. Players see the banner and get the bonus on deposits.'
        : '✅ Promotion saved — it is not running right now (switched off, or outside its dates).');
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleSaveBotConfig = async (stake) => {
    const draft = botConfigDrafts[stake] || botConfigs.find(c => c.stake === stake);
    if (!draft) return;

    // The inputs hold raw strings, and a cleared box coerces to 0 — which for
    // botCount means "robots off". Make that a visible refusal rather than a
    // silent shutdown of the room.
    if (draft.botCount === '' || draft.botCount === null || isNaN(Number(draft.botCount))) {
      alert('❌ Enter a robot count before saving.');
      return;
    }
    if (draft.topUpAmount === '' || Number(draft.topUpAmount) <= 0 || isNaN(Number(draft.topUpAmount))) {
      alert('❌ Top-up amount must be greater than 0.');
      return;
    }

    // Same rules the server enforces
    if (!Number.isInteger(Number(draft.botCount)) || Number(draft.botCount) < 0) {
      alert('❌ Robot count must be a whole number, 0 or more.');
      return;
    }

    const hasMin = !blank(draft.botCountMin);
    const hasMax = !blank(draft.botCountMax);
    if (hasMin !== hasMax) {
      alert('❌ Fill in both Min and Max, or leave both empty for a fixed count.');
      return;
    }
    if (hasMin) {
      const min = Number(draft.botCountMin);
      const max = Number(draft.botCountMax);
      if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0) {
        alert('❌ Min and Max must be whole numbers, 0 or more.');
        return;
      }
      if (max < min) {
        alert('❌ Max cannot be less than Min.');
        return;
      }
      if (max < 1) {
        alert('❌ Max must be at least 1.');
        return;
      }
    }

    try {
      await apiFetch(`/bot-config/${stake}`, {
        method: 'PUT',
        body: JSON.stringify({
          enabled: !!draft.enabled,
          botCount: Number(draft.botCount),
          botCountMin: draft.botCountMin === '' || draft.botCountMin === null ? null : Number(draft.botCountMin),
          botCountMax: draft.botCountMax === '' || draft.botCountMax === null ? null : Number(draft.botCountMax),
          topUpAmount: Number(draft.topUpAmount),
          markDelayMin:  Number(draft.markDelayMin  ?? 0),
          markDelayMax:  Number(draft.markDelayMax  ?? 20),
          claimDelayMin: Number(draft.claimDelayMin ?? 0),
          claimDelayMax: Number(draft.claimDelayMax ?? 10),
        })
      });
      loadTabData('bots');
      alert(`✅ Robot settings saved for the ${stake} Birr room.`);
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleAddBotName = async (e) => {
    e.preventDefault();
    if (!newBotName.trim()) return;
    try {
      await apiFetch('/bot-names', {
        method: 'POST',
        body: JSON.stringify({ name: newBotName.trim() })
      });
      setNewBotName('');
      loadTabData('bots');
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleToggleBotName = async (id, active) => {
    try {
      await apiFetch(`/bot-names/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ active })
      });
      loadTabData('bots');
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleDeleteBotName = async (id, name) => {
    if (!window.confirm(`Remove "${name}" from the robot name roster?`)) return;
    try {
      await apiFetch(`/bot-names/${id}`, { method: 'DELETE' });
      loadTabData('bots');
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleDeleteBotPlayer = async (telegramId, username) => {
    if (!window.confirm(`Remove robot "${username || telegramId}"? If it's currently holding a card in a live round, that card is pulled immediately.`)) return;
    try {
      await apiFetch(`/bot-players/${telegramId}`, { method: 'DELETE' });
      loadTabData('bots');
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  const handleRemoveAllBotsForStake = async (stake) => {
    if (!window.confirm(`Remove ALL robots from the ${stake} Birr room? Any currently holding a card in a live round loses it immediately. Note: if this room is still enabled, new robots will spawn again next round.`)) return;
    try {
      const res = await apiFetch(`/bot-players?stake=${stake}`, { method: 'DELETE' });
      loadTabData('bots');
      alert(`✅ Removed ${res.removed} robot(s) from the ${stake} Birr room.`);
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  if (!isAuth) {
    return (
      <div className="login-screen">
        <div className="glass-panel login-card">
          <div style={{ fontSize: '3rem' }}>⚡</div>
          <div>
            <h1 className="brand-title" style={{ fontSize: '2rem' }}>LIGHT BINGO</h1>
            <p className="brand-subtitle">Admin Command Center</p>
          </div>
          <form onSubmit={handleLogin} style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <input
              type="password"
              placeholder="Enter Admin PIN / Secret Key..."
              className="input-field"
              value={loginInput}
              onChange={(e) => setLoginInput(e.target.value)}
              required
            />
            {errorMsg && <p style={{ color: 'var(--rose)', fontSize: '0.85rem' }}>{errorMsg}</p>}
            <button type="submit" className="btn-primary" style={{ width: '100%' }}>
              Unlock Dashboard 🚀
            </button>
          </form>

        </div>
      </div>
    );
  }

  // Falls back to "All" if the selected room no longer has any robots
  const activeBotFilter = botRoomFilter === 'all' || botPlayers.some((b) => b.botStake === botRoomFilter)
    ? botRoomFilter
    : 'all';

  const handleNavClick = (tab) => {
    setActiveTab(tab);
    setSidebarOpen(false);
  };

  return (
    <div className="app-container">
      {/* Mobile Hamburger Button */}
      <button className="hamburger" onClick={() => setSidebarOpen(!sidebarOpen)} aria-label="Toggle menu">
        {sidebarOpen ? '✕' : '☰'}
      </button>

      {/* Mobile Overlay */}
      <div className={`sidebar-overlay ${sidebarOpen ? 'open' : ''}`} onClick={() => setSidebarOpen(false)} />

      {/* Sidebar */}
      <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="brand-header">
          <span style={{ fontSize: '2.2rem' }}>⚡</span>
          <div>
            <div className="brand-title">LIGHT ADMIN</div>
            <div className="brand-subtitle">Live Gaming Control</div>
          </div>
        </div>

        <nav className="nav-menu">
          <div className={`nav-item ${activeTab === 'overview' ? 'active' : ''}`} onClick={() => handleNavClick('overview')}>
            <span className="nav-icon">📊</span> Overview KPIs
          </div>
          <div className={`nav-item ${activeTab === 'players' ? 'active' : ''}`} onClick={() => handleNavClick('players')}>
            <span className="nav-icon">👥</span> Players & Wallets
          </div>
          <div className={`nav-item ${activeTab === 'withdrawals' ? 'active' : ''}`} onClick={() => handleNavClick('withdrawals')}>
            <span className="nav-icon">💸</span> Withdrawals Queue
          </div>
          <div className={`nav-item ${activeTab === 'deposits' ? 'active' : ''}`} onClick={() => handleNavClick('deposits')}>
            <span className="nav-icon">📱</span> Telebirr Deposits
          </div>
          <div className={`nav-item ${activeTab === 'rooms' ? 'active' : ''}`} onClick={() => handleNavClick('rooms')}>
            <span className="nav-icon">🎰</span> Bingo Rooms & Winners
          </div>
          <div className={`nav-item ${activeTab === 'profit' ? 'active' : ''}`} onClick={() => handleNavClick('profit')}>
            <span className="nav-icon">💰</span> Profit Report
          </div>
          <div className={`nav-item ${activeTab === 'newPlayers' ? 'active' : ''}`} onClick={() => handleNavClick('newPlayers')}>
            <span className="nav-icon">🆕</span> New Players Today
          </div>
          <div className={`nav-item ${activeTab === 'leftPlayers' ? 'active' : ''}`} onClick={() => handleNavClick('leftPlayers')}>
            <span className="nav-icon">🚪</span> Left the Bot
          </div>
          <div className={`nav-item ${activeTab === 'bots' ? 'active' : ''}`} onClick={() => handleNavClick('bots')}>
            <span className="nav-icon">🤖</span> RPS
          </div>
          <div className={`nav-item ${activeTab === 'botProfit' ? 'active' : ''}`} onClick={() => handleNavClick('botProfit')}>
            <span className="nav-icon">🎲</span> Bot-Only Room Profit
          </div>
          <div className={`nav-item ${activeTab === 'agents' ? 'active' : ''}`} onClick={() => handleNavClick('agents')}>
            <span className="nav-icon">💼</span> Agents & Affiliates
          </div>
          <div className={`nav-item ${activeTab === 'broadcast' ? 'active' : ''}`} onClick={() => handleNavClick('broadcast')}>
            <span className="nav-icon">📣</span> Telegram Broadcaster
          </div>
          <div className={`nav-item ${activeTab === 'promotion' ? 'active' : ''}`} onClick={() => handleNavClick('promotion')}>
            <span className="nav-icon">🎁</span> Promotions
          </div>
          <div className={`nav-item ${activeTab === 'rewards' ? 'active' : ''}`} onClick={() => handleNavClick('rewards')}>
            <span className="nav-icon">🔥</span> Rewards
          </div>
          <div className={`nav-item ${activeTab === 'ludo' ? 'active' : ''}`} onClick={() => handleNavClick('ludo')}>
            <span className="nav-icon">🎲</span> Ludo
          </div>
          <div className={`nav-item ${activeTab === 'rigSettings' ? 'active' : ''}`} onClick={() => handleNavClick('rigSettings')}>
            <span className="nav-icon">🎯</span> Rig Settings
          </div>
        </nav>

        <div className="sidebar-footer">
          <button className="btn-ghost" style={{ width: '100%', marginBottom: '12px' }} onClick={handleLogout}>
            🚪 Logout Admin
          </button>
          <div>Connected to backend Port 3000</div>
          <div>Light Bingo OS © 2026</div>
        </div>
      </aside>

      {/* Main Workspace */}
      <main className="main-content">
        <div className="top-bar">
          <div>
            <h1 className="page-title">
              {activeTab === 'overview' && 'System Analytics Overview'}
              {activeTab === 'players' && 'Registered Players & Wallet Manager'}
              {activeTab === 'withdrawals' && 'Pending Withdrawal Requests'}
              {activeTab === 'deposits' && 'Telebirr SMS Deposit Log'}
              {activeTab === 'rooms' && 'Live Bingo Games & Winners Log'}
              {activeTab === 'profit' && 'House Profit Report — Per Game Earnings'}
              {activeTab === 'newPlayers' && 'New Players Registered Today'}
              {activeTab === 'leftPlayers' && 'Players Who Left the Bot'}
              {activeTab === 'bots' && 'Robot Players — Per-Room Settings'}
              {activeTab === 'botProfit' && 'Bot-Only Room Profit — Rounds With No Real Players'}
              {activeTab === 'agents' && 'Agents & Affiliates — Revenue Share'}
              {activeTab === 'broadcast' && 'Community Telegram Broadcaster'}
              {activeTab === 'promotion' && 'Deposit Bonus Promotion & Banner'}
              {activeTab === 'rewards' && 'Spin the Wheel, Daily Streak & Weekly Cashback'}
              {activeTab === 'ludo' && 'Ludo Tables & Earnings'}
            </h1>
            <span style={{ color: socketConnected ? 'var(--emerald)' : 'var(--text-secondary)', fontSize: '0.9rem' }}>
              <span className="pulse-indicator" style={{ background: socketConnected ? 'var(--emerald)' : 'var(--text-muted)' }}></span> 
              {socketConnected ? 'Live Updates Active' : 'Connecting...'}
            </span>
          </div>
          <button className="btn-ghost" onClick={() => loadTabData(activeTab)}>
            🔄 Refresh Data
          </button>
        </div>

        {errorMsg && (
          <div className="glass-panel" style={{ padding: '16px', marginBottom: '24px', borderColor: 'var(--rose)', background: 'rgba(244, 63, 94, 0.1)' }}>
            ⚠️ API Error: {errorMsg}
          </div>
        )}

        {/* TAB 1: OVERVIEW KPIs */}
        {activeTab === 'overview' && stats && (
          <div>
            <div className="kpi-grid">
              <div className="glass-panel kpi-card">
                <div className="kpi-label">Total Circulating Balances</div>
                <div className="kpi-value">{stats.totalUserBalance.toLocaleString()} ETB</div>
                <div className="kpi-subtext">Across {stats.totalUsers} registered player wallets</div>
              </div>
              <div className="glass-panel kpi-card">
                <div className="kpi-label">Confirmed Telebirr Deposits</div>
                <div className="kpi-value">{stats.totalDeposits.toLocaleString()} ETB</div>
                <div className="kpi-subtext">{stats.depositCount} total claimed transactions</div>
              </div>
              <div className="glass-panel kpi-card">
                <div className="kpi-label">Pending Withdrawals Queue</div>
                <div className="kpi-value" style={{ color: stats.pendingWithdrawalsCount > 0 ? 'var(--accent-primary)' : 'var(--emerald)' }}>
                  {stats.pendingWithdrawalsCount} Requests
                </div>
                <div className="kpi-subtext">Total Approved Payouts: {stats.totalWithdrawals} ETB</div>
              </div>
              <div className="glass-panel kpi-card">
                <div className="kpi-label">Bingo Rounds Completed</div>
                <div className="kpi-value">{stats.finishedGamesCount} Games</div>
                <div className="kpi-subtext">Active Waiting Lobbies: {stats.activeGamesCount}</div>
              </div>
            </div>

            <div className="glass-panel" style={{ padding: '28px' }}>
              <h2 style={{ marginBottom: '16px' }}>🚀 Quick Operational Advice</h2>
              <p style={{ color: 'var(--text-secondary)', lineHeight: '1.7' }}>
                Use the <strong>Withdrawals Queue</strong> tab to securely approve player payouts; clicking "Approve" automatically deducts the funds from their Telegram account and sends a notification instantly via your bot. To reward loyal players or settle disputes, navigate to <strong>Players & Wallets</strong> and click "Adjust Balance (+/-)".
              </p>
            </div>
          </div>
        )}

        {/* TAB 2: PLAYERS MANAGER */}
        {activeTab === 'players' && (
          <div>
            {/* Gift bonus: one click to every real depositor */}
            <div className="glass-panel" style={{ padding: '24px', marginBottom: '24px', maxWidth: '700px' }}>
              <h3 style={{ marginBottom: '6px' }}>🎁 Gift Bonus to Real Depositors</h3>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', marginBottom: '16px' }}>
                Gives the bonus to all {giftInfo ? <strong>{giftInfo.depositors}</strong> : ''} real depositors (players who deposited at least once; never robots) and sends them your message on Telegram.
                It's bonus money: playable, not withdrawable (winnings from it are). <strong>Anyone who doesn't play at least one round within 1 hour loses it.</strong>
              </p>
              <form onSubmit={handleGiftBonus} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span>Amount (birr)</span>
                  <input
                    type="number"
                    className="input-field"
                    style={{ maxWidth: '120px' }}
                    min={giftInfo?.minAmount ?? 1}
                    max={giftInfo?.maxAmount ?? 100}
                    step="1"
                    value={giftAmount}
                    onChange={(e) => setGiftAmount(e.target.value)}
                    required
                  />
                </label>
                <textarea
                  className="input-field"
                  rows="3"
                  maxLength={giftInfo?.maxMessageLength ?? 3500}
                  placeholder="Your message, e.g. ለታማኝ ተጫዋቾቻችን ስጦታ! 🎉"
                  value={giftMsg}
                  onChange={(e) => setGiftMsg(e.target.value)}
                />
                <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  The bot adds this line under your message: 🎁 የ{giftAmount || '…'} ብር ቦነስ ተሰጥቶዎታል! በ1 ሰዓት ውስጥ ቢያንስ አንድ ዙር ካልተጫወቱ ቦነሱ ይጠፋል። ⏰
                </div>
                <div>
                  <button type="submit" className="btn-primary" disabled={giftSending}>
                    {giftSending ? '⏳ Giving...' : `🎁 Give ${giftAmount || 0} birr to ${giftInfo ? giftInfo.depositors : 'all'} depositors`}
                  </button>
                </div>
                {giftStatus && <div style={{ fontSize: '0.9rem' }}>{giftStatus}</div>}
              </form>

              {giftInfo?.batches?.length > 0 && (
                <div className="table-container" style={{ marginTop: '20px' }}>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Given</th>
                        <th>Amount</th>
                        <th>Players</th>
                        <th>Kept (played)</th>
                        <th>Taken back</th>
                        <th>Within the hour</th>
                      </tr>
                    </thead>
                    <tbody>
                      {giftInfo.batches.map((b) => (
                        <tr key={b.id} title={b.message || ''}>
                          <td>{new Date(b.createdAt).toLocaleString()}</td>
                          <td>{b.amount} ETB</td>
                          <td>{b.recipients}</td>
                          <td style={{ color: 'var(--emerald)' }}>{b.kept}</td>
                          <td>{b.expired} <span style={{ color: 'var(--text-muted)' }}>({b.reclaimed} ETB)</span></td>
                          <td>{b.pending}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div style={{ display: 'flex', gap: '16px', marginBottom: '24px', maxWidth: '450px' }}>
              <input
                type="text"
                placeholder="Search by Username or Phone..."
                className="input-field"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && loadTabData('players')}
              />
              <button className="btn-primary" onClick={() => loadTabData('players')}>Search</button>
            </div>

            {/* Filter: who has put in real money */}
            <div className="bot-filter-row" style={{ alignItems: 'center' }}>
              {[
                { key: 'all', label: 'All players' },
                { key: 'real', label: '💰 Real depositors' },
                { key: 'none', label: 'Never deposited' }
              ].map((f) => (
                <button
                  key={f.key}
                  className={`bot-filter-chip ${depositFilter === f.key ? 'active' : ''}`}
                  onClick={() => setDepositFilter(f.key)}
                >
                  {f.label}
                  {depositFilter === f.key && usersTotal !== null && (
                    <span className="bot-filter-count">{usersTotal}</span>
                  )}
                </button>
              ))}
            </div>

            <div className="glass-panel table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Telegram ID</th>
                    <th>Username / Name</th>
                    <th>Phone Number</th>
                    <th>Total Balance</th>
                    <th>Real Deposits</th>
                    <th>Referred Users</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => (
                    <tr key={u.telegramId}>
                      <td><code>{u.telegramId}</code></td>
                      <td style={{ fontWeight: 600 }}>{u.username || 'Unknown'}</td>
                      <td>{u.phoneNumber || <span style={{ color: 'var(--text-muted)' }}>Not shared</span>}</td>
                      <td><span className="badge badge-success" style={{ fontSize: '0.9rem' }}>{u.balance} ETB</span></td>
                      <td>
                        {u.totalDeposited > 0
                          ? <strong style={{ color: 'var(--emerald)' }}>{u.totalDeposited} ETB</strong>
                          : <span style={{ color: 'var(--text-muted)' }}>None</span>}
                      </td>
                      <td>{u.referralCount || 0} users</td>
                      <td style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        <button
                          className="btn-ghost"
                          style={{ border: '1px solid var(--accent-primary)', color: 'var(--accent-primary)' }}
                          onClick={() => { setSelectedUser(u); setModalOpen(true); }}
                        >
                          ⚖️ Adjust Balance (+/-)
                        </button>
                        <button
                          className="btn-ghost"
                          style={{ border: '1px solid var(--rose)', color: 'var(--rose)' }}
                          onClick={() => handleDeletePlayer(u)}
                          title="Permanently delete this player's account"
                        >
                          🗑️ Delete Player
                        </button>
                      </td>
                    </tr>
                  ))}
                  {users.length === 0 && (
                    <tr><td colSpan="7" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No players found matching your search.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 3: WITHDRAWALS QUEUE */}
        {activeTab === 'withdrawals' && (
          <div className="glass-panel table-container">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Player Name (ID)</th>
                  <th>Amount Req.</th>
                  <th>Method</th>
                  <th>Account / Phone Detail</th>
                  <th>Status</th>
                  <th>Date Requested</th>
                  <th>Admin Decision</th>
                </tr>
              </thead>
              <tbody>
                {withdrawals.map((w) => (
                  <tr key={w._id}>
                    <td>
                      <strong>{w.username}</strong>
                      {w.source === 'agent' && <span className="badge badge-info" style={{ marginLeft: '6px' }}>💼 Agent</span>}
                      <br/><code style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{w.telegramId}</code>
                    </td>
                    <td><span style={{ fontSize: '1.2rem', fontWeight: 800, color: 'var(--rose)' }}>{w.amount} ETB</span></td>
                    <td><span className="badge badge-info">{w.method}</span></td>
                    <td><code style={{ fontSize: '1rem', background: 'rgba(0,0,0,0.4)', padding: '4px 8px', borderRadius: '6px' }}>{w.accountDetail}</code></td>
                    <td>
                      {w.status === 'pending' && <span className="badge badge-pending">⏳ Pending Review</span>}
                      {w.status === 'approved' && <span className="badge badge-success">✅ Approved</span>}
                      {w.status === 'rejected' && <span className="badge badge-danger">❌ Rejected</span>}
                      {w.status === 'cancelled' && <span className="badge" style={{ background: 'rgba(255,255,255,0.1)', color: 'var(--text-secondary)' }}>↩️ Cancelled by {w.source === 'agent' ? 'Agent' : 'Player'}</span>}
                    </td>
                    <td style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{new Date(w.createdAt).toLocaleString()}</td>
                    <td>
                      {w.status === 'pending' ? (
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <button className="btn-success" onClick={() => handleWithdrawalAction(w._id, 'approve')}>✅ Approve & Send</button>
                          <button className="btn-danger" onClick={() => handleWithdrawalAction(w._id, 'reject')}>❌ Reject</button>
                        </div>
                      ) : w.status === 'cancelled' ? (
                        <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>{w.source === 'agent' ? 'Agent' : 'Player'} cancelled it themselves — no action needed</span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Processed on {new Date(w.processedAt || w.createdAt).toLocaleDateString()}</span>
                      )}
                    </td>
                  </tr>
                ))}
                {withdrawals.length === 0 && (
                  <tr><td colSpan="7" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No withdrawal requests found in the queue.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* TAB 4: TELEBIRR DEPOSITS LOG */}
        {activeTab === 'deposits' && (
          <div className="glass-panel table-container">
            <table className="data-table">
              <thead>
                <tr>
                  <th>TXN ID / Receipt</th>
                  <th>Amount Received</th>
                  <th>Sender Information</th>
                  <th>Sender Phone</th>
                  <th>Claim Status</th>
                  <th>Received Timestamp</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {transactions.map((t) => (
                  <tr key={t._id}>
                    <td><code style={{ fontSize: '1rem', color: 'var(--accent-secondary)' }}>{t.txnId}</code></td>
                    <td><strong style={{ color: 'var(--emerald)', fontSize: '1.1rem' }}>+{t.amount} ETB</strong></td>
                    <td>{t.senderInfo || 'Via Telebirr SMS'}</td>
                    <td>
                      {t.senderPhone ? <code>{t.senderPhone}</code> : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                      {t.claimedByPhone && (
                        <div style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', marginTop: 2 }}>
                          Player: <code>{t.claimedByPhone}</code>
                        </div>
                      )}
                    </td>
                    <td>
                      {t.status === 'claimed' ? (
                        <span className="badge badge-success">✅ Claimed</span>
                      ) : (
                        <span className="badge badge-pending">⏳ Unclaimed</span>
                      )}
                    </td>
                    <td style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>{new Date(t.receivedAt).toLocaleString()}</td>
                    <td style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      {t.status === 'unclaimed' && (
                        <>
                          <button
                            className="btn-ghost"
                            style={{ border: '1px solid var(--emerald)', color: 'var(--emerald)', padding: '6px 12px', fontSize: '0.85rem' }}
                            onClick={() => handleClaimTransaction(t)}
                            title="Manually assign this deposit to a player by Telegram ID or phone number"
                          >
                            ✅ Claim
                          </button>
                          <button
                            className="btn-ghost"
                            style={{ border: '1px solid var(--rose)', color: 'var(--rose)', padding: '6px 12px', fontSize: '0.85rem' }}
                            onClick={() => handleDeleteTransaction(t._id)}
                          >
                            🗑️ Delete
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
                {transactions.length === 0 && (
                  <tr><td colSpan="7" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No deposit transactions received yet.</td></tr>
                )}
              </tbody>
            </table>

            {/* Senders remembered by a manual claim */}
            <h3 style={{ margin: '28px 0 6px' }}>🔗 Remembered Senders</h3>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '12px' }}>
              When you claim a deposit by hand, its sender (name + last 4 digits in the SMS) is remembered, and their later
              deposits are credited to the same player automatically. Remove a line if it was claimed for the wrong player.
            </p>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Sender</th>
                  <th>Via</th>
                  <th>Credited to</th>
                  <th>Auto-credited</th>
                  <th>Remembered</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {depositLinks.map((l) => (
                  <tr key={l.id}>
                    <td style={{ textTransform: 'capitalize' }}>{l.senderName} <span style={{ color: 'var(--text-muted)' }}>…{l.last4}</span></td>
                    <td>{l.provider === 'cbe' ? 'CBE' : 'Telebirr'}</td>
                    <td>{l.player || '—'} <code style={{ color: 'var(--text-muted)' }}>{l.telegramId}</code></td>
                    <td>{l.uses} time{l.uses === 1 ? '' : 's'}</td>
                    <td>{new Date(l.createdAt).toLocaleDateString()}</td>
                    <td>
                      <button
                        className="btn-ghost"
                        style={{ border: '1px solid var(--rose)', color: 'var(--rose)', padding: '6px 12px', fontSize: '0.85rem' }}
                        onClick={() => handleRemoveDepositLink(l)}
                      >
                        🗑️ Remove
                      </button>
                    </td>
                  </tr>
                ))}
                {depositLinks.length === 0 && (
                  <tr><td colSpan="6" style={{ textAlign: 'center', padding: '20px', color: 'var(--text-muted)' }}>No remembered senders yet — they appear after you claim a deposit by hand.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* TAB 5: LIVE BINGO ROOMS */}
        {activeTab === 'rooms' && gamesData && (
          <div>
            <div className="glass-card" style={{ padding: '20px', marginBottom: '24px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
              <div>
                <div style={{ fontWeight: 700, marginBottom: '4px' }}>🔀 Card Numbers</div>
                <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                  Gives every card a new set of numbers in all rooms, from each room's next round.
                </div>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.75rem', marginTop: '6px' }}>
                  Last shuffled: {gamesData.cardsShuffledAt ? new Date(gamesData.cardsShuffledAt).toLocaleString() : 'never (original numbers)'}
                </div>
              </div>
              <button className="btn-primary" onClick={handleShuffleCards}>🔀 Shuffle Cards Now</button>
            </div>

            <div className="glass-card" style={{ padding: '20px', marginBottom: '24px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
              <div>
                <div style={{ fontWeight: 700, marginBottom: '4px' }}>🎲 Call Order</div>
                <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                  Re-shuffles the numbers not yet called in every room playing now. Takes effect from the next call.
                </div>
              </div>
              <button className="btn-primary" onClick={handleReshuffleNumbers}>🎲 Reshuffle Numbers Now</button>
            </div>

            <h2 style={{ marginBottom: '16px' }}>🟢 Live Rooms Status</h2>
            <div className="kpi-grid" style={{ marginBottom: '36px' }}>
              {Object.values(liveRooms).sort((a, b) => a.stakePerCard - b.stakePerCard).map((room) => {
                const drawn = room.drawnNumbers ? room.drawnNumbers.length : (room.drawnCount || 0);
                const phase = room.state === 'COUNTDOWN'
                  ? `Buying cards · ${room.countdown}s`
                  : room.state === 'PLAYING'
                    ? `Playing · ${drawn} called`
                    : room.state === 'SETTLING'
                      ? 'BINGO claimed · settling'
                      : 'Between rounds';
                return (
                  <div key={room.stakePerCard} className="glass-card" style={{ padding: '20px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                      <span className="badge badge-info">{room.stakePerCard} Birr Room</span>
                      <span className="badge" style={{ background: 'rgba(255,255,255,0.1)' }}>{phase}</span>
                    </div>
                    <div style={{ fontSize: '1.8rem', fontWeight: 800, margin: '8px 0' }}>
                      {room.cardsCount || 0} Cards Sold
                    </div>
                    <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                      Players: <strong>{room.playersCount || 0}</strong> · Prize Pool: <strong style={{ color: 'var(--emerald)' }}>{room.totalStake || 0} Birr</strong>
                    </div>
                    <div style={{ color: 'var(--text-muted)', fontSize: '0.75rem', marginTop: '8px' }}>
                      Min 2 players required to start draw
                    </div>

                    {(() => {
                      const rp = roomPlayers[room.stakePerCard];
                      if (!rp) return null;
                      return (
                        <div style={{ marginTop: '16px', paddingTop: '12px', borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                          <div style={{ fontWeight: 700, fontSize: '0.85rem', marginBottom: '8px', color: 'var(--emerald)' }}>
                            👤 Real players: {rp.real.length} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>({rp.realCards} cards)</span>
                          </div>
                          {rp.real.length === 0 ? (
                            <div style={{ color: 'var(--text-muted)', fontSize: '0.8rem', fontStyle: 'italic' }}>No real players in this round</div>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                              {rp.real.map((p) => (
                                <div key={p.telegramId} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', fontSize: '0.8rem', flexWrap: 'wrap' }}>
                                  <span style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
                                    {p.name}
                                    {p.phoneNumber && p.phoneNumber !== p.name && <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}> · {p.phoneNumber}</span>}
                                  </span>
                                  <span style={{ color: 'var(--text-secondary)' }}>Card {p.cards.map(c => `#${c}`).join(', ')}</span>
                                </div>
                              ))}
                            </div>
                          )}
                          <details style={{ marginTop: '12px' }}>
                            <summary style={{ cursor: 'pointer', fontSize: '0.85rem', fontWeight: 700, color: 'var(--text-secondary)' }}>
                              🤖 Robots: {rp.robots.length} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>({rp.robotCards} cards)</span>
                            </summary>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '8px' }}>
                              {rp.robots.map((b, i) => (
                                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', fontSize: '0.75rem', color: 'var(--text-muted)', flexWrap: 'wrap' }}>
                                  <span style={{ overflowWrap: 'anywhere' }}>{b.name}</span>
                                  <span>Card {b.cards.map(c => `#${c}`).join(', ')}</span>
                                </div>
                              ))}
                            </div>
                          </details>
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap', marginBottom: '16px' }}>
              <h2 style={{ margin: 0 }}>🏆 Winner History</h2>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {[['all', 'All'], ['real', '👤 Real players'], ['robot', '🤖 Robots'], ['notpaid', '⚠️ Won with robot, not paid']].map(([value, label]) => (
                  <button
                    key={value}
                    className={winnerFilter === value ? 'btn-primary' : 'btn-ghost'}
                    onClick={() => setWinnerFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="glass-panel table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Game ID</th>
                    <th>Room</th>
                    <th>Winner(s)</th>
                    <th>Payout</th>
                    <th>Date / Time</th>
                  </tr>
                </thead>
                <tbody>
                  {gamesData.recentFinished && gamesData.recentFinished.map((g) => {
                    const winners = g.winners || [];
                    const blocked = g.blockedPlayers || [];
                    if (winners.length === 0 && blocked.length === 0) {
                      return (
                        <tr key={g._id}>
                          <td><code style={{ fontSize: '0.85rem' }}>{String(g._id).slice(-8)}</code></td>
                          <td><strong>{g.stakePerCard} Birr</strong></td>
                          <td style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>No winner</td>
                          <td>—</td>
                          <td style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{new Date(g.startTime).toLocaleString()}</td>
                        </tr>
                      );
                    }
                    return (
                        <tr key={g._id}>
                          <td><code style={{ fontSize: '0.85rem' }}>{String(g._id).slice(-8)}</code></td>
                          <td><strong>{g.stakePerCard} Birr</strong></td>
                          <td>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                              {winners.map((w, idx) => (
                                <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                  {w.isRobot
                                    ? <span className="badge" style={{ background: 'rgba(255,255,255,0.1)' }}>🤖 Robot</span>
                                    : <span className="badge badge-success">👤 Real</span>}
                                  <span style={{ fontWeight: 700 }}>{w.name || 'Unknown'}</span>
                                  <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>Card #{w.cardId}</span>
                                  {winners.length > 1 && <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>({idx + 1}/{winners.length})</span>}
                                  {w.notPaid && (
                                    <span className="badge" style={{ background: 'rgba(244, 63, 94, 0.15)', color: 'var(--rose)' }} title="Won together with a robot; this share was not paid">
                                      ⚠️ Not paid
                                    </span>
                                  )}
                                </div>
                              ))}
                              {blocked.map((b, idx) => (
                                <div key={`b-${idx}`} style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                  <span className="badge badge-success">👤 Real</span>
                                  <span style={{ fontWeight: 700 }}>{b.name || 'Unknown'}</span>
                                  <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>Card #{b.cardId}</span>
                                  {b.reason === 'late'
                                    ? <span className="badge" style={{ background: 'rgba(244, 63, 94, 0.15)', color: 'var(--rose)' }} title="The card was complete on the called numbers when a robot won, but the player didn't press BINGO before the round closed — not paid">
                                        ⏱ Card complete, robot claimed first
                                      </span>
                                    : <span className="badge" style={{ background: 'rgba(244, 63, 94, 0.15)', color: 'var(--rose)' }} title="Pressed BINGO with a valid card, but a robot had already won the round — not paid">
                                        🚫 Pressed BINGO, blocked by robot
                                      </span>}
                                </div>
                              ))}
                            </div>
                          </td>
                          <td>
                            {winners.map((w, idx) => (
                              <div key={idx}>
                                {w.notPaid
                                  ? <span className="badge" style={{ background: 'rgba(244, 63, 94, 0.15)', color: 'var(--rose)' }}>{w.amount || 0} ETB share — not paid</span>
                                  : <span className="badge badge-success">+{w.amount || 0} ETB</span>}
                              </div>
                            ))}
                            {blocked.map((b, idx) => (
                              <div key={`bp-${idx}`}>
                                <span className="badge" style={{ background: 'rgba(244, 63, 94, 0.15)', color: 'var(--rose)' }}>0 ETB — not paid</span>
                              </div>
                            ))}
                          </td>
                          <td style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{new Date(g.startTime).toLocaleString()}</td>
                        </tr>
                    );
                  })}
                  {(!gamesData.recentFinished || gamesData.recentFinished.length === 0) && (
                    <tr><td colSpan="5" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>
                      {winnerFilter === 'real' ? 'No real player has won a round yet.' : winnerFilter === 'robot' ? 'No robot has won a round yet.' : winnerFilter === 'notpaid' ? 'No real player has won together with a robot without being paid.' : 'No game winner history available yet.'}
                    </td></tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination — show up to 10 page number buttons */}
            {gamesData.histPages > 1 && (() => {
              const totalPages = gamesData.histPages;
              const maxButtons = 10;
              const half = Math.floor(maxButtons / 2);
              let start = Math.max(1, histPage - half);
              let end = Math.min(totalPages, start + maxButtons - 1);
              if (end - start + 1 < maxButtons) start = Math.max(1, end - maxButtons + 1);
              const pages = Array.from({ length: end - start + 1 }, (_, i) => start + i);
              return (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', marginTop: '20px', flexWrap: 'wrap' }}>
                  <button className="btn-ghost" disabled={histPage <= 1 || loading} onClick={() => setHistPage(p => p - 1)}>←</button>
                  {start > 1 && <span style={{ color: 'var(--text-muted)', padding: '0 4px' }}>…</span>}
                  {pages.map(p => (
                    <button
                      key={p}
                      className={p === histPage ? 'btn-primary' : 'btn-ghost'}
                      style={{ minWidth: '36px', padding: '6px 10px' }}
                      disabled={loading}
                      onClick={() => setHistPage(p)}
                    >
                      {p}
                    </button>
                  ))}
                  {end < totalPages && <span style={{ color: 'var(--text-muted)', padding: '0 4px' }}>…</span>}
                  <button className="btn-ghost" disabled={histPage >= totalPages || loading} onClick={() => setHistPage(p => p + 1)}>→</button>
                </div>
              );
            })()}
          </div>
        )}

        {/* TAB 6: PROFIT REPORT */}
        {activeTab === 'profit' && profitData && (
          <div>
            <div className="kpi-grid" style={{ marginBottom: '28px' }}>
              <div className="glass-panel kpi-card" style={{ borderColor: 'var(--emerald)' }}>
                <div className="kpi-label">💰 Today's Net Profit</div>
                <div className="kpi-value" style={{ color: 'var(--emerald)' }}>
                  {(profitData.today?.profit || 0).toLocaleString()} ETB
                </div>
                <div className="kpi-subtext">From {profitData.today?.gamesCount || 0} games finished today</div>
              </div>
              <div className="glass-panel kpi-card">
                <div className="kpi-label">💼 Agent Commission Today</div>
                <div className="kpi-value">{(profitData.today?.agentCommission || 0).toLocaleString()} ETB</div>
                <div className="kpi-subtext">All time: {(profitData.summary?.agentCommission || 0).toLocaleString()} ETB · already taken out of profit</div>
              </div>
            </div>

            <h2 style={{ marginBottom: '16px' }}>📊 Per-Game Breakdown (Newest First)</h2>
            <div className="glass-panel table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Date / Time</th>
                    <th>Game ID</th>
                    <th>Room Stake</th>
                    <th>Cards Sold</th>
                    <th>Players</th>
                    <th>Revenue In</th>
                    <th>Winners</th>
                    <th>Payout Out</th>
                    <th>Agent Cut</th>
                    <th>House Profit</th>
                    <th>Margin</th>
                  </tr>
                </thead>
                <tbody>
                  {profitData.games.map((g) => {
                    const margin = g.revenue > 0 ? ((g.profit / g.revenue) * 100).toFixed(1) : null;
                    return (
                      <tr key={g._id}>
                        <td style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                          {new Date(g.startTime || Date.now()).toLocaleString()}
                        </td>
                        <td><code style={{ fontSize: '0.75rem' }}>{g._id.slice(-8)}</code></td>
                        <td><span className="badge badge-info">{g.stakePerCard} Birr</span></td>
                        <td>{g.cardsSold}</td>
                        <td>{g.players}</td>
                        <td><strong style={{ color: 'var(--accent-secondary)' }}>+{g.revenue} ETB</strong></td>
                        <td style={{ maxWidth: '220px' }}>
                          {g.winners.length === 0 ? (
                            <span style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>No winner</span>
                          ) : (
                            g.winners.map((w, i) => (
                              <span key={i} style={{
                                display: 'inline-block',
                                background: 'rgba(255,215,0,0.12)',
                                border: '1px solid rgba(255,215,0,0.35)',
                                borderRadius: '6px',
                                padding: '2px 7px',
                                margin: '2px',
                                fontSize: '0.8rem',
                                fontWeight: 600
                              }}>
                                🏆 {w.name} ({w.amount})
                              </span>
                            ))
                          )}
                        </td>
                        <td style={{ color: 'var(--rose)', fontWeight: 700 }}>-{g.payout} ETB</td>
                        <td style={{ color: g.agentCommission ? 'var(--rose)' : 'var(--text-muted)' }}>
                          {g.agentCommission ? `-${g.agentCommission} ETB` : '—'}
                        </td>
                        <td>
                          <span className="badge badge-success" style={{ fontSize: '1rem', padding: '5px 10px' }}>
                            +{g.profit} ETB
                          </span>
                        </td>
                        <td>
                          {margin !== null ? (
                            <strong style={{ color: Number(margin) >= 20 ? 'var(--emerald)' : 'var(--accent-primary)' }}>{margin}%</strong>
                          ) : '—'}
                        </td>
                      </tr>
                    );
                  })}
                  {(!profitData.games || profitData.games.length === 0) && (
                    <tr><td colSpan="11" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No finished games yet — profit will appear here after the first round completes.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* NEW PLAYERS TODAY — empties itself every day at midnight */}
        {activeTab === 'newPlayers' && newPlayersData && (
          <div>
            <div className="kpi-grid" style={{ marginBottom: '28px' }}>
              <div className="glass-panel kpi-card" style={{ borderColor: 'var(--emerald)' }}>
                <div className="kpi-label">🆕 New Players Today</div>
                <div className="kpi-value" style={{ color: 'var(--emerald)' }}>{newPlayersData.count || 0}</div>
                <div className="kpi-subtext">Since {new Date(newPlayersData.since).toLocaleString()}</div>
              </div>
              <div className="glass-panel kpi-card">
                <div className="kpi-label">📱 Shared Their Phone</div>
                <div className="kpi-value">{newPlayersData.withPhone || 0}</div>
                <div className="kpi-subtext">The rest started the bot but haven't shared a phone number yet</div>
              </div>
            </div>

            <h2 style={{ marginBottom: '16px' }}>👥 Registered Today (Newest First)</h2>
            <div className="glass-panel table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Name</th>
                    <th>Phone</th>
                    <th>Registered</th>
                  </tr>
                </thead>
                <tbody>
                  {(newPlayersData.players || []).map((p, i) => (
                    <tr key={p.telegramId}>
                      <td style={{ color: 'var(--text-muted)' }}>{(newPlayersData.players.length - i)}</td>
                      <td style={{ fontWeight: 600 }}>{p.username || 'Unknown'}</td>
                      <td>{p.phoneNumber || <span style={{ color: 'var(--text-muted)' }}>Not shared</span>}</td>
                      <td style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{new Date(p.registeredAt).toLocaleString()}</td>
                    </tr>
                  ))}
                  {(!newPlayersData.players || newPlayersData.players.length === 0) && (
                    <tr><td colSpan="4" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No new players have registered today yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 6b: ROBOT PLAYERS */}
        {activeTab === 'bots' && (
          <div>
            <p style={{ color: 'var(--text-secondary)', marginBottom: '20px', maxWidth: '700px' }}>
              Robots buy cards, mark numbers, and claim bingo through the same wallet and payout
              logic as real players, so they're indistinguishable in-game. Disabled rooms are
              untouched. Enabled rooms keep running continuously — even with no real players — to
              keep the lobby looking active.
            </p>

            <div className="glass-panel table-container" style={{ marginBottom: '32px' }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Room</th>
                    <th>Enabled</th>
                    <th>Robots per Round</th>
                    <th>Auto Top-Up Amount</th>
                    <th>Reaction Speed (ms)</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {botConfigs.map((c) => {
                    const draft = botConfigDrafts[c.stake] || c;
                    return (
                      <tr key={c.stake}>
                        <td><strong>{c.stake} Birr Room</strong></td>
                        <td>
                          <input
                            type="checkbox"
                            checked={!!draft.enabled}
                            onChange={(e) => handleBotDraftChange(c.stake, 'enabled', e.target.checked)}
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            min="0"
                            className="input-field"
                            style={{ width: '90px' }}
                            value={draft.botCount}
                            onChange={(e) => handleBotDraftChange(c.stake, 'botCount', e.target.value)}
                          />
                          <div style={{ display: 'flex', gap: '4px', marginTop: '4px', alignItems: 'center' }}>
                            <input
                              type="number"
                              min="0"
                              placeholder="Min"
                              className="input-field"
                              style={{ width: '58px', fontSize: '0.78rem' }}
                              value={draft.botCountMin ?? ''}
                              onChange={(e) => handleBotDraftChange(c.stake, 'botCountMin', e.target.value)}
                            />
                            <span style={{ color: 'var(--text-secondary)', fontSize: '0.8rem' }}>–</span>
                            <input
                              type="number"
                              min="0"
                              placeholder="Max"
                              className="input-field"
                              style={{ width: '58px', fontSize: '0.78rem' }}
                              value={draft.botCountMax ?? ''}
                              onChange={(e) => handleBotDraftChange(c.stake, 'botCountMax', e.target.value)}
                            />
                          </div>
                          <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                            {!blank(draft.botCountMin) && !blank(draft.botCountMax)
                              ? `🎲 ${draft.botCountMin}–${draft.botCountMax} robots per round (overrides the fixed count)`
                              : (!blank(draft.botCountMin) || !blank(draft.botCountMax))
                                ? '⚠️ Fill in both Min and Max'
                                : `📌 Fixed: ${draft.botCount || 0} robots every round`}
                          </div>
                        </td>
                        <td>
                          <input
                            type="number"
                            min="1"
                            className="input-field"
                            style={{ width: '110px' }}
                            value={draft.topUpAmount}
                            onChange={(e) => handleBotDraftChange(c.stake, 'topUpAmount', e.target.value)}
                          />
                        </td>
                        <td>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.8rem' }}>
                              <span style={{ color: 'var(--text-secondary)', minWidth: '42px' }}>Mark:</span>
                              <input
                                type="number" min="0" className="input-field"
                                style={{ width: '65px' }}
                                value={draft.markDelayMin ?? 0}
                                onChange={(e) => handleBotDraftChange(c.stake, 'markDelayMin', e.target.value)}
                              />
                              <span style={{ color: 'var(--text-secondary)' }}>–</span>
                              <input
                                type="number" min="1" className="input-field"
                                style={{ width: '65px' }}
                                value={draft.markDelayMax ?? 20}
                                onChange={(e) => handleBotDraftChange(c.stake, 'markDelayMax', e.target.value)}
                              />
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.8rem' }}>
                              <span style={{ color: 'var(--text-secondary)', minWidth: '42px' }}>Claim:</span>
                              <input
                                type="number" min="0" className="input-field"
                                style={{ width: '65px' }}
                                value={draft.claimDelayMin ?? 0}
                                onChange={(e) => handleBotDraftChange(c.stake, 'claimDelayMin', e.target.value)}
                              />
                              <span style={{ color: 'var(--text-secondary)' }}>–</span>
                              <input
                                type="number" min="1" className="input-field"
                                style={{ width: '65px' }}
                                value={draft.claimDelayMax ?? 10}
                                onChange={(e) => handleBotDraftChange(c.stake, 'claimDelayMax', e.target.value)}
                              />
                            </div>
                            <span style={{ color: 'var(--emerald)', fontSize: '0.75rem' }}>
                              ⚡ React in {Number(draft.markDelayMin ?? 0) + Number(draft.claimDelayMin ?? 0)}–{Number(draft.markDelayMax ?? 20) + Number(draft.claimDelayMax ?? 10)}ms total
                            </span>
                          </div>
                        </td>
                        <td>
                          <button className="btn-primary" onClick={() => handleSaveBotConfig(c.stake)}>
                            💾 Save
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <h2 style={{ marginBottom: '16px' }}>🤖 Active Robot Accounts</h2>
            <p style={{ color: 'var(--text-secondary)', marginBottom: '12px', maxWidth: '700px', fontSize: '0.85rem' }}>
              Removing a robot pulls its card from any live round. If the room is still enabled,
              a fresh robot may spawn next round — disable the room above to stop that.
            </p>

            {/* Room filter tabs with live counts */}
            <div className="bot-filter-row">
              {['all', ...Array.from(new Set(botPlayers.map((b) => b.botStake))).sort((a, b) => a - b)].map((room) => {
                const count = room === 'all' ? botPlayers.length : botPlayers.filter((b) => b.botStake === room).length;
                return (
                  <button
                    key={room}
                    className={`bot-filter-chip ${activeBotFilter === room ? 'active' : ''}`}
                    onClick={() => setBotRoomFilter(room)}
                  >
                    {room === 'all' ? 'All' : `${room} Birr`} <span className="bot-filter-count">{count}</span>
                  </button>
                );
              })}
            </div>

            {/* Compact robot cards in a fixed-height box, so the page never grows with the robot count */}
            <div className="glass-panel bot-grid-box">
              {botPlayers.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '24px', color: 'var(--text-muted)' }}>
                  No robot accounts exist yet — they're created automatically once a room is enabled.
                </div>
              ) : (
                <div className="bot-grid">
                  {botPlayers
                    .filter((b) => activeBotFilter === 'all' || b.botStake === activeBotFilter)
                    .sort((a, b) => (a.username || 'Unnamed').localeCompare(b.username || 'Unnamed', undefined, { sensitivity: 'base', numeric: true }))
                    .map((b) => (
                      <div key={b.telegramId} className="bot-card" title={`Telegram ID: ${b.telegramId}`}>
                        <div className="bot-card-main">
                          <span className="bot-card-name">{b.username || 'Unnamed'}</span>
                          <span className="bot-card-meta">
                            <span className="badge badge-info">{b.botStake} Birr</span> {b.balance} ETB
                          </span>
                        </div>
                        <button
                          className="bot-card-remove"
                          aria-label={`Remove ${b.username || 'robot'}`}
                          onClick={() => handleDeleteBotPlayer(b.telegramId, b.username)}
                        >
                          🗑️
                        </button>
                      </div>
                    ))}
                </div>
              )}
            </div>

            {botConfigs.length > 0 && (
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', margin: '14px 0 32px' }}>
                {botConfigs.map((c) => (
                  <button
                    key={c.stake}
                    className="btn-ghost"
                    style={{ border: '1px solid var(--rose)', color: 'var(--rose)' }}
                    onClick={() => handleRemoveAllBotsForStake(c.stake)}
                  >
                    🗑️ Remove All Robots — {c.stake} Birr Room
                  </button>
                ))}
              </div>
            )}

            <h2 style={{ marginBottom: '16px' }}>🏷️ Robot Name Roster</h2>
            <div className="glass-panel" style={{ padding: '24px', maxWidth: '700px' }}>
              <form onSubmit={handleAddBotName} style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '20px' }}>
                <input
                  type="text"
                  placeholder="Add a display name (e.g. Abebe K.)"
                  className="input-field"
                  value={newBotName}
                  onChange={(e) => setNewBotName(e.target.value)}
                />
                <button type="submit" className="btn-primary">➕ Add</button>
              </form>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {botNames.map((n) => (
                  <div key={n._id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 12px', background: 'rgba(255,255,255,0.04)', borderRadius: '8px' }}>
                    <span>{n.name}</span>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      {n.active ? (
                        <span className="badge badge-success">Active</span>
                      ) : (
                        <span className="badge" style={{ background: 'rgba(255,255,255,0.1)' }}>Inactive</span>
                      )}
                      <button className="btn-ghost" onClick={() => handleToggleBotName(n._id, !n.active)}>
                        {n.active ? '⏸️ Deactivate' : '▶️ Activate'}
                      </button>
                      <button
                        className="btn-ghost"
                        style={{ border: '1px solid var(--rose)', color: 'var(--rose)' }}
                        onClick={() => handleDeleteBotName(n._id, n.name)}
                      >
                        🗑️
                      </button>
                    </div>
                  </div>
                ))}
                {botNames.length === 0 && (
                  <div style={{ textAlign: 'center', padding: '24px', color: 'var(--text-muted)' }}>
                    No names in the roster yet — add one above.
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 6c: BOT-ONLY ROOM PROFIT */}
        {activeTab === 'botProfit' && botProfitData && (
          <div>
            <p style={{ color: 'var(--text-secondary)', marginBottom: '20px', maxWidth: '700px' }}>
              Rounds where every single card belonged to a robot — no real player ever joined.
              This money still passes through the normal 20% commission cut, but since it's
              circulating entirely between admin-funded bot balances, it's broken out here
              separately so it's never confused with real player revenue.
            </p>

            <div className="kpi-grid" style={{ marginBottom: '28px' }}>
              <div className="glass-panel kpi-card">
                <div className="kpi-label">🎲 Today's Bot-Only Profit</div>
                <div className="kpi-value">{(botProfitData.today?.profit || 0).toLocaleString()} ETB</div>
                <div className="kpi-subtext">From {botProfitData.today?.gamesCount || 0} bot-only games today</div>
              </div>
              <div className="glass-panel kpi-card">
                <div className="kpi-label">🎲 All-Time Bot-Only Profit</div>
                <div className="kpi-value">{(botProfitData.summary?.totalProfit || 0).toLocaleString()} ETB</div>
                <div className="kpi-subtext">Across {botProfitData.summary?.gamesCount || 0} bot-only games total</div>
              </div>
            </div>

            <h2 style={{ marginBottom: '16px' }}>📊 Bot-Only Rounds (Newest First)</h2>
            <div className="glass-panel table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Date / Time</th>
                    <th>Game ID</th>
                    <th>Room Stake</th>
                    <th>Cards Sold</th>
                    <th>Revenue In</th>
                    <th>Payout Out</th>
                    <th>Profit</th>
                  </tr>
                </thead>
                <tbody>
                  {botProfitData.games.map((g) => (
                    <tr key={g._id}>
                      <td style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                        {new Date(g.startTime || Date.now()).toLocaleString()}
                      </td>
                      <td><code style={{ fontSize: '0.75rem' }}>{g._id.slice(-8)}</code></td>
                      <td><span className="badge badge-info">{g.stakePerCard} Birr</span></td>
                      <td>{g.cardsSold}</td>
                      <td><strong style={{ color: 'var(--accent-secondary)' }}>+{g.revenue} ETB</strong></td>
                      <td style={{ color: 'var(--rose)', fontWeight: 700 }}>-{g.payout} ETB</td>
                      <td>
                        <span className="badge badge-success" style={{ fontSize: '1rem', padding: '5px 10px' }}>
                          +{g.profit} ETB
                        </span>
                      </td>
                    </tr>
                  ))}
                  {(!botProfitData.games || botProfitData.games.length === 0) && (
                    <tr><td colSpan="7" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No bot-only rounds have finished yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* LEFT THE BOT: players who blocked it or deleted their Telegram account */}
        {activeTab === 'leftPlayers' && leftData && (
          <div>
            <div className="kpi-grid">
              {[['Left today', leftData.summary.today], ['Left in the last 7 days', leftData.summary.week], ['All players who left', leftData.summary.all]].map(([label, value]) => (
                <div className="glass-panel kpi-card" key={label}>
                  <div className="kpi-label">{label}</div>
                  <div className="kpi-value">{value}</div>
                </div>
              ))}
            </div>
            <p style={{ color: 'var(--text-secondary)', margin: '16px 0' }}>
              Players appear here the moment they block the bot, and disappear if they come back. A deleted Telegram account is only noticed at your next broadcast.
            </p>

            <form style={{ display: 'flex', gap: '12px', marginBottom: '16px' }} onSubmit={(e) => { e.preventDefault(); if (leftPage === 1) loadTabData('leftPlayers'); else setLeftPage(1); }}>
              <input
                type="text"
                placeholder="Search by Username or Phone..."
                className="input-field"
                value={leftSearch}
                onChange={(e) => setLeftSearch(e.target.value)}
              />
              <button className="btn-primary" type="submit">Search</button>
            </form>

            <div className="bot-filter-row" style={{ alignItems: 'center' }}>
              {[['all', 'All'], ['real', '💰 Had deposited'], ['none', 'Never deposited']].map(([key, label]) => (
                <button
                  key={key}
                  className={`bot-filter-chip ${leftFilter === key ? 'active' : ''}`}
                  onClick={() => { setLeftSelected([]); setLeftPage(1); setLeftFilter(key); }}
                >
                  {label}
                  {leftFilter === key && <span className="bot-filter-count">{leftData.total}</span>}
                </button>
              ))}
            </div>

            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', margin: '12px 0' }}>
              <label style={{ display: 'flex', gap: '8px', alignItems: 'center', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={leftData.players.length > 0 && leftSelected.length === leftData.players.length}
                  onChange={(e) => setLeftSelected(e.target.checked ? leftData.players.map(p => p.telegramId) : [])}
                />
                Select everyone on this page
              </label>
              <button
                className="btn-danger"
                disabled={leftDeleting || leftSelected.length === 0}
                onClick={() => handleDeleteLeftSelected(leftData.players.filter(p => leftSelected.includes(p.telegramId)))}
              >
                🗑️ Delete selected ({leftSelected.length})
              </button>
              <button className="btn-danger" disabled={leftDeleting || leftData.total === 0} onClick={handleDeleteLeftAll}>
                {leftDeleting ? 'Deleting…' : `🗑️ Delete all in this list (${leftData.total})`}
              </button>
            </div>

            <div className="glass-panel table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Select</th>
                    <th>Username / Name</th>
                    <th>Phone Number</th>
                    <th>Balance</th>
                    <th>Real Deposits</th>
                    <th>Left On</th>
                    <th>Delete</th>
                  </tr>
                </thead>
                <tbody>
                  {leftData.players.map((p) => (
                    <tr key={p.telegramId}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Select ${p.username || p.telegramId}`}
                          checked={leftSelected.includes(p.telegramId)}
                          onChange={(e) => setLeftSelected(prev => (e.target.checked ? [...prev, p.telegramId] : prev.filter(id => id !== p.telegramId)))}
                        />
                      </td>
                      <td>
                        <strong>{p.username || 'Unknown'}</strong>{p.isAgent && ' 💼'}
                        <div style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>{p.telegramId}</div>
                      </td>
                      <td>{p.phoneNumber || <span style={{ color: 'var(--text-muted)' }}>Not shared</span>}</td>
                      <td>
                        {p.balance || 0} ETB
                        {p.agentBalance > 0 && <div style={{ fontSize: '0.8rem' }}>+ {p.agentBalance} ETB agent</div>}
                      </td>
                      <td>
                        {p.totalDeposited > 0
                          ? <strong style={{ color: 'var(--emerald)' }}>{p.totalDeposited} ETB</strong>
                          : <span style={{ color: 'var(--text-muted)' }}>None</span>}
                      </td>
                      <td>{p.botBlockedAt ? new Date(p.botBlockedAt).toLocaleString() : <span style={{ color: 'var(--text-muted)' }}>Date unknown</span>}</td>
                      <td>
                        <button className="btn-danger" disabled={leftDeleting} style={{ padding: '8px 10px' }} title="Delete this player" aria-label={`Delete ${p.username || p.telegramId}`} onClick={() => handleDeleteLeftSelected([p])}>🗑️</button>
                      </td>
                    </tr>
                  ))}
                  {leftData.players.length === 0 && (
                    <tr><td colSpan="7" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No players in this list.</td></tr>
                  )}
                </tbody>
              </table>
            </div>

            {leftData.total > leftData.limit && (
              <div style={{ display: 'flex', gap: '12px', alignItems: 'center', justifyContent: 'center', marginTop: '16px' }}>
                <button className="btn-ghost" disabled={leftPage <= 1} onClick={() => { setLeftSelected([]); setLeftPage(leftPage - 1); }}>← Previous</button>
                <span>Page {leftPage} of {Math.ceil(leftData.total / leftData.limit)}</span>
                <button className="btn-ghost" disabled={leftPage >= Math.ceil(leftData.total / leftData.limit)} onClick={() => { setLeftSelected([]); setLeftPage(leftPage + 1); }}>Next →</button>
              </div>
            )}
          </div>
        )}

        {/* TAB 6d: AGENTS & AFFILIATES */}
        {activeTab === 'agents' && (
          <div>
            <p style={{ color: 'var(--text-secondary)', marginBottom: '16px' }}>
              Agents earn a fixed amount for every card their invited players buy, each round: 1 birr in the 10 and 30 birr rooms, 0.50 birr in the 5 birr room. It is paid from the house cut.
              Agent withdrawals appear in the Withdrawals Queue with a 💼 Agent label.
            </p>
            <div className="glass-panel table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Agent (ID)</th>
                    <th>Status</th>
                    <th>Invited Players</th>
                    <th>Agent Balance</th>
                    <th>Lifetime Commission</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {agents.map((a) => (
                    <tr key={a.telegramId}>
                      <td>
                        <strong>{a.username || 'Unknown'}</strong>
                        <br/><code style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{a.telegramId}</code>
                      </td>
                      <td>
                        {a.isAgent
                          ? <span className="badge badge-success">Active</span>
                          : <span className="badge" style={{ background: 'rgba(255,255,255,0.1)', color: 'var(--text-secondary)' }}>Revoked</span>}
                      </td>
                      <td>{a.inviteeCount}</td>
                      <td><strong style={{ color: 'var(--emerald)' }}>{a.agentBalance} ETB</strong></td>
                      <td>{a.lifetimeCommission} ETB</td>
                      <td>
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <button className="btn-ghost" onClick={() => handleAgentAdjust(a)}>± Adjust</button>
                          {a.isAgent && <button className="btn-danger" onClick={() => handleAgentRevoke(a)}>Revoke</button>}
                        </div>
                      </td>
                    </tr>
                  ))}
                  {agents.length === 0 && (
                    <tr><td colSpan="6" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No agents yet. Players join through the agent bot.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* LUDO */}
        {activeTab === 'ludo' && ludoData && ludoDraft && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '24px', maxWidth: '900px' }}>
            <div className="kpi-grid">
              <div className="glass-card kpi-card">
                <div className="kpi-label">Commission today</div>
                <div className="kpi-value" style={{ color: 'var(--emerald)' }}>{ludoData.today.commission} ETB</div>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>{ludoData.today.games} games</div>
              </div>
              <div className="glass-card kpi-card">
                <div className="kpi-label">Commission all time</div>
                <div className="kpi-value">{ludoData.total.commission} ETB</div>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>{ludoData.total.games} games</div>
              </div>
              <div className="glass-card kpi-card">
                <div className="kpi-label">Tables now</div>
                <div className="kpi-value">{ludoData.live.filter(t => t.status === 'playing').length} playing</div>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>{ludoData.live.filter(t => t.status === 'waiting').length} waiting for players</div>
              </div>
            </div>

            <div className="glass-panel" style={{ padding: '28px' }}>
              <h2 style={{ marginBottom: '8px' }}>
                🎲 Ludo{' '}
                <span style={{ fontSize: '0.9rem', color: ludoData.settings.enabled ? 'var(--emerald)' : 'var(--text-secondary)' }}>
                  {ludoData.settings.enabled ? '● Open to players' : '○ Closed'}
                </span>
              </h2>
              <p style={{ color: 'var(--text-secondary)', marginBottom: '18px', fontSize: '0.9rem' }}>
                Quick Ludo with 2- or 4-player tables: the first player with 2 tokens home wins the pot minus your commission.
                Players pick one of the stakes below and are matched with others who picked the same stake and table size.
                A table that doesn't fill in 3 minutes is cancelled and refunded. Leaving a started game, or missing 3 turns in
                a row, loses the stake. Closing Ludo stops new tables; games already running finish normally.
              </p>
              <form onSubmit={handleSaveLudo} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontWeight: 600 }}>
                  <input type="checkbox" checked={ludoDraft.enabled}
                    onChange={(e) => setLudoDraft({ ...ludoDraft, enabled: e.target.checked })} />
                  Ludo open to players
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '12px' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                    Stakes (birr, comma separated)
                    <input className="input-field" value={ludoDraft.stakes}
                      onChange={(e) => setLudoDraft({ ...ludoDraft, stakes: e.target.value })} />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                    Commission (% of the pot)
                    <input type="number" className="input-field" min="0" max="50" step="1" value={ludoDraft.commissionPercent}
                      onChange={(e) => setLudoDraft({ ...ludoDraft, commissionPercent: e.target.value })} />
                  </label>
                </div>
                <div><button type="submit" className="btn-primary">💾 Save Ludo</button></div>
                {ludoStatus && <div style={{ fontSize: '0.9rem' }}>{ludoStatus}</div>}
              </form>
            </div>

            {ludoData.live.length > 0 && (
              <div className="glass-panel table-container">
                <h3 style={{ padding: '16px 16px 0' }}>Tables now</h3>
                <table className="data-table">
                  <thead><tr><th>Stake</th><th>Size</th><th>Status</th><th>Players</th><th>Moves</th></tr></thead>
                  <tbody>
                    {ludoData.live.map(t => (
                      <tr key={t.id}>
                        <td>{t.stake} ETB</td>
                        <td>{t.size} players</td>
                        <td>{t.status === 'playing' ? '🟢 Playing' : '🟡 Waiting'}</td>
                        <td>{t.players.join(', ')}</td>
                        <td>{t.moves}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="glass-panel table-container">
              <h3 style={{ padding: '16px 16px 0' }}>Recent games</h3>
              <table className="data-table">
                <thead><tr><th>Finished</th><th>Stake</th><th>Size</th><th>Pot</th><th>Commission</th><th>Winner</th><th>Prize</th><th>How</th></tr></thead>
                <tbody>
                  {ludoData.recent.map(g => (
                    <tr key={g.id}>
                      <td>{g.finishedAt ? new Date(g.finishedAt).toLocaleString() : '—'}</td>
                      <td>{g.stake} ETB</td>
                      <td>{g.size}</td>
                      <td>{g.pot} ETB</td>
                      <td style={{ color: 'var(--emerald)' }}>{g.commission} ETB</td>
                      <td>{g.winner}</td>
                      <td>{g.prize} ETB</td>
                      <td>{g.endReason === 'tokens' ? '2 tokens home' : g.endReason === 'last-player' ? 'Others left' : g.endReason}</td>
                    </tr>
                  ))}
                  {ludoData.recent.length === 0 && (
                    <tr><td colSpan="8" style={{ textAlign: 'center', padding: '20px', color: 'var(--text-muted)' }}>No Ludo games yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* REWARDS: daily streak + weekly cashback */}
        {activeTab === 'rewards' && rewardsData && streakDraft && cashbackDraft && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '24px', maxWidth: '760px' }}>
            {rewardsStatus && <div className="glass-panel" style={{ padding: '12px 16px' }}>{rewardsStatus}</div>}

            {/* Spin the wheel */}
            {wheelData && wheelDraft && (() => {
              const totalWeight = wheelDraft.prizes.reduce((s, p) => s + (Number(p.weight) || 0), 0);
              const perSpin = totalWeight > 0
                ? wheelDraft.prizes.reduce((s, p) => s + (Number(p.amount) || 0) * (Number(p.weight) || 0), 0) / totalWeight
                : 0;
              const budget = Number(wheelDraft.budget) || 0;
              const estimate = perSpin * wheelData.depositors;
              return (
                <div className="glass-panel" style={{ padding: '28px' }}>
                  <h2 style={{ marginBottom: '8px' }}>
                    🎡 Spin the Wheel{' '}
                    <span style={{ fontSize: '0.9rem', color: wheelData.settings.enabled ? 'var(--emerald)' : 'var(--text-secondary)' }}>
                      {wheelData.settings.enabled ? '● On' : '○ Off'}
                    </span>
                  </h2>
                  <p style={{ color: 'var(--text-secondary)', marginBottom: '18px', fontSize: '0.9rem' }}>
                    While it's on, every real depositor sees a wheel on the room list and can spin it <strong>once</strong>.
                    Switching it on again starts a new round (everyone can spin once more). Prizes are
                    <strong> real, withdrawable money</strong>. Switching it on messages all real depositors.
                    It switches itself off when the budget can't pay any money prize any more.
                  </p>
                  {wheelData.settings.enabled && (
                    <div style={{ fontSize: '0.9rem', marginBottom: '14px' }}>
                      This round: <strong>{wheelData.spins}</strong> spins, <strong>{wheelData.winners}</strong> won money,
                      paid <strong>{wheelData.settings.paid} ETB</strong>
                      {wheelData.remaining !== null && <> · <strong>{wheelData.remaining} ETB</strong> budget left</>}
                    </div>
                  )}
                  <form onSubmit={handleSaveWheel} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontWeight: 600 }}>
                      <input type="checkbox" checked={wheelDraft.enabled}
                        onChange={(e) => setWheelDraft({ ...wheelDraft, enabled: e.target.checked })} />
                      Wheel on
                    </label>

                    <table className="data-table">
                      <thead>
                        <tr><th>Slice</th><th>Label on wheel</th><th>Prize (birr)</th><th>Chance (weight)</th><th>%</th><th></th></tr>
                      </thead>
                      <tbody>
                        {wheelDraft.prizes.map((p, i) => (
                          <tr key={i}>
                            <td>{i + 1}</td>
                            <td><input className="input-field" maxLength="20" value={p.label} onChange={(e) => updateWheelPrize(i, 'label', e.target.value)} /></td>
                            <td><input type="number" className="input-field" min="0" max="1000" step="1" value={p.amount} onChange={(e) => updateWheelPrize(i, 'amount', e.target.value)} /></td>
                            <td><input type="number" className="input-field" min="0.1" step="0.1" value={p.weight} onChange={(e) => updateWheelPrize(i, 'weight', e.target.value)} /></td>
                            <td>{totalWeight > 0 ? ((Number(p.weight) || 0) / totalWeight * 100).toFixed(1) : 0}%</td>
                            <td>
                              <button type="button" className="btn-ghost" disabled={wheelDraft.prizes.length <= 2}
                                onClick={() => setWheelDraft(prev => ({ ...prev, prizes: prev.prizes.filter((_, j) => j !== i) }))}>✕</button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div>
                      <button type="button" className="btn-ghost" disabled={wheelDraft.prizes.length >= 12}
                        onClick={() => setWheelDraft(prev => ({ ...prev, prizes: [...prev.prizes, { label: '5 ብር', amount: '5', weight: '5' }] }))}>
                        ➕ Add slice
                      </button>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: '12px' }}>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                        Budget per round (birr, 0 = no limit)
                        <input type="number" className="input-field" min="0" step="1" value={wheelDraft.budget}
                          onChange={(e) => setWheelDraft({ ...wheelDraft, budget: e.target.value })} />
                      </label>
                    </div>
                    <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                      Average prize per spin: <strong>{perSpin.toFixed(2)} birr</strong> ·
                      if all {wheelData.depositors} real depositors spin: about <strong>{Math.round(estimate)} birr</strong>
                      {budget > 0 && <> (at most the {budget} birr budget)</>}
                    </div>

                    <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                      Message to real depositors when it's switched on — {'{max}'} becomes the biggest prize
                      <textarea className="input-field" rows="3" maxLength="3000" value={wheelDraft.message}
                        onChange={(e) => setWheelDraft({ ...wheelDraft, message: e.target.value })} />
                    </label>
                    <div><button type="submit" className="btn-primary">💾 Save Wheel</button></div>
                  </form>
                </div>
              );
            })()}

            {/* Daily streak */}
            <div className="glass-panel" style={{ padding: '28px' }}>
              <h2 style={{ marginBottom: '8px' }}>
                🔥 Daily Streak{' '}
                <span style={{ fontSize: '0.9rem', color: rewardsData.settings.streak.enabled ? 'var(--emerald)' : 'var(--text-secondary)' }}>
                  {rewardsData.settings.streak.enabled ? '● On' : '○ Off'}
                </span>
              </h2>
              <p style={{ color: 'var(--text-secondary)', marginBottom: '18px', fontSize: '0.9rem' }}>
                Real depositors get a <strong>bonus</strong> reward (playable, not withdrawable) automatically the first time
                they play a round each day (Ethiopia time), with a Telegram message. Playing the next day moves them to the
                next day's reward; after day 7 it starts again at day 1. Missing a day resets to day 1.
                Day 7 gets a special "🏆 7 days" message.
              </p>
              <form onSubmit={handleSaveStreak} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontWeight: 600 }}>
                  <input type="checkbox" checked={streakDraft.enabled}
                    onChange={(e) => setStreakDraft({ ...streakDraft, enabled: e.target.checked })} />
                  Daily streak on
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(90px, 1fr))', gap: '10px' }}>
                  {streakDraft.amounts.map((a, i) => (
                    <label key={i} style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                      <span>Day {i + 1}{i === 6 ? ' 🏆' : ''}</span>
                      <input type="number" className="input-field" min="0" max="1000" step="1" value={a}
                        onChange={(e) => {
                          const amounts = [...streakDraft.amounts];
                          amounts[i] = e.target.value;
                          setStreakDraft({ ...streakDraft, amounts });
                        }} />
                    </label>
                  ))}
                </div>
                <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                  Birr of bonus per day · a full 7-day streak pays {streakDraft.amounts.reduce((s, a) => s + (Number(a) || 0), 0)} birr ·
                  rewarded today: <strong>{rewardsData.streak.rewardedToday}</strong> · on a streak now: <strong>{rewardsData.streak.onStreak}</strong>
                </div>
                <div><button type="submit" className="btn-primary">💾 Save Daily Streak</button></div>
              </form>
            </div>

            {/* Weekly cashback */}
            <div className="glass-panel" style={{ padding: '28px' }}>
              <h2 style={{ marginBottom: '8px' }}>
                💸 Weekly Cashback{' '}
                <span style={{ fontSize: '0.9rem', color: rewardsData.settings.cashback.enabled ? 'var(--emerald)' : 'var(--text-secondary)' }}>
                  {rewardsData.settings.cashback.enabled ? '● On' : '○ Off'}
                </span>
              </h2>
              <p style={{ color: 'var(--text-secondary)', marginBottom: '18px', fontSize: '0.9rem' }}>
                Every week at the day and hour below (Ethiopia time), each real depositor gets back the percent of their
                <strong> real-money loss</strong> over the 7 days before (real money spent on cards minus what they won), as
                <strong> real, withdrawable money</strong>, with a Telegram message. Switching it on (or changing the day/hour)
                only pays from the next payout time.
              </p>
              <form onSubmit={handleSaveCashback} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontWeight: 600 }}>
                  <input type="checkbox" checked={cashbackDraft.enabled}
                    onChange={(e) => setCashbackDraft({ ...cashbackDraft, enabled: e.target.checked })} />
                  Weekly cashback on
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: '12px' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                    Percent back (%)
                    <input type="number" className="input-field" min="0" max="50" step="0.5" value={cashbackDraft.percent}
                      onChange={(e) => setCashbackDraft({ ...cashbackDraft, percent: e.target.value })} />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                    Pay day
                    <select className="input-field" value={cashbackDraft.weekday}
                      onChange={(e) => setCashbackDraft({ ...cashbackDraft, weekday: e.target.value })}>
                      {rewardsData.weekdays.map((d, i) => <option key={d} value={i}>{d}</option>)}
                    </select>
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                    Pay hour (Ethiopia time)
                    <select className="input-field" value={cashbackDraft.hour}
                      onChange={(e) => setCashbackDraft({ ...cashbackDraft, hour: e.target.value })}>
                      {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}:00</option>)}
                    </select>
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                    Minimum weekly loss (birr)
                    <input type="number" className="input-field" min="0" step="1" value={cashbackDraft.minLoss}
                      onChange={(e) => setCashbackDraft({ ...cashbackDraft, minLoss: e.target.value })} />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                    Max cashback per player (0 = no max)
                    <input type="number" className="input-field" min="0" step="1" value={cashbackDraft.maxCashback}
                      onChange={(e) => setCashbackDraft({ ...cashbackDraft, maxCashback: e.target.value })} />
                  </label>
                </div>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.85rem' }}>
                  Message to players — {'{amount}'}, {'{percent}'} and {'{loss}'} are filled in
                  <textarea className="input-field" rows="4" maxLength="3000" value={cashbackDraft.message}
                    onChange={(e) => setCashbackDraft({ ...cashbackDraft, message: e.target.value })} />
                </label>
                <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                  Next payout: <strong>{rewardsData.settings.cashback.enabled ? fmtEthiopia(rewardsData.cashback.nextPayAt) : 'off'}</strong>
                  {' '}for {rewardsData.cashback.nextPeriod.start} – {rewardsData.cashback.nextPeriod.end} ·
                  this week so far (at the saved settings): <strong>{rewardsData.cashback.soFar.players}</strong> players,
                  <strong> {rewardsData.cashback.soFar.total} birr</strong>
                </div>
                <div><button type="submit" className="btn-primary">💾 Save Weekly Cashback</button></div>
              </form>

              {rewardsData.cashback.runs.length > 0 && (
                <div className="table-container" style={{ marginTop: '20px' }}>
                  <table className="data-table">
                    <thead>
                      <tr><th>Week</th><th>Percent</th><th>Players paid</th><th>Total paid</th><th>Paid at</th></tr>
                    </thead>
                    <tbody>
                      {rewardsData.cashback.runs.map(r => (
                        <tr key={r.periodEnd}>
                          <td>{r.periodStart} – {r.periodEnd}</td>
                          <td>{r.percent}%</td>
                          <td>{r.players}</td>
                          <td>{r.total} ETB</td>
                          <td>{r.finishedAt ? fmtEthiopia(r.finishedAt) : '⏳ paying…'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 7: TELEGRAM BROADCASTER */}
        {activeTab === 'promotion' && promoDraft && (
          <div className="glass-panel" style={{ padding: '32px', maxWidth: '700px' }}>
            <h2 style={{ marginBottom: '8px' }}>
              🎁 Deposit Bonus Promotion{' '}
              <span style={{ fontSize: '0.9rem', color: promoActive ? 'var(--emerald)' : 'var(--text-secondary)' }}>
                {promoActive ? '● Running now' : '○ Not running'}
              </span>
            </h2>
            <p style={{ color: 'var(--text-secondary)', marginBottom: '24px' }}>
              While the promotion is running, players see the banner on the stake selection screen, and a deposit
              (Telebirr/CBE auto-deposits and deposits you claim for a player) gets the bonus added on top as
              <strong> real, withdrawable money</strong>. Each player gets the bonus <strong>once per promotion</strong>:
              their later deposits get no bonus until a new promotion. Switching the promotion on after it was off
              (or after its end date passed) starts a new one; editing a running promotion doesn't.
              Leave the dates empty to run it until you switch it off.
            </p>
            <form onSubmit={handleSavePromotion} style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={promoDraft.enabled}
                  onChange={(e) => handlePromoChange('enabled', e.target.checked)}
                />
                Promotion switched on
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                Banner text (shown to players, Amharic)
                <textarea
                  className="input-field"
                  rows="2"
                  maxLength={200}
                  placeholder="Example: 🎁 ዛሬ ብቻ! በሚያስገቡት ገንዘብ ላይ 20% ቦነስ ያግኙ!"
                  value={promoDraft.bannerText}
                  onChange={(e) => handlePromoChange('bannerText', e.target.value)}
                />
              </label>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                Banner style
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  {PROMO_STYLES.map(s => (
                    <button
                      key={s.id}
                      type="button"
                      className={promoDraft.bannerStyle === s.id ? 'btn-primary' : 'btn-ghost'}
                      style={{ padding: '8px 14px' }}
                      aria-pressed={promoDraft.bannerStyle === s.id}
                      onClick={() => handlePromoChange('bannerStyle', s.id)}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
                {/* The mini app's own banner component, at phone width */}
                <div style={{ maxWidth: '400px', marginTop: '6px' }}>
                  <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '6px' }}>
                    Preview — what players see in the mini app:
                  </div>
                  <PromoBanner
                    promotion={{
                      bannerText: promoDraft.bannerText || 'ዛሬ ብቻ! በሚያስገቡት ገንዘብ ላይ ቦነስ ያግኙ!',
                      bannerStyle: promoDraft.bannerStyle,
                      depositBonusPercent: promoDraft.depositBonusPercent,
                      maxBonusPerDeposit: promoDraft.maxBonusPerDeposit,
                      endsAt: promoDraft.endsAt ? new Date(promoDraft.endsAt).toISOString() : null
                    }}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  Deposit bonus (%)
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="0.5"
                    className="input-field"
                    style={{ width: '140px' }}
                    value={promoDraft.depositBonusPercent}
                    onChange={(e) => handlePromoChange('depositBonusPercent', e.target.value)}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  Max bonus per deposit (ETB, 0 = no max)
                  <input
                    type="number"
                    min="0"
                    className="input-field"
                    style={{ width: '200px' }}
                    value={promoDraft.maxBonusPerDeposit}
                    onChange={(e) => handlePromoChange('maxBonusPerDeposit', e.target.value)}
                  />
                </label>
              </div>

              <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  Starts (optional)
                  <input
                    type="datetime-local"
                    className="input-field"
                    value={promoDraft.startsAt}
                    onChange={(e) => handlePromoChange('startsAt', e.target.value)}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  Ends (optional)
                  <input
                    type="datetime-local"
                    className="input-field"
                    value={promoDraft.endsAt}
                    onChange={(e) => handlePromoChange('endsAt', e.target.value)}
                  />
                </label>
              </div>

              {Number(promoDraft.depositBonusPercent) > 0 && (
                <div style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
                  Example: a 500 ETB deposit gets{' '}
                  <strong>
                    {Math.min(
                      500 * Number(promoDraft.depositBonusPercent) / 100,
                      Number(promoDraft.maxBonusPerDeposit) > 0 ? Number(promoDraft.maxBonusPerDeposit) : Infinity
                    )} ETB
                  </strong>{' '}
                  bonus.
                </div>
              )}

              <button type="submit" className="btn-primary" style={{ padding: '14px', fontSize: '1.1rem' }}>
                💾 Save Promotion
              </button>
            </form>
          </div>
        )}

        {activeTab === 'broadcast' && (
          <div className="glass-panel" style={{ padding: '32px', maxWidth: '700px' }}>
            <h2 style={{ marginBottom: '8px' }}>📣 Broadcast Announcement to All Telegram Players</h2>
            <p style={{ color: 'var(--text-secondary)', marginBottom: '24px' }}>
              Type your promotional message or jackpot alert below. Upon sending, our Telegram bot will instantly broadcast this announcement to every registered user's chat.
            </p>
            <form onSubmit={handleBroadcast} style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
              <textarea
                className="input-field"
                rows="6"
                placeholder="Example: 🎉 ዛሬ አርብ ልዩ የ 100 ብር ቢንጎ ውድድር አዘጋጅተናል! ገብተው ይሸለሙ 🍀 /play"
                value={broadcastMsg}
                onChange={(e) => setBroadcastMsg(e.target.value)}
                required={!broadcastImage}
              />
              {broadcastImage && (
                <div style={{ fontSize: '0.8rem', marginTop: '-12px', color: broadcastMsg.trim().length > BROADCAST_CAPTION_MAX ? 'var(--rose)' : 'var(--text-muted)' }}>
                  {broadcastMsg.trim().length} / {BROADCAST_CAPTION_MAX} characters (Telegram's limit for text with an image)
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                <input
                  ref={broadcastImageInput}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={handleBroadcastImage}
                  style={{ display: 'none' }}
                />
                <button type="button" className="btn-ghost" onClick={() => broadcastImageInput.current && broadcastImageInput.current.click()}>
                  🖼️ {broadcastImage ? 'Change Image' : 'Upload Image'}
                </button>
                {broadcastImage ? (
                  <button type="button" className="btn-ghost" style={{ color: 'var(--rose)' }} onClick={clearBroadcastImage}>
                    ✕ Remove Image
                  </button>
                ) : (
                  <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Optional — JPG, PNG or WebP, up to {BROADCAST_IMAGE_MAX_MB} MB</span>
                )}
              </div>
              {broadcastImage && (
                <div>
                  <img
                    src={broadcastImage.dataUrl}
                    alt="Broadcast image preview"
                    style={{ maxWidth: '100%', maxHeight: '260px', borderRadius: '12px', border: '1px solid rgba(255,255,255,0.15)', display: 'block' }}
                  />
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '6px' }}>{broadcastImage.name}</div>
                </div>
              )}

              <button type="submit" className="btn-primary" style={{ padding: '14px', fontSize: '1.1rem' }}>
                🚀 Broadcast via Telegram Bot Now
              </button>
            </form>
            {broadcastStatus && (
              <div style={{ marginTop: '20px', padding: '16px', borderRadius: '12px', background: 'rgba(0,0,0,0.4)', fontWeight: 600 }}>
                {broadcastStatus}
              </div>
            )}
          </div>
        )}
        {activeTab === 'rigSettings' && (
          <div className="glass-panel" style={{ padding: '32px', maxWidth: '750px' }}>
            <h2 style={{ marginBottom: '8px' }}>🎯 Rig Settings — Call Count Ranges</h2>
            <p style={{ color: 'var(--text-secondary)', marginBottom: '24px' }}>
              Set how many numbers are called per round for each room. Changes take effect on the next round — no restart needed.
            </p>

            {!rigSettings && (
              <button className="btn-primary" onClick={() => loadTabData('rigSettings')}>Load Settings</button>
            )}

            {rigSettings && Object.entries(rigDrafts).sort((a,b)=>a[0]-b[0]).map(([stake, draft]) => {
              const stakeNum = Number(stake);
              const totalRareWeight = draft.rareValues.reduce((s,rv)=>s+(Number(rv.weight)||0),0);
              const commonWeight = 100 - totalRareWeight;

              const updateDraft = (key, val) => setRigDrafts(prev => ({
                ...prev,
                [stake]: { ...prev[stake], [key]: val }
              }));

              const updateRare = (idx, key, val) => {
                const updated = draft.rareValues.map((rv,i) => i===idx ? {...rv,[key]:val} : rv);
                updateDraft('rareValues', updated);
              };

              const addRare = () => updateDraft('rareValues', [...draft.rareValues, { calls: '', weight: '' }]);
              const removeRare = (idx) => updateDraft('rareValues', draft.rareValues.filter((_,i)=>i!==idx));

              const handleSave = async (e) => {
                e.preventDefault();
                setRigStatus('⏳ Saving...');
                try {
                  await apiFetch(`/rig-settings/${stake}`, {
                    method: 'POST',
                    body: JSON.stringify({
                      commonMin: Number(draft.commonMin),
                      commonMax: Number(draft.commonMax),
                      rareValues: draft.rareValues.map(rv=>({ calls: Number(rv.calls), weight: Number(rv.weight) }))
                    })
                  });
                  setRigStatus(`✅ ${stake} birr room saved.`);
                  setTimeout(() => setRigStatus(''), 3000);
                } catch (err) {
                  setRigStatus(`❌ ${err.message}`);
                }
              };

              return (
                <form key={stake} onSubmit={handleSave} style={{ marginBottom: '32px', paddingBottom: '24px', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
                  <h3 style={{ marginBottom: '14px' }}>{stake} ብር Room ({stakeNum===30?'2 lines':'1 line'})</h3>

                  <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', marginBottom: '14px' }}>
                    <label style={{ display:'flex', flexDirection:'column', gap:'6px' }}>
                      Common Min Calls
                      <input type="number" min="1" className="input-field" style={{ width: '130px' }}
                        value={draft.commonMin} onChange={e=>updateDraft('commonMin',e.target.value)} />
                    </label>
                    <label style={{ display:'flex', flexDirection:'column', gap:'6px' }}>
                      Common Max Calls
                      <input type="number" min="1" className="input-field" style={{ width: '130px' }}
                        value={draft.commonMax} onChange={e=>updateDraft('commonMax',e.target.value)} />
                    </label>
                    <div style={{ display:'flex', flexDirection:'column', gap:'6px', justifyContent:'flex-end' }}>
                      <span style={{ color:'var(--text-secondary)', fontSize:'0.85rem' }}>Common weight</span>
                      <span style={{ fontWeight:700, color: commonWeight<0?'var(--red)':'var(--emerald)' }}>{commonWeight}%</span>
                    </div>
                  </div>

                  <div style={{ marginBottom: '10px', color:'var(--text-secondary)', fontSize:'0.9rem' }}>
                    Rare values <span style={{ opacity:0.6 }}>(optional — specific call counts that appear occasionally)</span>
                  </div>
                  {draft.rareValues.map((rv,idx)=>(
                    <div key={idx} style={{ display:'flex', gap:'10px', alignItems:'center', marginBottom:'8px' }}>
                      <input type="number" min="1" placeholder="Calls" className="input-field" style={{ width:'100px' }}
                        value={rv.calls} onChange={e=>updateRare(idx,'calls',e.target.value)} />
                      <input type="number" min="0" max="99" placeholder="Weight %" className="input-field" style={{ width:'110px' }}
                        value={rv.weight} onChange={e=>updateRare(idx,'weight',e.target.value)} />
                      <span style={{ color:'var(--text-muted)', fontSize:'0.85rem' }}>%</span>
                      <button type="button" className="btn-ghost" style={{ padding:'6px 10px' }} onClick={()=>removeRare(idx)}>✕</button>
                    </div>
                  ))}
                  <button type="button" className="btn-ghost" style={{ marginBottom:'14px', fontSize:'0.85rem' }} onClick={addRare}>
                    + Add rare value
                  </button>

                  {totalRareWeight >= 100 && (
                    <div style={{ color:'var(--red)', marginBottom:'10px', fontSize:'0.9rem' }}>
                      ⚠️ Total rare weight is {totalRareWeight}% — must be less than 100%.
                    </div>
                  )}

                  <div>
                    <button type="submit" className="btn-primary" disabled={totalRareWeight>=100}>
                      💾 Save {stake} birr settings
                    </button>
                  </div>
                </form>
              );
            })}

            {rigStatus && (
              <div style={{ marginTop:'16px', padding:'12px 16px', borderRadius:'10px', background:'rgba(0,0,0,0.3)', fontWeight:600 }}>
                {rigStatus}
              </div>
            )}
          </div>
        )}

      </main>

      {/* BALANCE ADJUSTMENT MODAL */}
      {modalOpen && selectedUser && (
        <div className="modal-overlay" onClick={(e) => e.target.className === 'modal-overlay' && setModalOpen(false)}>
          <div className="glass-panel modal-content">
            <h3>⚖️ Modify Wallet Balance</h3>
            <div style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
              Player: <strong style={{ color: 'var(--text-primary)' }}>{selectedUser.username}</strong> ({selectedUser.telegramId})<br/>
              Current Wallet Balance: <strong style={{ color: 'var(--emerald)' }}>{selectedUser.balance} ETB</strong>
            </div>

            <form onSubmit={handleAdjustBalance} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '6px' }}>
                  Adjustment Amount (e.g. 50 to add, -20 to deduct):
                </label>
                <input
                  type="number"
                  placeholder="Enter amount change (e.g., 50 or -50)"
                  className="input-field"
                  value={adjustAmount}
                  onChange={(e) => setAdjustAmount(e.target.value)}
                  required
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '6px' }}>
                  Reason / Audit Note (optional, sent to player):
                </label>
                <input
                  type="text"
                  placeholder="e.g., Bonus reward / Payment correction"
                  className="input-field"
                  value={adjustReason}
                  onChange={(e) => setAdjustReason(e.target.value)}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '12px', marginTop: '8px' }}>
                <button type="button" className="btn-ghost" onClick={() => setModalOpen(false)}>Cancel</button>
                <button type="submit" className="btn-primary">Apply & Alert User via Bot 📱</button>
              </div>
            </form>
          </div>
        </div>
      )}
      <footer className="app-credit">
        <a
          className="app-credit-link"
          href="https://t.me/Abel751"
          target="_blank"
          rel="noopener noreferrer"
        >
          &copy; Made by <span className="app-credit-name">AbelZ</span>
        </a>
      </footer>
    </div>
  );
}
