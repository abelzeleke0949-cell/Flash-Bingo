import React from 'react';

const ROOMS = [
  {
    stake: 10,
    label: '10 ብር',
    maxCards: 4,
    description: 'ወደ Light Bingo እንኳን በደህና መጡ! እስከ 4 ካርዶች — አሁን በመግባት እድልዎን ይሞክሩ።',
  },
  {
    stake: 20,
    label: '20 ብር',
    maxCards: 2,
    description: 'እስከ 2 ካርዶች — ትንሽ ከፍ ያለ ድርሻ፣ ትልቅ ሽልማት።',
  },
  {
    stake: 30,
    label: '30 ብር',
    maxCards: 2,
    description: 'እስከ 2 ካርዶች — ለፈጣን ድል ዝግጁ ይሁኑ።',
  },
  {
    stake: 50,
    label: '50 ብር',
    maxCards: 1,
    description: '1 ካርድ — ለከፍተኛ ድርሻ ተጫዋቾች።',
  },
  {
    stake: 100,
    label: '100 ብር',
    maxCards: 1,
    description: '1 ካርድ — ከፍተኛ ሽልማት፣ ጥቂት ተጫዋቾች።',
  },
];

export default function RoomSelection({ onSelectRoom }) {
  return (
    <div style={{
      textAlign: 'center',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '20px',
      gap: '16px',
      width: '100%'
    }}>
      {ROOMS.map(({ stake, label, maxCards, description }) => (
        <div
          key={stake}
          className="premium-room-card"
          style={{
            background: 'linear-gradient(145deg, rgba(0,200,255,0.12) 0%, rgba(0,10,40,0.85) 100%)',
            backdropFilter: 'blur(15px)',
            border: '1px solid rgba(0, 200, 255, 0.35)',
            borderRadius: '24px',
            padding: '30px 20px',
            width: '100%',
            maxWidth: '350px',
            boxShadow: '0 20px 60px rgba(0,0,0,0.6), 0 0 40px rgba(0,200,255,0.12), inset 0 0 20px rgba(0,200,255,0.06)',
            position: 'relative',
            overflow: 'hidden',
            animation: 'popIn 0.6s cubic-bezier(0.175, 0.885, 0.32, 1.275)'
          }}
        >
          {/* Lightning glow in background */}
          <div style={{
            position: 'absolute', top: '-50%', left: '-50%',
            width: '200%', height: '200%',
            background: 'radial-gradient(circle, rgba(0,200,255,0.08) 0%, transparent 60%)',
            zIndex: -1, pointerEvents: 'none'
          }} />

          <div style={{ fontSize: '48px', marginBottom: '10px', filter: 'drop-shadow(0 0 20px rgba(0, 200, 255, 0.8))' }}>
            ⚡
          </div>

          <h2 style={{
            margin: '0 0 4px 0',
            fontSize: '22px',
            background: 'linear-gradient(90deg, #00c8ff, #0080ff)',
            WebkitBackgroundClip: 'text',
            WebkitTextFillColor: 'transparent',
            textTransform: 'uppercase',
            letterSpacing: '2px',
            fontWeight: '900'
          }}>
            LIGHT BINGO
          </h2>

          <h3 style={{
            margin: '0 0 8px 0',
            fontSize: '20px',
            color: '#00c8ff',
            fontWeight: '700',
            textShadow: '0 0 10px rgba(0,200,255,0.5)'
          }}>
            {label}
          </h3>

          <p style={{ color: 'rgba(180, 220, 255, 0.75)', fontSize: '14px', marginBottom: '20px', lineHeight: '1.6' }}>
            {description}
          </p>

          <button
            onClick={() => onSelectRoom(stake)}
            style={{
              background: 'linear-gradient(135deg, #00c8ff 0%, #0057ff 100%)',
              border: 'none',
              borderRadius: '50px',
              padding: '14px 28px',
              color: '#000',
              fontSize: '16px',
              fontWeight: '900',
              width: '100%',
              cursor: 'pointer',
              boxShadow: '0 8px 25px rgba(0, 200, 255, 0.45)',
              transition: 'all 0.3s ease',
              textTransform: 'uppercase',
              letterSpacing: '1px'
            }}
            onMouseOver={(e) => {
              e.currentTarget.style.transform = 'translateY(-3px)';
              e.currentTarget.style.boxShadow = '0 12px 35px rgba(0, 200, 255, 0.7)';
            }}
            onMouseOut={(e) => {
              e.currentTarget.style.transform = 'translateY(0)';
              e.currentTarget.style.boxShadow = '0 8px 25px rgba(0, 200, 255, 0.45)';
            }}
            onMouseDown={(e) => e.currentTarget.style.transform = 'scale(0.95)'}
            onMouseUp={(e) => e.currentTarget.style.transform = 'translateY(-3px)'}
          >
            አሁን ይግቡ ⚡
          </button>
        </div>
      ))}
    </div>
  );
}
