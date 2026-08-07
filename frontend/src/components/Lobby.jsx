export default function Lobby({ gameState, roomStake, onWatch, onPlay, onBack }) {
  if (!gameState) return <div className="glass-panel"><p>ከአገልጋዩ ጋር በመገናኘት ላይ...</p></div>;

  return (
    <div className="glass-panel">
      <div className="lobby-status">
      <div style={{ display: 'flex', justifyContent: 'flex-start', marginBottom: '10px' }}>
        <button onClick={onBack} className="btn" style={{ background: 'rgba(255,255,255,0.1)', border: '1px solid var(--glass-border)', padding: '8px 16px', fontSize: '14px' }}>
          &#8592; ወደ ኋላ ተመለስ (Back)
        </button>
      </div>
        <h2>{roomStake} ብር </h2>
        <p style={{ color: 'var(--text-muted)' }}>
          ሁኔታ: <strong style={{ color: 'var(--primary-color)' }}>{gameState.state === 'PLAYING' ? 'በመጫወት ላይ' : gameState.state === 'COUNTDOWN' ? 'ቆጠራ ላይ' : 'በመጠባበቅ ላይ'}</strong>
        </p>
        
        {gameState.state === 'COUNTDOWN' && (
          <p>ጨዋታው በ {gameState.countdown} ሰከንዶች ውስጥ ይጀምራል!</p>
        )}
        
        <div style={{ margin: '20px 0' }}>
          <p>ጠቅላላ ተጫዋቾች: {gameState.playersCount}</p>
          <p>አሁን ያለው ደራሽ: {gameState.totalStake} ብር</p>
        </div>
      </div>

      <div className="lobby-actions">
        {gameState.state === 'PLAYING' && (
          <button className="btn" onClick={onWatch}>ጨዋታውን ይመልከቱ</button>
        )}
        {gameState.state === 'COUNTDOWN' && (
          <button className="btn btn-primary" onClick={onPlay}>ካርዶችን ይግዙ ({roomStake} ብር)</button>
        )}
        {gameState.state === 'IDLE' && (
          <button className="btn" disabled style={{ background: '#555' }}>ቀጣዩን ዙር በማዘጋጀት ላይ...</button>
        )}
      </div>
    </div>
  );
}
