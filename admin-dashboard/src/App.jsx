import React, { useState, useEffect } from 'react';
import './App.css';

const API_BASE = import.meta.env.VITE_API_URL || '/api/admin';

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
  const [withdrawals, setWithdrawals] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [gamesData, setGamesData] = useState({ activeRooms: [], recentFinished: [] });
  const [profitData, setProfitData] = useState(null);
  
  // Balance modal state
  const [selectedUser, setSelectedUser] = useState(null);
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [modalOpen, setModalOpen] = useState(false);

  // Broadcast state
  const [broadcastMsg, setBroadcastMsg] = useState('');
  const [broadcastStatus, setBroadcastStatus] = useState('');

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

  const loadTabData = async (tab) => {
    try {
      setLoading(true);
      setErrorMsg('');
      if (tab === 'overview') {
        const data = await apiFetch('/stats');
        setStats(data);
      } else if (tab === 'players') {
        const data = await apiFetch(`/users${searchQuery ? `?search=${searchQuery}` : ''}`);
        setUsers(data.users || (Array.isArray(data) ? data : []));
      } else if (tab === 'withdrawals') {
        const data = await apiFetch('/withdrawals');
        setWithdrawals(data.withdrawals || (Array.isArray(data) ? data : []));
      } else if (tab === 'deposits') {
        const data = await apiFetch('/transactions');
        setTransactions(data.txns || data.transactions || (Array.isArray(data) ? data : []));
      } else if (tab === 'rooms') {
        const data = await apiFetch('/games');
        setGamesData(data);
      } else if (tab === 'profit') {
        const data = await apiFetch('/profit-report');
        setProfitData(data);
      }
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setLoading(false);
    }
  };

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

  const handleClearBonus = async (user) => {
    const bonus = user.bonusBalance ?? 0;
    if (bonus <= 0) {
      alert(`${user.username || user.telegramId} has no bonus balance to clear.`);
      return;
    }
    if (!window.confirm(
      `Delete bonus wallet for ${user.username || user.telegramId}?\n\n` +
      `This will remove ${bonus} ETB from their balance.\n` +
      `Their balance will drop from ${user.balance} ETB → ${user.balance - bonus} ETB.\n\n` +
      `This cannot be undone.`
    )) return;

    try {
      const res = await apiFetch('/user/clear-bonus', {
        method: 'POST',
        body: JSON.stringify({ telegramId: user.telegramId })
      });
      loadTabData('players');
      alert(`✅ Cleared ${res.clearedAmount} ETB bonus for ${user.username || user.telegramId}. Player notified on Telegram.`);
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
  };

  // For historical adjustments made before real deposits were tracked
  // separately — raises totalDeposited (their withdrawal cap) without
  // touching balance, since balance was already credited back then.
  const handleMarkDeposited = async (user) => {
    const amount = prompt(
      `How much of ${user.username || user.telegramId}'s current balance (${user.balance} ETB) should count as a real, withdrawable deposit?\n\nThis does NOT change their balance — it only raises how much they're allowed to withdraw.`
    );
    if (amount === null) return; // cancelled
    const num = Number(amount);
    if (!amount || isNaN(num) || num <= 0) {
      alert('❌ Enter a valid positive amount.');
      return;
    }
    try {
      await apiFetch('/user/mark-deposited', {
        method: 'POST',
        body: JSON.stringify({ telegramId: user.telegramId, amount: num })
      });
      loadTabData('players');
      alert(`✅ Marked ${num} ETB as a real deposit for ${user.username || user.telegramId}.`);
    } catch (err) {
      alert(`❌ Error: ${err.message}`);
    }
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

  const handleDeleteTransaction = async (id) => {
    if (!window.confirm('Delete this deposit record permanently? This cannot be undone.')) return;
    try {
      await apiFetch(`/transactions/${id}`, { method: 'DELETE' });
      loadTabData('deposits');
    } catch (err) {
      alert(`❌ Error deleting transaction: ${err.message}`);
    }
  };

  const handleBroadcast = async (e) => {
    e.preventDefault();
    if (!broadcastMsg.trim()) return;
    try {
      setBroadcastStatus('⏳ Broadcasting to players...');
      const res = await apiFetch('/broadcast', {
        method: 'POST',
        body: JSON.stringify({ message: broadcastMsg })
      });
      setBroadcastStatus(`✅ Broadcast started successfully! Targeting ${res.totalTargeted || 'all'} Telegram active users.`);
      setBroadcastMsg('');
    } catch (err) {
      setBroadcastStatus(`❌ Broadcast failed: ${err.message}`);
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
          <div className={`nav-item ${activeTab === 'broadcast' ? 'active' : ''}`} onClick={() => handleNavClick('broadcast')}>
            <span className="nav-icon">📣</span> Telegram Broadcaster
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
              {activeTab === 'broadcast' && 'Community Telegram Broadcaster'}
            </h1>
            <span style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
              <span className="pulse-indicator"></span> Real-time Backend Sync Active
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
            <div style={{ display: 'flex', gap: '16px', marginBottom: '24px', maxWidth: '450px' }}>
              <input
                type="text"
                placeholder="Search by Username, Phone, or Telegram ID..."
                className="input-field"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && loadTabData('players')}
              />
              <button className="btn-primary" onClick={() => loadTabData('players')}>Search</button>
            </div>

            <div className="glass-panel table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Telegram ID</th>
                    <th>Username / Name</th>
                    <th>Phone Number</th>
                    <th>Total Balance</th>
                    <th>💵 Real Wallet</th>
                    <th>🎁 Bonus Balance</th>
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
                        <span className="badge badge-info" style={{ fontSize: '0.9rem' }} title="Withdrawable right now — backed by real deposits">
                          {(u.realWallet ?? 0)} ETB
                        </span>
                      </td>
                      <td>
                        {(u.bonusBalance ?? 0) > 0 ? (
                          <span className="badge badge-pending" style={{ fontSize: '0.9rem' }} title="Real spendable game money, but not withdrawable until they deposit more">
                            {u.bonusBalance} ETB
                          </span>
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>0 ETB</span>
                        )}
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
                          style={{ border: '1px solid var(--emerald)', color: 'var(--emerald)' }}
                          onClick={() => handleMarkDeposited(u)}
                          title="Retroactively count part of their existing balance as a real, withdrawable deposit — for adjustments made before this was tracked automatically"
                        >
                          ✅ Mark as Real Deposit
                        </button>
                        {(u.bonusBalance ?? 0) > 0 && (
                          <button
                            className="btn-ghost"
                            style={{ border: '1px solid var(--rose)', color: 'var(--rose)' }}
                            onClick={() => handleClearBonus(u)}
                            title="Remove bonus balance — deducts it from their total balance"
                          >
                            🗑️ Delete Bonus
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                  {users.length === 0 && (
                    <tr><td colSpan="8" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No players found matching your search.</td></tr>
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
                    <td><strong>{w.username}</strong> <br/><code style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{w.telegramId}</code></td>
                    <td><span style={{ fontSize: '1.2rem', fontWeight: 800, color: 'var(--rose)' }}>{w.amount} ETB</span></td>
                    <td><span className="badge badge-info">{w.method}</span></td>
                    <td><code style={{ fontSize: '1rem', background: 'rgba(0,0,0,0.4)', padding: '4px 8px', borderRadius: '6px' }}>{w.accountDetail}</code></td>
                    <td>
                      {w.status === 'pending' && <span className="badge badge-pending">⏳ Pending Review</span>}
                      {w.status === 'approved' && <span className="badge badge-success">✅ Approved</span>}
                      {w.status === 'rejected' && <span className="badge badge-danger">❌ Rejected</span>}
                      {w.status === 'cancelled' && <span className="badge" style={{ background: 'rgba(255,255,255,0.1)', color: 'var(--text-secondary)' }}>↩️ Cancelled by Player</span>}
                    </td>
                    <td style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{new Date(w.createdAt).toLocaleString()}</td>
                    <td>
                      {w.status === 'pending' ? (
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <button className="btn-success" onClick={() => handleWithdrawalAction(w._id, 'approve')}>✅ Approve & Send</button>
                          <button className="btn-danger" onClick={() => handleWithdrawalAction(w._id, 'reject')}>❌ Reject</button>
                        </div>
                      ) : w.status === 'cancelled' ? (
                        <span style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Player cancelled it themselves — no action needed</span>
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
                  <th>Claim Status</th>
                  <th>Claimed By (Telegram ID)</th>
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
                      {t.status === 'claimed' ? (
                        <span className="badge badge-success">✅ Claimed</span>
                      ) : (
                        <span className="badge badge-pending">⏳ Unclaimed</span>
                      )}
                    </td>
                    <td><code>{t.claimedBy || '—'}</code></td>
                    <td style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>{new Date(t.receivedAt).toLocaleString()}</td>
                    <td>
                      {t.status === 'unclaimed' && (
                        <button
                          className="btn-ghost"
                          style={{ border: '1px solid var(--rose)', color: 'var(--rose)', padding: '6px 12px', fontSize: '0.85rem' }}
                          onClick={() => handleDeleteTransaction(t._id)}
                        >
                          🗑️ Delete
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {transactions.length === 0 && (
                  <tr><td colSpan="7" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No deposit transactions received yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* TAB 5: LIVE BINGO ROOMS */}
        {activeTab === 'rooms' && gamesData && (
          <div>
            <h2 style={{ marginBottom: '16px' }}>🟢 Live Waiting Rooms Status</h2>
            <div className="kpi-grid" style={{ marginBottom: '36px' }}>
              {gamesData.activeRooms && gamesData.activeRooms.map((room) => (
                <div key={room._id} className="glass-card" style={{ padding: '20px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                    <span className="badge badge-info">{room.stakePerCard} Birr Room</span>
                    <span className="badge" style={{ background: 'rgba(255,255,255,0.1)' }}>{room.status.toUpperCase()}</span>
                  </div>
                  <div style={{ fontSize: '1.8rem', fontWeight: 800, margin: '8px 0' }}>
                    {room.cards ? room.cards.length : 0} Cards Sold
                  </div>
                  <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
                    Total Prize Pool: <strong style={{ color: 'var(--emerald)' }}>{room.totalStake} Birr</strong>
                  </div>
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.75rem', marginTop: '8px' }}>
                    Min 2 players required to start draw
                  </div>
                </div>
              ))}
            </div>

            <h2 style={{ marginBottom: '16px' }}>🏆 Recent Jackpot Winners</h2>
            <div className="glass-panel table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Game ID</th>
                    <th>Room Stake</th>
                    <th>Winner Name</th>
                    <th>Prize Payout</th>
                    <th>Date / Time</th>
                  </tr>
                </thead>
                <tbody>
                  {gamesData.recentFinished && gamesData.recentFinished.map((g) => {
                    const winner = g.winners && g.winners[0];
                    return (
                      <tr key={g._id}>
                        <td><code style={{ fontSize: '0.85rem' }}>{g._id}</code></td>
                        <td><strong>{g.stakePerCard} Birr Room</strong></td>
                        <td style={{ color: 'var(--accent-secondary)', fontWeight: 700 }}>{winner ? winner.name : 'Unknown'}</td>
                        <td><span className="badge badge-success">+{winner ? winner.amount : 0} ETB</span></td>
                        <td style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{new Date(g.startTime).toLocaleString()}</td>
                      </tr>
                    );
                  })}
                  {(!gamesData.recentFinished || gamesData.recentFinished.length === 0) && (
                    <tr><td colSpan="5" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No game winner history available yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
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
                    <tr><td colSpan="10" style={{ textAlign: 'center', padding: '32px', color: 'var(--text-muted)' }}>No finished games yet — profit will appear here after the first round completes.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 7: TELEGRAM BROADCASTER */}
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
                required
              />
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
    </div>
  );
}
