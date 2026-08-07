import React from 'react';

export default function RoomSelection({ onSelectRoom }) {
  // Other rooms temporarily disabled per admin request
  // const rooms = [
  //   { stake: 50, label: '50 ብር ክፍል', color: '#f39c12' },
  //   { stake: 100, label: '100 ብር ክፍል', color: '#e67e22' },
  //   { stake: 200, label: '200 ብር ክፍል', color: '#d35400' },
  //   { stake: 500, label: '500 ብር ክፍል', color: '#c0392b' },
  // ];

  return (
    <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '20px' }}>
      
      <div 
        className="premium-room-card"
        style={{
          background: 'linear-gradient(145deg, rgba(255,215,0,0.15) 0%, rgba(20,20,30,0.8) 100%)',
          backdropFilter: 'blur(15px)',
          border: '1px solid rgba(255, 215, 0, 0.4)',
          borderRadius: '24px',
          padding: '40px 20px',
          width: '100%',
          maxWidth: '350px',
          boxShadow: '0 20px 50px rgba(0,0,0,0.5), inset 0 0 20px rgba(255,215,0,0.1)',
          position: 'relative',
          overflow: 'hidden',
          animation: 'popIn 0.6s cubic-bezier(0.175, 0.885, 0.32, 1.275)'
        }}
      >
        {/* Glow effect in background */}
        <div style={{ position: 'absolute', top: '-50%', left: '-50%', width: '200%', height: '200%', background: 'radial-gradient(circle, rgba(255,215,0,0.1) 0%, transparent 60%)', zIndex: -1, pointerEvents: 'none' }}></div>

        <div style={{ fontSize: '64px', marginBottom: '15px', filter: 'drop-shadow(0 0 15px rgba(255, 215, 0, 0.6))' }}>
          🎰
        </div>
        
        <h2 style={{ 
          margin: '0 0 10px 0', 
          fontSize: '28px',
          background: 'linear-gradient(90deg, #FFD700, #FDB931)',
          WebkitBackgroundClip: 'text',
          WebkitTextFillColor: 'transparent',
          textTransform: 'uppercase',
          letterSpacing: '1px'
        }}>
          10 ብር 
        </h2>
        
        <p style={{ color: 'var(--text-muted)', fontSize: '15px', marginBottom: '30px', lineHeight: '1.5' }}>
          ወደ ፊኒክስ ቢንጎ እንኳን በደህና መጡ! አሁን በመግባት እድልዎን ይሞክሩ እና ያሸንፉ።
        </p>
        
        <button
          onClick={() => onSelectRoom(10)}
          style={{
            background: 'linear-gradient(135deg, #FFD700 0%, #FDB931 100%)',
            border: 'none',
            borderRadius: '50px',
            padding: '16px 32px',
            color: '#000',
            fontSize: '18px',
            fontWeight: '900',
            width: '100%',
            cursor: 'pointer',
            boxShadow: '0 8px 25px rgba(255, 215, 0, 0.4)',
            transition: 'all 0.3s ease',
            textTransform: 'uppercase',
            letterSpacing: '1px'
          }}
          onMouseOver={(e) => {
            e.currentTarget.style.transform = 'translateY(-3px)';
            e.currentTarget.style.boxShadow = '0 12px 30px rgba(255, 215, 0, 0.6)';
          }}
          onMouseOut={(e) => {
            e.currentTarget.style.transform = 'translateY(0)';
            e.currentTarget.style.boxShadow = '0 8px 25px rgba(255, 215, 0, 0.4)';
          }}
          onMouseDown={(e) => e.currentTarget.style.transform = 'scale(0.95)'}
          onMouseUp={(e) => e.currentTarget.style.transform = 'translateY(-3px)'}
        >
          አሁን ይግቡ
        </button>
      </div>

      <div style={{ marginTop: '20px', color: 'rgba(255,255,255,0.4)', fontSize: '13px' }}>
        * ሌሎች ክፍሎች ለጊዜው ዝግ ናቸው
      </div>
    </div>
  );
}
