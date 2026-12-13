// Public highlights page of a player: /p/<token> (see vercel.json).
// The page carries Open Graph tags, so a link sent in WhatsApp shows the player's photo and title as its preview.
const FN = 'https://pwrtyfpvzhafkwtjxcji.supabase.co/functions/v1/share';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ACTION_EN = { 'שער': 'Goal', 'בישול': 'Assist', 'פעולה טובה': 'Best moment', 'דריבל': 'Dribble', 'פעולת הגנה': 'Defensive action', 'מסירה': 'Pass', 'אחר': 'Clip' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function age(iso) {
  const b = new Date(iso + 'T00:00:00Z'), n = new Date();
  let a = n.getUTCFullYear() - b.getUTCFullYear();
  if (n.getUTCMonth() < b.getUTCMonth() || (n.getUTCMonth() === b.getUTCMonth() && n.getUTCDate() < b.getUTCDate())) a--;
  return a;
}

module.exports = async (req, res) => {
  const t = String((req.query && req.query.t) || '');
  let p = null;
  if (/^[0-9a-f-]{36}$/i.test(t) || /^[a-z0-9-]*[0-9a-f]{12}$/i.test(t)) {
    try { const r = await fetch(`${FN}?t=${encodeURIComponent(t)}`); if (r.ok) p = await r.json(); } catch (e) { /* not found below */ }
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (!p) { res.statusCode = 404; return res.end('<!doctype html><meta charset="utf-8"><title>Not found</title><p style="font-family:sans-serif">This profile is not available.</p>'); }

  const year = p.birth_date ? p.birth_date.slice(0, 4) : (p.birth_month_year || '').slice(-4);
  const title = [p.name, year, p.pos_long, `Highlights Clip${p.season ? ' ' + p.season : ''}`].filter(Boolean).join(' - ');
  const born = p.birth_date ? (() => { const [y, m, d] = p.birth_date.split('-').map(Number); return `${MONTHS[m - 1]} ${d}, ${y} (${age(p.birth_date)})`; })() : p.birth_month_year;
  const desc = [p.nationality, p.team, p.pos_short].filter(Boolean).join(' · ');
  const img = p.preview || `https://${req.headers.host}/i/${encodeURIComponent(t)}?v=2`;   // the ready preview file in storage (fast for WhatsApp)   // the player's photo, from this site (the WhatsApp preview)
  const self = `https://${req.headers.host}/p/${t}`;
  const lines = [
    p.nationality && ['🌍', `${esc(p.nationality)} ${esc(p.flag || '')}`],
    born && ['📅', esc(born)],
    p.team && ['🔰', `${esc(p.team)}${p.league ? ` (${esc(p.league)})` : ''}`],
    (p.pos_long || p.pos_short) && ['📍', esc(p.pos_long && p.pos_short ? `${p.pos_long} (${p.pos_short})` : p.pos_long || p.pos_short)],
    p.height_cm && ['📏', `${(p.height_cm / 100).toFixed(2)}m`],
    p.weight_kg && ['⚖️', `${esc(p.weight_kg)}kg`],
    p.foot && ['🦶', `${esc(p.foot)} Foot`],
  ].filter(Boolean);
  const vids = p.videos || [];
  if (p.highlights) {
    return res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="robots" content="noindex,nofollow">
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(self)}">
<meta property="og:site_name" content="${esc(p.name)}">
${p.has_photo ? `<meta property="og:image" content="${esc(img)}"><meta property="og:image:secure_url" content="${esc(img)}"><meta property="og:image:type" content="image/jpeg"><meta property="og:image:alt" content="${esc(p.name)}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${esc(img)}">` : ''}
<style>html,body{margin:0;height:100%;background:#000}body{display:flex;align-items:center;justify-content:center}video{width:100%;height:100%;max-height:100vh;object-fit:contain;background:#000}</style>
</head><body><video src="${esc(p.highlights)}" controls autoplay muted playsinline preload="auto"${p.has_photo ? ` poster="${esc(img)}"` : ''}></video></body></html>`);
  }
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="robots" content="noindex,nofollow">
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(self)}">
<meta property="og:site_name" content="${esc(p.name)}">
${p.has_photo ? `<meta property="og:image" content="${esc(img)}"><meta property="og:image:secure_url" content="${esc(img)}"><meta property="og:image:type" content="image/jpeg"><meta property="og:image:alt" content="${esc(p.name)}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${esc(img)}">` : ''}
<style>
*{box-sizing:border-box}body{margin:0;background:#0b130f;color:#f2f5f0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}
.wrap{max-width:560px;margin:0 auto;padding:18px 16px 40px}
.card{background:#13201a;border:1px solid rgba(255,255,255,.08);border-radius:22px;overflow:hidden}
.top{display:flex;gap:14px;align-items:center;padding:16px}
.top img{width:92px;height:116px;object-fit:cover;border-radius:16px;background:#1c2b23}
h1{font-size:24px;margin:0 0 4px;line-height:1.15}.pos{color:#d4f043;font-weight:700;font-size:14px}
.info{padding:4px 16px 16px;display:grid;gap:8px;font-size:16px}.info div{display:flex;gap:10px;align-items:center}
.sec{font-size:13px;font-weight:800;letter-spacing:.04em;color:#d4f043;margin:22px 4px 10px;text-transform:uppercase}
video{width:100%;border-radius:18px;background:#000;max-height:70vh}
.list{display:grid;gap:8px;margin-top:10px}.clip{display:flex;gap:10px;align-items:center;padding:10px 12px;border-radius:14px;background:#13201a;border:1px solid rgba(255,255,255,.08);color:inherit;font-size:14px;cursor:pointer;text-align:left;width:100%}
.clip.on{border-color:#d4f043}.clip b{color:#d4f043}.empty{color:#9fb0a6;font-size:14px;padding:14px;background:#13201a;border-radius:14px}
.foot{color:#7f9187;font-size:11px;margin-top:26px;text-align:center;line-height:1.6}
a{color:#d4f043}
</style></head><body><div class="wrap">
<div class="card"><div class="top">${p.has_photo ? `<img src="${esc(img)}" alt="">` : ''}<div><h1>${esc(p.name)}</h1><div class="pos">${esc(p.pos_long || p.pos_short || '')}</div></div></div>
<div class="info">${lines.map(([e, v]) => `<div><span>${e}</span><span>${v}</span></div>`).join('')}</div></div>
<div class="sec">🎥 Highlights${p.season ? ' ' + esc(p.season) : ''}</div>
${vids.length ? '<div class="empty">The highlights video is being prepared – please check this link again in a few minutes.</div><script>setTimeout(()=>location.reload(),60000)</script>' : '<div class="empty">Highlights coming soon.</div>'}
${p.ifa_player_id ? `<div class="sec">👤 Official profile</div><a href="https://www.football.org.il/players/player/?player_id=${esc(p.ifa_player_id)}" target="_blank" rel="noopener">Israel Football Association – player page</a>` : ''}
<div class="foot">Shared by the player's agent · Match data: Israel Football Association</div>
</div></body></html>`);
};
