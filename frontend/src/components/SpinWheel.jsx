import { useEffect, useRef, useState } from 'react';
import { getAuthHeaders } from '../utils/auth';
import './SpinWheel.css';

// Spin the wheel: a banner on the room list while the admin has the wheel on
// and this player (a real depositor) hasn't spun yet. The server picks and
// pays the prize (backend/services/wheelService.js); the wheel only animates
// to the slice the server chose.

// Slice colours, repeated around the wheel
const SLICE_COLORS = ['#0057ff', '#00a3d9', '#7c3aed', '#e11d74', '#f59e0b', '#16a34a'];
const SIZE = 300;
const C = SIZE / 2;
const R = SIZE / 2 - 8;
const SPIN_MS = 5200;

const polar = (deg, r) => {
  const rad = (deg - 90) * Math.PI / 180;
  return [C + r * Math.cos(rad), C + r * Math.sin(rad)];
};

function slicePath(i, n) {
  const a0 = (360 / n) * i;
  const a1 = (360 / n) * (i + 1);
  const [x0, y0] = polar(a0, R);
  const [x1, y1] = polar(a1, R);
  return `M ${C} ${C} L ${x0} ${y0} A ${R} ${R} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1} Z`;
}

export function WheelModal({ prizes, onClose, onBalance }) {
  const [rotation, setRotation] = useState(0);
  const [phase, setPhase] = useState('ready'); // ready | spinning | done
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const timer = useRef(null);
  const n = prizes.length;
  const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  useEffect(() => () => clearTimeout(timer.current), []);

  const spin = async () => {
    if (phase !== 'ready') return;
    setPhase('spinning');
    setError('');
    try {
      const res = await fetch('/api/wheel/spin', { method: 'POST', headers: getAuthHeaders(), body: '{}' });
      const data = await res.json();
      if (!res.ok || data.error) {
        setError(data.message || 'አልተሳካም፣ እባክዎ እንደገና ይሞክሩ።');
        setPhase('ready');
        return;
      }
      const index = data.prizeIndex ?? 0;
      // Land the middle of slice `index` (plus a little wobble) under the pointer
      const slice = 360 / n;
      const wobble = (Math.random() - 0.5) * slice * 0.6;
      const target = 360 - (index + 0.5) * slice + wobble;
      setRotation(360 * 6 + target);
      timer.current = setTimeout(() => {
        setResult(data);
        setPhase('done');
        if (typeof data.balance === 'number') onBalance(data.balance);
      }, reduceMotion ? 50 : SPIN_MS);
    } catch {
      setError('ግንኙነት ተቋርጧል፣ እባክዎ እንደገና ይሞክሩ።');
      setPhase('ready');
    }
  };

  return (
    <div className="wheel-backdrop" onClick={phase === 'spinning' ? undefined : onClose}>
      <div className="wheel-panel" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="የዕድል መንኮራኩር">
        <button type="button" className="wheel-close" onClick={onClose} disabled={phase === 'spinning'} aria-label="ዝጋ (Close)">✕</button>
        <h3 className="wheel-title">🎡 የዕድል መንኮራኩር</h3>
        <p className="wheel-sub">አንድ ጊዜ በነፃ ያሽከርክሩ — ሽልማቱ ጥሬ ገንዘብ ነው!</p>

        <div className="wheel-stage">
          <div className="wheel-pointer" aria-hidden="true" />
          <svg
            className="wheel-svg"
            viewBox={`0 0 ${SIZE} ${SIZE}`}
            style={{
              transform: `rotate(${rotation}deg)`,
              transition: phase === 'spinning' && !reduceMotion ? `transform ${SPIN_MS}ms cubic-bezier(0.15, 0.8, 0.15, 1)` : 'none'
            }}
            aria-hidden="true"
          >
            {prizes.map((p, i) => {
              const mid = (360 / n) * (i + 0.5);
              const [tx, ty] = polar(mid, R * 0.64);
              // Labels on the lower half are turned round so none read upside down
              const turn = mid > 90 && mid < 270 ? mid + 180 : mid;
              return (
                <g key={i}>
                  <path d={slicePath(i, n)} fill={SLICE_COLORS[i % SLICE_COLORS.length]} stroke="#fff" strokeWidth="2" />
                  <text
                    x={tx}
                    y={ty}
                    transform={`rotate(${turn} ${tx} ${ty})`}
                    textAnchor="middle"
                    dominantBaseline="middle"
                    className="wheel-label"
                    style={{ fontSize: n > 8 ? 13 : 16 }}
                  >
                    {p.label}
                  </text>
                </g>
              );
            })}
            {/* Gold rim, drawn in the SVG so it shows in light mode too (no shadows there) */}
            <circle cx={C} cy={C} r={R + 4} fill="none" stroke="#f59e0b" strokeWidth="8" />
            <circle cx={C} cy={C} r="26" className="wheel-hub" />
          </svg>
        </div>

        {phase === 'done' && result ? (
          <div className={`wheel-result ${result.amount > 0 ? 'is-win' : ''}`}>
            {result.amount > 0
              ? <>🎉 {result.amount} ብር አሸንፈዋል!<span>ወደ ሂሳብዎ ገብቷል — መጫወትም ማውጣትም ይችላሉ።</span></>
              : <>😅 ዕድል አልቀናም<span>በሚቀጥለው ጊዜ መልካም ዕድል!</span></>}
          </div>
        ) : (
          <button type="button" className="wheel-spin-btn" onClick={spin} disabled={phase !== 'ready'}>
            {phase === 'spinning' ? 'እየተሽከረከረ ነው...' : '🎡 ያሽከርክሩ (SPIN)'}
          </button>
        )}
        {error && <p className="wheel-error">{error}</p>}
        {phase === 'done' && <button type="button" className="wheel-done-btn" onClick={onClose}>እሺ (OK)</button>}
      </div>
    </div>
  );
}

// Opened from the bot's "🎡 አሁኑኑ ያሽከርክሩ" button (?open=wheel): show the
// wheel straight away. Read once and removed from the address, so a reload
// or coming back to the room list doesn't open it again.
function takeOpenWheelRequest() {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get('open') !== 'wheel') return false;
    url.searchParams.delete('open');
    window.history.replaceState(window.history.state, '', url.toString());
    return true;
  } catch {
    return false;
  }
}
const openWheelOnLoad = takeOpenWheelRequest();
let openWheelHandled = false;

// Banner + modal. `onBalance(newBalance)` updates the header balance.
export default function SpinWheel({ onBalance }) {
  const [wheel, setWheel] = useState(null);
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState('');

  // Came from the bot's wheel button: open the wheel as soon as we know the
  // player can spin, or say why not
  useEffect(() => {
    if (!openWheelOnLoad || openWheelHandled || !wheel) return;
    openWheelHandled = true;
    if (wheel.enabled && wheel.eligible && !wheel.spun && Array.isArray(wheel.prizes)) setOpen(true);
    else if (wheel.enabled && wheel.spun) setNotice('በዚህ ዙር አስቀድመው አሽከርክረዋል። 🍀');
    else if (wheel.enabled && !wheel.eligible) setNotice('መንኮራኩሩ ገንዘብ ላስገቡ ተጫዋቾች ብቻ ነው።');
    else setNotice('የዕድል መንኮራኩሩ ተዘግቷል።');
  }, [wheel]);

  useEffect(() => {
    if (!notice) return undefined;
    const t = setTimeout(() => setNotice(''), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const load = () => {
    fetch('/api/wheel', { headers: getAuthHeaders() })
      .then(res => res.json())
      .then(setWheel)
      .catch(() => {});
  };

  // Checked every minute, so the banner appears and goes on its own when the
  // admin switches the wheel on or off
  useEffect(() => {
    load();
    const timer = setInterval(load, 60000);
    return () => clearInterval(timer);
  }, []);

  if (notice) return <div className="wheel-notice" role="status">🎡 {notice}</div>;
  if (!wheel?.enabled || !wheel.eligible || !Array.isArray(wheel.prizes)) return null;
  // Already spun: the banner goes once the modal is closed
  if (wheel.spun && !open) return null;

  const max = Math.max(...wheel.prizes.map(p => p.amount || 0));
  return (
    <>
      <button type="button" className="wheel-banner" onClick={() => setOpen(true)}>
        <span className="wheel-banner-icon" aria-hidden="true">🎡</span>
        <span className="wheel-banner-text">
          <strong>የዕድል መንኮራኩር ተከፍቷል!</strong>
          <span>አንድ ጊዜ በነፃ ያሽከርክሩ — እስከ {max} ብር ያሸንፉ</span>
        </span>
        <span className="wheel-banner-go" aria-hidden="true">›</span>
      </button>
      {open && (
        <WheelModal
          prizes={wheel.prizes}
          onBalance={onBalance}
          onClose={() => { setOpen(false); load(); }}
        />
      )}
    </>
  );
}
