import React from 'react';

const ROOMS = [
  {
    stake: 10,
    label: '10 ብር',
    maxCards: 4,
    description: 'ወደ Light Bingo እንኳን በደህና መጡ! እስከ 4 ካርዶች — አሁን በመግባት እድልዎን ይሞክሩ።',
  },
  // {
  //   stake: 20,
  //   label: '20 ብር',
  //   maxCards: 2,
  //   description: 'እስከ 2 ካርዶች — ትንሽ ከፍ ያለ ድርሻ፣ ትልቅ ሽልማት።',
  // },
  {
    stake: 30,
    label: '30 ብር',
    maxCards: 3,
    description: 'እስከ 3 ካርዶች — ለፈጣን ድል ዝግጁ ይሁኑ።',
  },
  {
    stake: 50,
    label: '50 ብር',
    maxCards: 2,
    description: 'እስከ 2 ካርዶች — ለከፍተኛ ድርሻ ተጫዋቾች።',
  },
  {
    stake: 100,
    label: '100 ብር',
    maxCards: 2,
    description: 'እስከ 2 ካርዶች — ከፍተኛ ሽልማት።',
  },
];

export default function RoomSelection({ onSelectRoom }) {
  return (
    <div style={{
      textAlign: 'center',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'flex-start',
      padding: '20px',
      paddingTop: '40px',
      width: '100%',
      minHeight: 'calc(100vh - 120px)'
    }}>
      <h2 style={{
        margin: '0 0 20px 0',
        fontSize: '24px',
        background: 'linear-gradient(90deg, #00c8ff, #0080ff)',
        WebkitBackgroundClip: 'text',
        WebkitTextFillColor: 'transparent',
        fontWeight: '900'
      }}>
        ክፍል ይምረጡ (Choose Room)
      </h2>
      
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
        gap: '12px',
        width: '100%',
        maxWidth: '500px'
      }}>
      {ROOMS.map(({ stake, label, maxCards, description }) => (
        <button
          key={stake}
          onClick={() => onSelectRoom(stake)}
          className="premium-room-card"
          style={{
            background: 'linear-gradient(145deg, rgba(0,200,255,0.12) 0%, rgba(0,10,40,0.85) 100%)',
            backdropFilter: 'blur(15px)',
            border: '1px solid rgba(0, 200, 255, 0.35)',
            borderRadius: '16px',
            padding: '20px 12px',
            boxShadow: '0 8px 20px rgba(0,0,0,0.4), 0 0 20px rgba(0,200,255,0.1)',
            position: 'relative',
            overflow: 'hidden',
            cursor: 'pointer',
            transition: 'all 0.3s ease',
            textAlign: 'center'
          }}
          onMouseOver={(e) => {
            e.currentTarget.style.transform = 'translateY(-4px)';
            e.currentTarget.style.boxShadow = '0 12px 30px rgba(0, 200, 255, 0.5)';
          }}
          onMouseOut={(e) => {
            e.currentTarget.style.transform = 'translateY(0)';
            e.currentTarget.style.boxShadow = '0 8px 20px rgba(0,0,0,0.4), 0 0 20px rgba(0,200,255,0.1)';
          }}
        >
          {/* Lightning glow */}
          <div style={{
            position: 'absolute', top: '-50%', left: '-50%',
            width: '200%', height: '200%',
            background: 'radial-gradient(circle, rgba(0,200,255,0.08) 0%, transparent 60%)',
            zIndex: -1, pointerEvents: 'none'
          }} />

          <div style={{ fontSize: '32px', marginBottom: '8px', filter: 'drop-shadow(0 0 12px rgba(0, 200, 255, 0.7))' }}>
            ⚡
          </div>

          <div style={{
            fontSize: '18px',
            color: '#00c8ff',
            fontWeight: '900',
            textShadow: '0 0 8px rgba(0,200,255,0.5)',
            marginBottom: '4px'
          }}>
            {label}
          </div>

          <div style={{
            fontSize: '11px',
            color: 'rgba(180, 220, 255, 0.8)',
            fontWeight: '600'
          }}>
            እስከ {maxCards} ካርድ{maxCards > 1 ? 'ዎች' : ''}
          </div>
        </button>
      ))}
      </div>
    </div>
  );
}
