import { useEffect, useState } from 'react';
import './PromoBanner.css';

// Deposit-bonus promotion banner, under the mini app header. Also imported by
// the admin dashboard's Promotions tab as a live preview, so it only uses
// React and its own stylesheet.
//
// Each style pairs a Latin display font (the "+20%" badge) with an Ethiopic
// font for the Amharic text; the browser picks per character, so mixed
// Amharic/English/emoji text renders in both. The fonts are loaded from
// Google Fonts by a <link> in each app's index.html.
export const PROMO_STYLES = [
  { id: 'gold', label: '👑 Gold Jackpot' },
  { id: 'fire', label: '🔥 Hot Fire' },
  { id: 'neon', label: '🌃 Neon Night' },
  { id: 'festive', label: '🇪🇹 Ethiopian Celebration' },
];

// "2 ቀን 5 ሰዓት" / "3 ሰዓት 20 ደቂቃ" / "45 ደቂቃ" until `endsAt`, or null
function timeLeft(endsAt, now) {
  if (!endsAt) return null;
  const ms = new Date(endsAt) - now;
  if (!(ms > 0)) return null;
  const mins = Math.ceil(ms / 60000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  if (days > 0) return `${days} ቀን${hours > 0 ? ` ${hours} ሰዓት` : ''}`;
  if (hours > 0) return `${hours} ሰዓት ${mins % 60} ደቂቃ`;
  return `${mins} ደቂቃ`;
}

export default function PromoBanner({ promotion }) {
  const [now, setNow] = useState(() => Date.now());
  const endsAt = promotion?.endsAt;
  useEffect(() => {
    if (!endsAt) return;
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [endsAt]);

  if (!promotion) return null;
  const style = PROMO_STYLES.some(s => s.id === promotion.bannerStyle) ? promotion.bannerStyle : 'gold';
  const percent = Number(promotion.depositBonusPercent) || 0;
  const maxBonus = Number(promotion.maxBonusPerDeposit) || 0;
  const left = timeLeft(endsAt, now);

  return (
    <div className={`promo-banner promo-${style}`} role="status">
      <span className="promo-sparkles" aria-hidden="true">
        <i>✦</i><i>✦</i><i>✧</i><i>✦</i><i>✧</i>
      </span>

      <div className="promo-badge">
        {percent > 0 ? (
          <>
            <span className="promo-badge-value">+{percent}%</span>
            <span className="promo-badge-label">ቦነስ</span>
          </>
        ) : (
          <span className="promo-badge-icon" aria-hidden="true">🎁</span>
        )}
      </div>

      <div className="promo-body">
        <div className="promo-text">{promotion.bannerText}</div>
        {(maxBonus > 0 || left) && (
          <div className="promo-meta">
            {maxBonus > 0 && <span className="promo-chip">እስከ {maxBonus} ብር</span>}
            {left && <span className="promo-chip">⏳ {left} ቀረው</span>}
          </div>
        )}
      </div>
    </div>
  );
}
