// SF – player agent app (vanilla JS, Supabase backend)
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const SUPABASE_URL = 'https://pwrtyfpvzhafkwtjxcji.supabase.co';
const SUPABASE_KEY = 'sb_publishable_L6cOYyrPJLlkVc045WG6Bg_wFXjEYoh'; // publishable (safe in the browser)
// opened from the "reset password" email: ?reset=1 (and the sign-in token in the address, read by the client)
const RECOVERY = new URLSearchParams(location.search).has('reset') || /type=(recovery|invite)/.test(location.hash);
// a used or expired email link comes back with an error in the address: say so on the sign-in screen
let LINK_ERROR = /error_code=|error=/.test(location.hash) ? (/expired|not.?found|invalid/i.test(decodeURIComponent(location.hash)) ? 'expired' : 'error') : '';
// while this is on, the only screen is "new password" (nothing else may draw over it)
let recoveryMode = RECOVERY && !LINK_ERROR;
// ---------------------------------------------------------------- working without internet
// Every answer read from the server is kept on the phone (IndexedDB). Without a connection the app shows the last
// answer it has. Changes made without a connection (insert / update / delete) are kept in a queue, shown at once,
// and sent to the server by themselves as soon as the connection is back.
const IDB = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((ok, bad) => {
    const r = indexedDB.open('sf-offline', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('cache'); r.result.createObjectStore('queue', { keyPath: 'id', autoIncrement: true }); };
    r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error);
  }));
  const tx = async (store, mode, fn) => { const db = await open(); return new Promise((ok, bad) => { const t = db.transaction(store, mode); const st = t.objectStore(store); let out; Promise.resolve(fn(st)).then((v) => { out = v; }); t.oncomplete = () => ok(out); t.onerror = () => bad(t.error); }); };
  const req = (r) => new Promise((ok, bad) => { r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); });
  return {
    get: (k) => tx('cache', 'readonly', (st) => req(st.get(k))).catch(() => null),
    put: (k, v) => tx('cache', 'readwrite', (st) => { st.put(v, k); }).catch(() => {}),
    keys: () => tx('cache', 'readonly', (st) => req(st.getAllKeys())).catch(() => []),
    qAdd: (v) => tx('queue', 'readwrite', (st) => req(st.add(v))),
    qAll: () => tx('queue', 'readonly', (st) => req(st.getAll())).catch(() => []),
    qDel: (id) => tx('queue', 'readwrite', (st) => { st.delete(id); }).catch(() => {}),
  };
})();
const NET = { offline: !navigator.onLine, lastOnline: null };
const REST = `${SUPABASE_URL}/rest/v1/`;
const headersObj = (h) => { const o = {}; new Headers(h || {}).forEach((v, k) => { o[k] = v; }); return o; };
const isRead = (url, method) => url.startsWith(REST) && (method === 'GET' || method === 'HEAD' || (method === 'POST' && url.startsWith(REST + 'rpc/')));
const isWrite = (url, method) => url.startsWith(REST) && !url.startsWith(REST + 'rpc/') && ['POST', 'PATCH', 'DELETE'].includes(method);
const cacheKey = (url, method, h, body) => `${method} ${url} ${h.accept || ''} ${h.prefer || ''} ${body || ''}`;
const cachedResponse = (c) => new Response(c.body, { status: c.status, headers: c.headers });
function setOffline(off) {
  if (NET.offline === off) return;
  NET.offline = off;
  if (!off) { NET.lastOnline = Date.now(); flushQueue(); }
  offlineBar();
}
// rows a change writes, matched against the simple "column = value" filters of a stored list
const tableOf = (url) => decodeURIComponent(url.slice(REST.length).split('?')[0]);
const filtersOf = (url) => { const out = []; for (const [k, v] of new URL(url).searchParams) { if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(k)) continue; out.push([k, v]); } return out; };
const rowMatches = (row, fs) => fs.every(([k, v]) => v.startsWith('eq.') ? String(row[k]) === decodeURIComponent(v.slice(3)) : v.startsWith('is.') ? String(row[k]) === v.slice(3) : null);
async function applyLocally(url, method, h, body) {
  const table = tableOf(url); const fs = filtersOf(url);
  let rows = []; try { const b = body ? JSON.parse(body) : null; rows = Array.isArray(b) ? b : b ? [b] : []; } catch { /* not json */ }
  const upsert = /merge-duplicates/.test(h.prefer || '');
  rows = rows.map((r) => (method === 'POST' && r.id == null ? { ...r, id: -Date.now() - Math.floor(Math.random() * 1000), _pending: true } : { ...r, _pending: true }));
  for (const k of await IDB.keys()) {
    if (!k.startsWith(`GET ${REST}${table}?`) && !k.startsWith(`GET ${REST}${table} `)) continue;
    const c = await IDB.get(k); if (!c || c.status >= 300) continue;
    let list; try { list = JSON.parse(c.body); } catch { continue; }
    if (!Array.isArray(list)) continue;
    const lf = filtersOf(k.split(' ')[1]);
    if (method === 'POST') {
      for (const r of rows) {
        const i = upsert && r.id != null ? list.findIndex((x) => x.id === r.id) : -1;
        if (i >= 0) list[i] = { ...list[i], ...r };
        else if (rowMatches(r, lf) === true || !lf.length) list.push(r);
      }
    } else if (method === 'PATCH') {
      list = list.map((x) => (rowMatches(x, fs) === true ? { ...x, ...rows[0] } : x));
    } else if (method === 'DELETE') {
      list = list.filter((x) => rowMatches(x, fs) !== true);
    }
    await IDB.put(k, { ...c, body: JSON.stringify(list) });
  }
  return rows;
}
async function offlineFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : input.url;
  const method = (init.method || (typeof input === 'string' ? 'GET' : input.method) || 'GET').toUpperCase();
  const h = headersObj(init.headers);
  const body = typeof init.body === 'string' ? init.body : null;
  if (isRead(url, method)) {
    const key = cacheKey(url, method, h, body);
    if (!NET.offline) {
      try {
        const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
        const r = await fetch(input, { ...init, signal: init.signal || ctl.signal }); clearTimeout(t);
        setOffline(false);
        if (r.ok) { const text = await r.clone().text(); IDB.put(key, { body: text, status: r.status, headers: headersObj(r.headers), t: Date.now() }); }
        return r;
      } catch (e) { if (init.signal && init.signal.aborted) throw e; setOffline(true); }
    }
    const c = await IDB.get(key);
    if (c) return cachedResponse(c);
    return new Response(JSON.stringify({ message: 'offline', code: 'OFFLINE' }), { status: 503, headers: { 'content-type': 'application/json' } });
  }
  if (isWrite(url, method)) {
    if (!NET.offline) {
      try { const r = await fetch(input, init); setOffline(false); return r; }
      catch (e) { setOffline(true); }
    }
    await IDB.qAdd({ type: 'rest', url, method, headers: h, body, t: Date.now() });
    const rows = await applyLocally(url, method, h, body);
    offlineBar();
    const wantRows = /return=representation/.test(h.prefer || '');
    const one = /vnd\.pgrst\.object/.test(h.accept || '');
    return new Response(wantRows ? JSON.stringify(one ? rows[0] || null : rows) : null, { status: wantRows ? 201 : 204, headers: { 'content-type': 'application/json' } });
  }
  try { const r = await fetch(input, init); setOffline(false); return r; }
  catch (e) { if (!(init.signal && init.signal.aborted)) setOffline(true); throw e; }
}
const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true }, global: { fetch: offlineFetch } });
// send everything that waited for a connection, oldest first
let flushing = false;
async function flushQueue() {
  if (flushing || NET.offline) return;
  const items = await IDB.qAll(); if (!items.length) return;
  flushing = true; let sent = 0, bot = 0;
  try {
    const { data: { session } } = await sb.auth.getSession();
    for (const it of items) {
      if (it.type === 'rest') {
        const headers = { ...it.headers, apikey: SUPABASE_KEY, authorization: `Bearer ${session ? session.access_token : SUPABASE_KEY}` };
        let r; try { r = await fetch(it.url, { method: it.method, headers, body: it.body }); } catch { NET.offline = true; break; }
        // a change the server refuses (e.g. the row was deleted meanwhile) is dropped, not retried forever
        if (r.ok || (r.status >= 400 && r.status < 500 && r.status !== 401)) { await IDB.qDel(it.id); sent++; } else break;
      } else if (it.type === 'bot') {
        const ok = await runQueuedBot(it); if (!ok) break;
        await IDB.qDel(it.id); bot++;
      }
    }
  } finally { flushing = false; }
  offlineBar();
  if (sent || bot) {
    toast(bot ? 'החיבור חזר – העוזר טיפל בבקשות ששלחת בלי חיבור ✅' : `החיבור חזר – ${sent === 1 ? 'שינוי אחד נשלח' : sent + ' שינויים נשלחו'} לשרת ✅`);
    try { await loadCore(); render(); } catch { /* next time */ }
  }
}
// the thin bar at the top: no connection / changes waiting
async function offlineBar() {
  let el = document.getElementById('offbar');
  const waiting = (await IDB.qAll()).length;
  if (!NET.offline && !waiting) { if (el) el.remove(); document.body.classList.remove('has-offbar'); return; }
  if (!el) { el = document.createElement('div'); el.id = 'offbar'; document.body.appendChild(el); }
  document.body.classList.add('has-offbar');
  el.className = NET.offline ? 'off' : 'sync';
  el.textContent = NET.offline
    ? `📴 אין חיבור · מוצג המידע השמור${waiting ? ` · ${waiting === 1 ? 'פעולה אחת ממתינה' : waiting + ' פעולות ממתינות'}` : ''}`
    : `🔄 החיבור חזר · שולח ${waiting === 1 ? 'פעולה אחת' : waiting + ' פעולות'} ששמרת…`;
}
window.addEventListener('online', () => setOffline(false));
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || NET.offline || !S.me) return;
  try { const { data } = await sb.rpc('is_app_user'); if (data === false) boot(); } catch { /* offline */ }
});
window.addEventListener('offline', () => setOffline(true));
setInterval(() => { if (navigator.onLine) flushQueue(); }, 60000);

const $app = document.getElementById('app');
// the games list without the heavy full-page details (those are read per game, on the game screen)
const GAME_COLS = 'id,round,venue,status,away_team,game_date,season_id,site_note,away_coach,away_score,home_coach,home_score,home_team,updated_at,competition,ifa_game_id,ifa_team_id,kickoff_time,competition_name,details_complete,details_at,team_ids';
const IFA_GAME = (g) => `https://www.football.org.il/leagues/games/game/?season_id=${g.season_id || 28}&game_id=${g.ifa_game_id}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DAYS = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'שישי', 'שבת'];
const fmtDate = (iso) => { if (!iso) return ''; const [y, m, d] = iso.split('-'); return `${d}/${m}`; };
const fmtDateFull = (iso) => { if (!iso) return ''; const [y, m, d] = iso.split('-'); return `${d}/${m}/${y}`; };
const dayName = (iso) => DAYS[new Date(iso + 'T12:00:00').getDay()];
const todayIso = () => new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' })).toISOString().slice(0, 10);
const crestUrl = (teamId) => `/crests/${teamId}.png`;
// crest by club name (free text) - only clubs we already hold a crest for
const CLUB_CRESTS = [[/(^|בני\s*)סכנין/, 4117], [/הפועל\s*חיפה/, 2169], [/קרי?ית\s*שמונה|ק("|״|'')\s*ש(?![א-ת])/, 'kiryat-shmona'], [/הפ(ועל|')\s*עכו|^\s*עכו/, 'hapoel-akko'], [/נוו?ה[\s-]*יוסף/, 'neve-yosef'], [/מכבי\s*כפר\s*סבא(?!\s*מזרח)/, 'maccabi-kfar-saba'], [/נהלל/, 'nahalal-yizrael'], [/בית"?ר\s*(עירוני\s*)?נהריה/, 'beitar-nahariya'], [/קדימה[\s-]*צורן/, 'kadima-tzoran']];
// contacts grouped by club (same club = one after the other), clubs by name
// clubs are ordered by the league of their senior (בוגרים) team: WINNER, לאומית, א', ב', ג', then unknown
const seniorRank = (club) => { const r = (S.clubSeniors || {})[clubKey(club)]; return r == null ? 9 : r; };
// contacts grouped by club (same club = one after the other)
function clubGroups(list) {
  const key = (c) => (c || '').replace(/\s+/g, ' ').trim();
  const m = new Map();
  for (const c of list) { const k = key(c.club); if (!m.has(k)) m.set(k, []); m.get(k).push(c); }
  return [...m.entries()].sort((a, b) => seniorRank(a[0]) - seniorRank(b[0]) || (a[0] || 'תתת').localeCompare(b[0] || 'תתת', 'he'))
    .map(([k, cs]) => [k, cs.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'he'))]);
}
// same normalisation as the club-crest server function
const CLUB_ABBR = { 'ק"ש': 'קרית שמונה', 'ב"ש': 'באר שבע', 'ת"א': 'תל אביב', 'פ"ת': 'פתח תקווה', 'ר"ג': 'רמת גן', 'ראשל"צ': 'ראשון לציון', 'ק"ג': 'קרית גת', 'ק"א': 'קרית אתא', 'ק"ב': 'קרית ביאליק', 'ק"מ': 'קרית מוצקין', 'ק"י': 'קרית ים', 'נ"צ': 'נס ציונה', 'מ"א': 'מעלה אדומים', 'כ"ס': 'כפר סבא', 'ה"ש': 'הוד השרון', 'ר"ה': 'רמת השרון', 'י-ם': 'ירושלים', 'י"ם': 'ירושלים', 'כפ"ס': 'כפר סבא', 'רמה"ש': 'רמת השרון' };
function clubKey(s) {
  s = (s || '').replace(/[״“”]/g, '"').replace(/[׳’]/g, "'").replace(/\s+/g, ' ').trim();
  s = s.replace(/"?צו פיוס"?/g, ' ');
  s = s.replace(/''/g, '"');   // ב''ש = ב"ש
  // the abbreviations also written with an apostrophe: ת'א, ראשל'צ
  for (const [k, v] of Object.entries(CLUB_ABBR)) s = s.replace(new RegExp(`(^|\\s)${k.replace(/"/g, `["']`)}(?=\\s|$)`, 'g'), `$1${v}`);
  s = s.replace(/(^|\s)הפ(?=\s)/g, '$1הפועל').replace(/תקוה/g, 'תקווה').replace(/(^|\s)ס\.\s*(?=נס ציונה)/g, '$1סקציה ');
  s = s.replace(/(^|\s)הפ'\s*/g, '$1הפועל ').replace(/(^|\s)מכ'\s*/g, '$1מכבי ');
  s = s.replace(/(^|\s)מ\.(?!ס[.\s]|כ[.\s]|ס$|כ$|כדורגל)\s*/g, '$1מכבי ');
  s = s.replace(/(^|\s)ע\.\s*/g, '$1עירוני ');
  s = s.replace(/(^|\s)ה\.\s*(?=[א-ת])/g, '$1הפועל ');   // "ה.מטה אשר" / "ה.כפר שלם" = הפועל   // "מכבי ע. בת ים" = מכבי עירוני בת ים   // "מ.כפר סבא" = מכבי כפר סבא (but מ.ס. / מ.כ. / מ.כדורגל are מועדון)
  s = s.replace(/(^|\s)(מ\.ס\.|מ\.כ\.|מ\.כדורגל|מועדון ספורט|מועדון כדורגל|F\.?C\.?)(?=\s|$)/g, ' ');
  return s.replace(/קריית/g, 'קרית').replace(/\s+/g, ' ').trim().replace(/["'.\-–]/g, '').replace(/\s+/g, ' ').trim();
}
const hasStaticCrest = (club) => CLUB_CRESTS.some(([re]) => re.test(club || '') || re.test(clubKey(club)));
// look a club's crest up on the internet (once per club); returns true when something new was found
async function ensureCrest(club) {
  if (!club || hasStaticCrest(club)) return false;
  const k = clubKey(club);
  if (!S.clubCrests || k in S.clubCrests) return false;
  try {
    const { data } = await sb.functions.invoke('club-crest', { body: { club } });
    if (data && data.key) { S.clubCrests[data.key] = data.image_url || null; return !!data.image_url; }
  } catch (e) { /* offline: try again next time */ }
  return false;
}
// clubs already in the lists without a looked-up crest (runs quietly after loading)
async function ensureAllCrests() {
  if (S._crestRun) return; S._crestRun = true;
  let any = false;
  for (const c of new Set([...(S.contacts || []).map((x) => x.club), ...(S.openings || []).map((x) => x.club)])) if (await ensureCrest(c)) any = true;
  S._crestRun = false;
  if (any) render();
}
// a team's crest: the saved crest of that team, otherwise its club's crest by name (static or found on Wikipedia).
// IFA team names carry extras ("מכבי הרצליה ליאור אסולין", "הפועל חיפה 1 ניר") – the club is the start of the name.
// words that never name a club on their own (a crest key made only of these must not match by prefix)
const CREST_GENERIC = new Set(['הפועל', 'מכבי', 'בית"ר', 'ביתר', 'עירוני', 'בני', 'איחוד', 'אחווה', 'צעירי', 'מכ', 'מס', 'אס', 'הכח', 'שמשון', 'ע', 'מ', 'ס', 'ה']);
function clubCrestUrl(name) {
  const hit = CLUB_CRESTS.find(([re]) => re.test(name || '') || re.test(clubKey(name)));
  if (hit) return crestUrl(hit[1]);
  const web = S.clubCrests || {};
  const find = (k) => {
    if (web[k]) return web[k];
    const pre = Object.keys(web).filter((x) => web[x] && x.split(' ').length >= 2 && !x.split(' ').every((t) => CREST_GENERIC.has(t)) && (k === x || k.startsWith(x + ' '))).sort((a, b) => b.length - a.length)[0];
    return pre ? web[pre] : null;
  };
  const k = clubKey(name);
  // "מ.כ הפ' אשדוד" / "מ.ס הפועל לוד": the מועדון כדורגל/ספורט prefix (written without its last dot) hides the club's own name
  const m = k.match(/^(מכע|מכ|מס|אס) (?=(הפועל|מכבי|ביתר|בית"ר|עירוני|הכח|בני|איחוד|אחווה|צעירי|שמשון) )/);
  if (find(k)) return find(k);
  if (m) return find(k.slice(m[0].length));
  // "מ.ס דימונה כחול" / "מ.ס.קרית ים 2": a מועדון ספורט of a city is that city's sport club ("מ.ס. דימונה")
  const c = k.match(/^(מס|מכ) ?(.+)$/);
  if (c) { const w = c[2].split(' '); for (let n = w.length; n >= 1; n--) { const t = w.slice(0, n).join(' '); const x = web[c[1] + ' ' + t] || web[c[1] + t]; if (x) return x; } }
  return null;
}
// one neutral crest for every club without its own (players, openings, contacts, and when a crest image fails to load)
const NO_CREST = "data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 64 64%27%3E%3Cpath d=%27M32 3 8 11v19c0 15 10 26 24 31 14-5 24-16 24-31V11z%27 fill=%27%23eef1f5%27 stroke=%27%239aa4b1%27 stroke-width=%273%27 stroke-linejoin=%27round%27/%3E%3Ccircle cx=%2732%27 cy=%2731%27 r=%2713%27 fill=%27%23fff%27 stroke=%27%239aa4b1%27 stroke-width=%272.5%27/%3E%3Cpath d=%27m32 24 6.5 4.7-2.5 7.6h-8l-2.5-7.6z%27 fill=%27%239aa4b1%27/%3E%3Cpath d=%27M32 24v-6M38.5 28.7l5.6-2M36 36.3l3.6 4.6M28 36.3l-3.6 4.6M25.5 28.7l-5.6-2%27 stroke=%27%239aa4b1%27 stroke-width=%272%27/%3E%3C/svg%3E";
const NO_CREST_ERR = `onerror="this.onerror=null;this.src='${NO_CREST}'"`;
const KNOWN_CREST_IDS = new Set([2169, 2765, 3580, 4117]);   // files in /crests/<team id>.png
function teamCrest(p, size, pad) {
  const style = `width:${size}px;height:${size}px;padding:${pad}px`;
  const src = KNOWN_CREST_IDS.has(p.ifa_team_id) ? crestUrl(p.ifa_team_id) : clubCrestUrl(p.team_name);
  return `<img class="crest" src="${esc(src || NO_CREST)}" alt="סמל הקבוצה" referrerpolicy="no-referrer" style="${style}" ${NO_CREST_ERR}>`;
}
// players' clubs without a crest yet: look them up once (full name, then shorter: "מכבי הרצליה ליאור אסולין" → "מכבי הרצליה")
async function ensurePlayerCrests() {
  if (S._pcRun || !S.clubCrests) return; S._pcRun = true;
  let any = false;
  try {
    for (const name of new Set([...(S.players || []).filter((p) => p.active !== false && p.team_name && !KNOWN_CREST_IDS.has(p.ifa_team_id)).map((p) => p.team_name), ...(S.openings || []).map((o) => o.club).filter(Boolean)])) {
      if (clubCrestUrl(name)) continue;
      const words = clubKey(name).replace(/\s\d+(\s|$)/g, ' ').trim().split(' ');
      for (let n = words.length; n >= 2; n--) {
        const cand = words.slice(0, n).join(' ');
        if (cand in S.clubCrests) { if (S.clubCrests[cand]) break; continue; }
        if (await ensureCrest(cand)) { any = true; break; }
      }
    }
  } finally { S._pcRun = false; }
  if (any) render();
}
function clubCrest(club, size = 36) {
  const box = `width:${size}px;height:${size}px;flex:none;border-radius:50%`;
  // same lookup everywhere (openings, contacts, players): sub-teams, abbreviations, מ.כ/מ.ס prefixes
  const src = clubCrestUrl(club);
  return `<img class="crest" src="${esc(src || NO_CREST)}" alt="" referrerpolicy="no-referrer" style="${box};padding:3px" ${NO_CREST_ERR}>`;
}

const ICON = {
  mic: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  book: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/><path d="M9 7h7M9 11h5"/></svg>',
  // two opposite arrows – the transfers icon
  transfer: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h15"/><path d="M15 4l4 4-4 4"/><path d="M20 16H5"/><path d="M9 12l-4 4 4 4"/></svg>',
  back: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
  bell: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>',
  home: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/><circle cx="12" cy="12" r="3"/></svg>',
  scout: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/><path d="M10.5 7.5v6M7.5 10.5h6"/></svg>',
  calendarSm: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/><path d="M8 14h2M14 14h2M8 17.5h2"/></svg>',
  calendar: '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2.5"/><path d="M16 3v4M8 3v4M3 10h18"/><path d="M8 14h2M14 14h2M8 17.5h2"/></svg>',
  cal: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/></svg>',
  gear: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  logo: '<svg width="34" height="34" viewBox="0 0 100 100" role="img" aria-label="SF"><rect width="100" height="100" rx="28" fill="#C8F03C"/><text x="35" y="80" text-anchor="middle" direction="ltr" font-family="Karantina, Rubik, sans-serif" font-weight="700" font-size="84" fill="#0C1712">S</text><path d="M58 20v62M58 22h28M58 50h18" stroke="#0C1712" stroke-width="8" stroke-linecap="round" fill="none"/><circle cx="80" cy="76" r="12.5" fill="#F2F5EE" stroke="#0C1712" stroke-width="3.5"/><path d="M80 71L84.76 74.45L82.94 80.05L77.06 80.05L75.24 74.45Z" fill="#0C1712"/><path d="M80 71V65M84.76 74.45L90.5 72.6M82.94 80.05L86.5 85M77.06 80.05L73.5 85M75.24 74.45L69.5 72.6" stroke="#0C1712" stroke-width="2.2" stroke-linecap="round"/></svg>',
  bot: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/><path d="M9 11h.01M12 11h.01M15 11h.01"/></svg>',
  clip: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5l-8.6 8.6a5 5 0 0 1-7.1-7.1l8.6-8.6a3.4 3.4 0 0 1 4.8 4.8l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9"/></svg>',
  send: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="transform:scaleX(-1)"><path d="M3 20.5 21 12 3 3.5l2.5 7L15 12l-9.5 1.5z"/></svg>',
  doc: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h6"/></svg>',
  people: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6"/></svg>',
  search: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16v13H4z"/><path d="M9 7V4h6v3"/><path d="M4 12h16"/></svg>',
  play: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
};

// ---------------------------------------------------------------- state
const S = { players: [], leagues: {}, games: [], gp: [], seasons: [], unread: 0, ui: {} };

// the server returns at most 1000 rows per request – read big tables page by page
async function fetchAll(make) {
  const out = []; const size = 1000;
  for (let from = 0; ; from += size) {
    const r = await make().range(from, from + size - 1);
    if (r.error) return r;
    out.push(...r.data);
    if (r.data.length < size) return { data: out, error: null };
  }
}
async function loadCore() {
  const [p, l, g, gp, ps, nc, op, mg, cc, cs, n] = await Promise.all([
    sb.from('players').select('*').eq('active', true).order('id'),
    fetchAll(() => sb.from('leagues').select('*').order('id')),
    fetchAll(() => sb.from('games').select(GAME_COLS).order('game_date').order('kickoff_time', { nullsFirst: true }).order('id')),
    fetchAll(() => sb.from('game_players').select('*').order('id')),
    fetchAll(() => sb.from('player_seasons').select('*').order('season_id', { ascending: false }).order('id')),
    sb.from('network_contacts').select('*').order('club').order('name'),
    sb.from('openings').select('*, opening_sends(id,player_id,player_name,sent_at,stage,unit)').order('created_at', { ascending: false }),
    sb.from('my_games').select('*'),
    sb.from('club_crests').select('key,image_url'),
    sb.from('club_seniors').select('key,rank'),
    sb.from('notifications').select('id', { count: 'exact', head: true }).is('read_at', null).or(`scheduled_for.is.null,scheduled_for.lte.${new Date().toISOString()}`),
  ]);
  // for the assistant's answers without internet (kept on the phone like everything else)
  Promise.all([
    sb.from('contracts').select('id,player_id,contract_type,start_date,end_date,minutes_commitment_pct,salary,agent_fee,release_clause,extension_option,loan_from_club,loan_to_club').order('end_date'),
    sb.from('agent_events').select('id,title,event_date,start_time,end_time,location,notes,player_id').gte('event_date', todayIso()).order('event_date'),
  ]).then(([c, e]) => { S.contractsAll = c.data || S.contractsAll || []; S.eventsAll = e.data || S.eventsAll || []; }).catch(() => {});
  /* stadiums: name as on the IFA site → address and point on the map (shared by all agents) */
  sb.from('venues').select('name,address,city,lat,lng,status,ifa_address,surface').then(({ data }) => {
    if (!data) return; const had = S.venues && Object.keys(S.venues).length;
    S.venues = Object.fromEntries(data.map((v) => [v.name.trim(), v]));
    if (!had && Object.keys(S.venues).length) render();
  }, () => {});
  if (!NET.offline) try { localStorage.setItem('sf-fresh', String(Date.now())); } catch { /* storage unavailable */ }
  for (const r of [p, l, g, gp, ps]) if (r.error) throw r.error;
  S.contacts = nc.data || []; S.openings = op.data || []; S.clubCrests = Object.fromEntries((cc.data || []).map((x) => [x.key, x.image_url])); setTimeout(() => ensurePlayerCrests(), 1500); /* players' club crests, quietly */ S.clubSeniors = Object.fromEntries((cs.data || []).map((x) => [x.key, x.rank])); S.myPicks = mg.data || [];
  S.players = p.data; S.games = g.data; S.gp = gp.data; S.seasons = ps.data;
  // "my schedule" picks: by game id, or by date + teams if the game was re-saved under a new id
  S.myGames = new Set();
  for (const pk of S.myPicks) {
    if (pk.game_id && S.games.some((x) => x.id === pk.game_id)) { S.myGames.add(pk.game_id); continue; }
    const g2 = pk.game_date && S.games.find((x) => x.game_date === pk.game_date && x.home_team === pk.home_team && x.away_team === pk.away_team && !S.myGames.has(x.id));
    if (g2) { S.myGames.add(g2.id); sb.from('my_games').update({ game_id: g2.id }).eq('id', pk.id).then(() => {}); }
  }
  S.leaguesAll = l.data;
  S.leagues = Object.fromEntries(l.data.filter((x) => x.season_id === 28).map((x) => [x.ifa_league_id, x]));
  for (const k in _ourName) delete _ourName[k];
  S.unread = n.count || 0;
}

const NOPHOTO = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 76"><rect width="64" height="76" fill="#16241C"/><circle cx="32" cy="28" r="13" fill="#2C3F33"/><path d="M8 76c2-17 12-25 24-25s22 8 24 25z" fill="#2C3F33"/></svg>');
const photoSrc = (u) => esc(u || NOPHOTO);
document.addEventListener('error', (e) => { const t = e.target; if (t && t.tagName === 'IMG' && t.classList.contains('photo') && !t.src.startsWith('data:')) { t.src = NOPHOTO; t.style.visibility = ''; } }, true);
// a player just added: his data comes from the IFA site in the next sync round
const isLoadingPlayer = (p) => !p.current_season_id;
const playerById = (id) => S.players.find((p) => String(p.id) === String(id));
// season context: the selected season in the profile (falls back to the current one)
const curSid = (p) => (S.ui.season && S.seasons.some((s) => s.player_id === p.id && s.season_id === S.ui.season)) ? S.ui.season : p.current_season_id;
function seasonCtx(p, sid = p.current_season_id) {
  if (!sid || sid === p.current_season_id) return { sid: p.current_season_id, team: p.ifa_team_id, league: p.ifa_league_id, L: (S.leagues[p.ifa_league_id] || {}).game_length_min || 90, current: true, row: S.seasons.find((s) => s.player_id === p.id && s.season_id === p.current_season_id) };
  const row = S.seasons.find((s) => s.player_id === p.id && s.season_id === sid) || {};
  const lg = Object.values(S.leaguesAll || {}).find((l) => l.ifa_league_id === row.ifa_league_id && l.season_id === sid);
  return { sid, team: row.ifa_team_id, league: row.ifa_league_id, L: row.game_length_min || (lg || {}).game_length_min || 80, current: false, row, lg };
}
const gameLength = (p, sid) => seasonCtx(p, sid).L;
const sameGame = (a, b) => a.game_date === b.game_date && (!a.kickoff_time || !b.kickoff_time || a.kickoff_time === b.kickoff_time) && (!a.venue || !b.venue || a.venue.trim() === b.venue.trim()) && (a.home_team || '').trim() === (b.home_team || '').trim() && (a.away_team || '').trim() === (b.away_team || '').trim();
const teamLeague = (sid, tid) => {
  const p = S.players.find((x) => x.current_season_id === sid && x.ifa_team_id === tid);
  if (p) return p.ifa_league_id;
  const r = S.seasons.find((x) => x.season_id === sid && x.ifa_team_id === tid);
  return r ? r.ifa_league_id : null;
};
const teamGames = (p, sid) => {
  const c = seasonCtx(p, sid);
  const own = S.games.filter((g) => g.season_id === c.sid && (g.ifa_team_id === c.team || (c.team != null && (g.team_ids || []).includes(c.team)) || (!c.current && g.ifa_team_id == null && S.gp.some((x) => x.game_id === g.id && x.player_id === p.id))));
  // a game stored under the other team (when two of our teams play each other)
  const nm = c.team != null && ourName({ season_id: c.sid, ifa_team_id: c.team });
  if (!nm) return own;
  // only from a team in the same league (same age group) - clubs use one name for all their age groups
  const extra = S.games.filter((g) => g.season_id === c.sid && g.ifa_team_id !== c.team && (g.home_team === nm || g.away_team === nm) && c.league != null && teamLeague(c.sid, g.ifa_team_id) === c.league && !own.some((o) => sameGame(o, g)));
  return extra.length ? own.concat(extra).sort((a, b) => (a.game_date + (a.kickoff_time || '')).localeCompare(b.game_date + (b.kickoff_time || ''))) : own;
};
// our team's name as written in a team's fixtures = the name that appears in all of its games
const _ourName = {};
function ourName(g) {
  const k = g.season_id + ':' + g.ifa_team_id;
  if (!(k in _ourName)) {
    const cnt = {};
    for (const x of S.games) if (x.season_id === g.season_id && x.ifa_team_id === g.ifa_team_id) for (const t of [x.home_team, x.away_team]) cnt[t] = (cnt[t] || 0) + 1;
    _ourName[k] = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  }
  return _ourName[k];
}

// games a player played for another team of his club (an older age group): the team, and the age group of that game
const playedFor = (p, g) => { const x = S.gp.find((r) => r.game_id === g.id && r.player_id === p.id); return (x && x.played_for) || null; };
const AGE_ORDER = ['בוגרים', 'נוער', "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'", "ילדים ב'", "ילדים ג'", 'טרום'];
const ageOfText = (t) => { t = String(t || '').replace(/[׳’]/g, "'"); return AGE_ORDER.find((a) => t.includes(a)) || (/נוער/.test(t) ? 'נוער' : null); };
// a player with a minutes commitment in a current contract (the contracts in his page)
const hasMinutesCommit = (p) => (S.contractsAll || []).some((c) => c.player_id === p.id && c.minutes_commitment_pct != null && +c.minutes_commitment_pct > 0 && (!c.end_date || c.end_date >= todayIso()));
/* a player who plays an age group up all the time (his team is older) or in most of his games this season:
   a yellow note beside him, so no agent misses it */
function upInfo(p) {
  /* he is placed in his own (lower) age group but in his last games he also plays an age group up */
  const mine = p.age_group, i = AGE_ORDER.indexOf(mine); if (i < 0) return null;
  const apps = (S.gp || []).filter((x) => x.player_id === p.id && (x.minutes > 0 || x.status === 'played'))
    .map((x) => (S.games || []).find((g) => g.id === x.game_id)).filter((g) => g && g.season_id === p.current_season_id)
    .sort((a, b) => (b.game_date || '').localeCompare(a.game_date || '')).slice(0, 6);
  const up = apps.map((g) => ageOfText(g.competition_name)).filter((a) => a && AGE_ORDER.indexOf(a) >= 0 && AGE_ORDER.indexOf(a) < i);
  if (up.length < 2) return null;
  const top = Object.entries(up.reduce((m, a) => ((m[a] = (m[a] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1])[0][0];
  return { age: top, text: `משחק ${up.length * 5 >= apps.length * 2 ? 'בקביעות' : 'לפעמים'} גם עם שנתון מעל (${top}): ${up.length} מתוך ${apps.length} המשחקים האחרונים` };
}
const upNote = (p, small) => { const u = upInfo(p); return u ? `<span class="upnote${small ? ' sm' : ''}">⬆️ ${esc(u.text)}</span>` : ''; };
const playedUp = (p, g) => { const a = ageOfText(g.competition_name), mine = p.age_group || ageOfText(p.league_name);
  return !!(playedFor(p, g) && a && mine && AGE_ORDER.indexOf(a) < AGE_ORDER.indexOf(mine)) && a; };
function perspective(p, g) {
  const tid = g.season_id === p.current_season_id && p.ifa_team_id ? p.ifa_team_id : g.ifa_team_id;
  const on = tid != null && ourName({ season_id: g.season_id, ifa_team_id: tid });
  const pf = playedFor(p, g);   // he played for another team in this game (e.g. a year older)
  const home = pf ? (g.home_team || '').trim() === pf : on ? g.home_team === on : (g.home_team === p.team_name || (g.home_team && p.team_name && g.home_team.startsWith(p.team_name)));
  const ours = home ? g.home_score : g.away_score, theirs = home ? g.away_score : g.home_score;
  const res = ours == null ? null : ours > theirs ? 'W' : ours < theirs ? 'L' : 'D';
  return { home, opp: home ? g.away_team : g.home_team, ours, theirs, res };
}

// the site has the result but not the substitutions yet (they often come hours later): no 'לא שותף' / full minutes yet
function subsPending(gp) {
  const g = gp && (S.games || []).find((x) => x.id === gp.game_id);
  return !!(g && g.status === 'final' && !g.details_complete && g.home_score != null && (gp.status === 'bench' || (gp.status === 'starter' && !gp.minute_out)));
}
const SUBS_PENDING = 'החילופים טרם עלו לאתר';
function roleText(gp) {
  if (!gp) return '';
  if (subsPending(gp)) return gp.status === 'bench' ? 'ספסל · טרם עודכן' : 'פתח בהרכב';
  if (gp.status === 'starter') return gp.minute_out ? `פתח · יצא ${gp.minute_out}'` : 'פתח בהרכב';
  if (gp.status === 'sub_in') return `נכנס ${gp.minute_in}'`;
  if (gp.status === 'bench') return 'בסגל, לא שותף';
  if (gp.status === 'played') return 'שיחק';
  return 'לא בסגל';
}

function stats(p, sid) {
  const L = gameLength(p, sid);
  const since = seasonCtx(p, sid).current && p.transfer_status === 'loan' && p.loan_start ? p.loan_start : '';  // on loan: from the loan start
  const finals = teamGames(p, sid).filter((g) => g.status === 'final' && (!since || g.game_date >= since));
  const rows = finals.map((g) => ({ g, gp: S.gp.find((x) => x.game_id === g.id && x.player_id === p.id) }));
  const unknown = rows.filter((r) => r.gp && r.gp.status === 'played').length;  // children leagues: took part, minutes not published
  const noMinutes = unknown > 0 && !rows.some((r) => r.gp && (r.gp.status === 'starter' || r.gp.status === 'sub_in'));
  const counted = rows.filter((r) => !(r.gp && (r.gp.excluded_from_contract || r.gp.status === 'played')));
  const played = counted.reduce((a, r) => a + (r.gp ? r.gp.minutes : 0), 0);
  const possible = noMinutes ? 0 : counted.length * L;
  const sum = (k) => rows.reduce((a, r) => a + (r.gp ? r.gp[k] || 0 : 0), 0);
  return {
    L, rows, played, possible, noMinutes, unknown, pct: possible ? (100 * played) / possible : null,
    starts: rows.filter((r) => r.gp && (r.gp.status === 'starter' || r.gp.status === 'played')).length,
    subs: rows.filter((r) => r.gp && r.gp.status === 'sub_in').length,
    unused: rows.filter((r) => !r.gp || (r.gp.status === 'bench' && !subsPending(r.gp)) || r.gp.status === 'not_in_squad').length,
    lineups: rows.filter((r) => r.gp).length,
    games: rows.length, goals: sum('goals'), assists: sum('assists'), yellow: sum('yellow_cards'), red: sum('red_cards'),
  };
}

// ---------------------------------------------------------------- router
const routes = [];
const route = (re, fn) => routes.push([re, fn]);
function go(hash) { location.hash = hash; }
window.addEventListener('hashchange', render);

// source line for pages built on IFA data (notice 3)
const SRC_NOTE = '<div class="src-note">מקור הנתונים: אתר ההתאחדות לכדורגל בישראל. ייתכנו עיכובים או אי-דיוקים; הנתונים הרשמיים הם אלה שבאתר ההתאחדות.</div>';
/* the same screen drawn again (a delete, a save, a toggle): change only what changed – the rest of the page,
   its pictures and the scroll stay as they are, so nothing blinks */
function morphNode(a, b) {
  if (a.nodeType !== 1) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return; }
  for (const { name } of [...a.attributes]) if (!b.hasAttribute(name)) a.removeAttribute(name);
  for (const { name, value } of [...b.attributes]) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  const tag = a.tagName;
  if ((tag === 'INPUT' || tag === 'TEXTAREA') && a !== document.activeElement) {
    if (a.type === 'checkbox' || a.type === 'radio') a.checked = b.hasAttribute('checked');
    else a.value = tag === 'TEXTAREA' ? b.value : (b.getAttribute('value') ?? '');
  }
  if (tag === 'TEXTAREA') return;
  morphChildren(a, b);
  if (tag === 'SELECT' && a !== document.activeElement) { const sel = [...b.options].findIndex((o) => o.hasAttribute('selected')); a.selectedIndex = sel >= 0 ? sel : 0; }
}
function morphChildren(a, b) {
  const ac = [...a.childNodes], bc = [...b.childNodes];
  for (let i = 0; i < Math.max(ac.length, bc.length); i++) {
    const x = ac[i], y = bc[i];
    if (!x) a.appendChild(y);
    else if (!y) x.remove();
    else if (x.nodeType === y.nodeType && (x.nodeType !== 1 || (x.tagName === y.tagName && (x.id || '') === (y.id || '')))) morphNode(x, y);
    else a.replaceChild(y, x);
  }
}
let morphNext = false;
function shell(title, body, { back = false, tab = 'home', fab = null, src = false } = {}) {
  const html = `
  <header class="top">
    ${back ? `<button class="icon" aria-label="חזרה" data-act="back" data-to="${typeof back === 'string' ? back : ''}">${ICON.back}</button>` : ''}
    ${ICON.logo}
    <div class="title num ell">${esc(title)}</div>
    <button class="icon${tab === 'policy' ? ' on' : ''}" aria-label="מדיניות התראות" data-go="#/policy">${ICON.doc}</button>
    <button class="icon${tab === 'settings' ? ' on' : ''}" aria-label="הגדרות" data-go="#/settings">${ICON.gear}</button>
    <button class="icon" aria-label="מרכז התראות" data-go="#/alerts">${ICON.bell}${S.unread ? `<span class="badge">${S.unread > 99 ? '99+' : S.unread}</span>` : ''}</button>
  </header>
  <main>${body}${src ? SRC_NOTE : ''}</main>
  ${tab === 'bot' ? '' : fab ? `<button class="fab" data-go="${fab.go}" aria-label="${fab.label}">${fab.icon}</button>` : `<button class="fab" data-go="#/bot" aria-label="עוזר">${ICON.bot}</button>`}
  <nav class="bottom">
    <button class="${tab === 'home' ? 'on' : ''}" data-go="#/">${ICON.home}<span>בית</span></button>
    <button class="${tab === 'schedule' ? 'on' : ''}" data-go="#/schedule">${ICON.cal}<span>לוח משחקים</span></button>
    <button class="${tab === 'calendar' ? 'on' : ''}" data-go="#/calendar">${ICON.calendarSm}<span>יומן</span></button>
    <button class="${tab === 'contacts' ? 'on' : ''}" data-go="#/contacts">${ICON.people}<span>אנשי קשר</span></button>
    <button class="${tab === 'openings' ? 'on' : ''}" data-go="#/openings">${ICON.search}<span>דרושים</span></button>
  </nav>`;
  if (morphNext && $app.firstElementChild) { const t = document.createElement('div'); t.innerHTML = html; morphChildren($app, t); }
  else $app.innerHTML = html;
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-go],[data-act]');
  if (!el) return;
  if (el.dataset.go) { e.preventDefault(); go(el.dataset.go); return; }
  if (el.dataset.act === 'back') { if (el.dataset.to) location.replace(el.dataset.to); else history.length > 1 ? history.back() : go('#/'); return; }
  const fn = actions[el.dataset.act];
  if (fn) { e.preventDefault(); fn(el); }
});
const actions = {};

function toast(msg) {
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}

function modal(html) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" role="dialog"><button class="mx" data-close aria-label="סגירה" title="סגירה">✕</button>${html}</div>`;   /* ✕ closes every window */
  bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) bg.remove(); });
  document.body.appendChild(bg);
  return bg;
}

// ---------------------------------------------------------------- views
route(/^\/?$/, () => {
  const mine = S.players.filter((p) => p.kind === 'mine'), tracked = S.players.filter((p) => p.kind === 'tracked');
  const now = new Date();
  shell('', `
  <div class="stack">
    <div><div class="muted" style="font-size:13px">${now.toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Jerusalem' })}</div>
    <div class="num" style="font-size:${S.me?.name ? 42 : 52}px;line-height:1.05">${greeting()}${S.me?.name ? `, ${esc(String(S.me.name).split(' ')[0])}` : ''}</div></div>
    ${!S.players.length ? `<div class="card" style="padding:16px;display:flex;flex-direction:column;gap:8px;border:1px solid var(--lime)">
      <b style="font-size:16px">ברוך הבא! 👋 בוא נוסיף את השחקן הראשון</b>
      <span style="font-size:14px;line-height:1.6">1. פתח באתר ההתאחדות את דף השחקן והעתק את הקישור.<br>2. לחץ על כפתור העוזר (הבועה הירוקה למטה) והדבק את הקישור.<br>3. כתוב אם הוא <b>שחקן שלי</b> או <b>במעקב</b>.</span>
      <span class="muted" style="font-size:12.5px">תוך כ־20 דקות כל הנתונים שלו נטענים: משחקים, דקות, שערים, עונות קודמות, והתראות.</span>
      <button class="btn" data-go="#/bot">לעוזר ←</button>
      ${'Notification' in window && Notification.permission !== 'granted' ? `<span style="font-size:14px;line-height:1.6;margin-top:6px">🔔 וכדי לקבל התראות לטלפון (הרכבים, שערים, ביטולים):</span>
      <button class="btn2" data-act="enablePush">הפעלת התראות לטלפון</button>` : ''}</div>` : ''}
    <div class="grid2">
      <button data-go="#/mine" style="text-align:right;border:0;border-radius:22px;background:var(--lime);color:var(--bg);padding:16px;height:168px;display:flex;flex-direction:column;justify-content:space-between">
        <span style="font-size:13px;font-weight:700">שחקנים שלי</span><span class="num" style="font-size:88px">${mine.length}</span><span style="font-size:12px;font-weight:600">לפי שנתונים ←</span></button>
      <button data-go="#/tracked" class="pitch" style="text-align:right;border:1px solid rgba(255,255,255,.1);border-radius:22px;padding:16px;height:168px;display:flex;flex-direction:column;justify-content:space-between">
        <span style="font-size:13px;font-weight:700">שחקנים במעקב</span><span class="num" style="font-size:88px;color:var(--lime)">${tracked.length}</span><span class="muted" style="font-size:12px;font-weight:600">כל השחקנים ←</span></button>
    </div>
    <button data-go="#/windows" class="htile">
      <span class="htile-ic">${ICON.transfer}</span>
      <span style="flex:1;min-width:0"><b>חלונות העברות</b><span id="winNext" class="htile-sub" style="color:var(--lime)">מועדים לפי ליגה ושנתון</span></span>
      <span class="htile-go">←</span></button>
    <button data-go="#/regs" class="htile">
      <span class="htile-ic">${ICON.book}</span>
      <span style="flex:1;min-width:0"><b>תקנונים</b><span class="htile-sub muted">רישום, קטינים, סוכנים, חוזים ומחלוקות</span></span>
      <span class="htile-go">←</span></button>
    <button data-go="#/comp" class="htile">
      <span class="htile-ic" style="font-size:22px">🧮</span>
      <span style="flex:1;min-width:0"><b>מחשבון דמי השבחה</b><span class="htile-sub muted">פיצוי בגין קידום ואימון – לשחקן שלך או חישוב ידני</span></span>
      <span class="htile-go">←</span></button>
    <button data-go="#/scout" class="htile">
      <span class="htile-ic">${ICON.scout}</span>
      <span style="flex:1;min-width:0"><b>סקאוטינג</b><span class="htile-sub muted">כל שחקני הנוער והנערים – דקות, שערים ושנתון</span></span>
      <span class="htile-go">←</span></button>
    <p class="sec">היום</p>
    <div id="today" class="stack"><div class="spinner"></div></div>
  </div>`);
  loadToday(); loadWindowsHint();
});

// ---------------------------------------------------------------- training compensation ("דמי השבחה")
// תקנון מעמד והעברות שחקנים קטינים, פרק 4 + תוספת שנייה. Amounts per full training year (age 12…17), before the yearly CPI update (1 June).
const COMP_TABLE = {
  '1': [7375, 7375, 28125, 37500, 48875, 58250], '2': [5364, 5364, 16903, 22538, 28173, 33807],
  '3': [2634, 2634, 7903, 10538, 13173, 15807], '4': [1527, 1527, 4583, 6111, 7638, 9166],
  academy: [6369, 6369, 22514, 30019, 38524, 46028],
};
const CAT_NAME = { '1': 'קטגוריה 1', '2': 'קטגוריה 2', '3': 'קטגוריה 3', '4': 'קטגוריה 4', academy: 'אקדמיה' };
// the amounts are linked to the CPI every 1 June (תוספת שנייה, הוראות כלליות 6). The IFA has not published an updated table;
// by the rule, 1.6.2026 = the known index then (April 2026) against the known index on 1.6.2025 (April 2025): +1.9% (הלמ"ס).
const CPI_STEPS = [{ from: '2026-06-01', pct: 1.9, why: 'מדד אפריל 2026 לעומת אפריל 2025' }];
function cpiNote(total, date) {
  const st = CPI_STEPS.filter((x) => (date || todayIso()) >= x.from); if (!st.length || !total) return '';
  const f = st.reduce((a, x) => a * (1 + x.pct / 100), 1);
  return `<span class="muted" style="font-size:12px;line-height:1.5">בהצמדה למדד (התקנון מעדכן את הסכומים כל 1 ביוני; ${st.map((x) => `+${x.pct}% – ${x.why}`).join(', ')}): בערך <b>${shekel(total * f)}</b>. ההתאחדות לא פרסמה טבלה מעודכנת, לכן הסכום הראשי לפי הטבלה שבתקנון.</span>`;
}
const CAT_RANK = { '1': 1, academy: 1.5, '2': 2, '3': 3, '4': 4 };   // higher = lower category
const shekel = (n) => '₪' + Math.round(n).toLocaleString('he-IL');
const dayMs = 864e5, dd = (s) => new Date(s + 'T12:00:00Z');
const isoOf = (d) => d.toISOString().slice(0, 10);
// "הפועל עירוני כרמיאל 2" = "הפועל עירוני כרמיאל"; "מכבי הרצליה ליאור אסולין" = "מכבי הרצליה"
const clubBase = (n) => clubKey(n).replace(/\s\d+(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
const sameClub = (a, b) => { const x = clubBase(a), y = clubBase(b); return !!x && !!y && (x === y || x.startsWith(y + ' ') || y.startsWith(x + ' ') || clubId(a) === clubId(b)); };
const clubCat = (name) => { const k = clubBase(name); if (!k) return ''; const cc = S.clubCats || {};
  if (cc[k]) return cc[k]; const hit = Object.keys(cc).find((x) => sameClub(x, k)); return hit ? cc[hit] : ''; };

// ---- a club's category estimated by the IFA's own formula (תוספת ראשונה), from the youth leagues the app scans.
// The IFA publishes the official classification each year (final on 1 June); this is an estimate from part of the formula.
const CITIES = ['ירושלים', 'חיפה', 'נתניה', 'אשדוד', 'אשקלון', 'הרצליה', 'רעננה', 'חדרה', 'סכנין', 'עכו', 'נהריה', 'טבריה', 'עפולה', 'כרמיאל', 'רחובות', 'חולון', 'יבנה', 'שפרעם', 'נשר', 'דימונה', 'אילת', 'באר שבע', 'פתח תקווה', 'ראשון לציון', 'רמת השרון', 'נוף הגליל', 'תל אביב', 'קרית שמונה', 'כפר סבא', 'נוה יוסף', 'נהלל יזרעאל', 'רמת גן', 'קרית גת',
  'קרית אתא', 'קרית ביאליק', 'קרית מוצקין', 'קרית ים', 'קרית אונו', 'קרית מלאכי', 'נס ציונה', 'הוד השרון', 'מעלה אדומים', 'בית שמש', 'ראש העין', 'אור יהודה', 'גבעת שמואל',
  'כפר קאסם', 'כפר יונה', 'כפר קרע', 'כפר מנדא', 'מגדל העמק', 'טירת כרמל', 'עמק חפר', 'בת ים', 'בני ברק', 'רמת ישראל', 'דיר חנא', 'דיר אל אסד', 'מג\'ד אל כרום', 'אום אל פחם', 'נצרת עילית', 'בית שאן', 'זכרון יעקב', 'ג\'סר א זרקא'];
const CLUB_SPONSORS = new Set(['איתוראן', 'ע']);   // words inside a club's name that are not the club ('ע' = עירוני)
const CLUB_TYPES = new Set(['הפועל', 'מכבי', 'ביתר', 'בני', 'הכח', 'אליצור', 'ס', 'אס', 'איחוד', 'ספורטינג', 'צעירי', 'עירוני']);
function clubId(name) {
  let s = String(name || '').replace(/[״“”]/g, '"').replace(/[׳’]/g, "'").replace(/כפ"ס/g, 'כפר סבא').replace(/י-ם/g, 'ירושלים').replace(/ראשל'צ/g, 'ראשון לציון').replace(/ת'א/g, 'תל אביב')
    .replace(/פתח תקוה/g, 'פתח תקווה').replace(/יזראעל/g, 'יזרעאל').replace(/\//g, ' ');
  const w = clubKey(s).replace(/\s\d+(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (!w.length) return '';
  // the city right after the type (multi-word cities as one); sponsor words before it are skipped ("הפועל איתוראן קרית שמונה")
  const cityAt = (i) => { while (i < w.length - 1 && CLUB_SPONSORS.has(w[i])) i++; const rest = w.slice(i).join(' ');
    return CITIES.find((x) => rest === x || rest.startsWith(x + ' ')) || w[i] || ''; };
  if (CLUB_TYPES.has(w[0])) { let i = 1; if (w[i] === 'עירוני' && w.length > 2) i++; return [w[0], cityAt(i)].filter(Boolean).join(' '); }
  return cityAt(0);
}
const LEVEL_PTS = { 'נוער': { 'על': 15, 'לאומית': 8, 'ארצית': 4, 'מחוזית': 1 }, "נערים א'": { 'על': 15, 'לאומית': 8, 'ארצית': 4, 'מחוזית': 1 },
  "נערים ב'": { 'על': 12, 'לאומית': 6, 'ארצית': 3, 'מחוזית': 1 }, "נערים ג'": { 'על': 12, 'לאומית': 6, 'ארצית': 3, 'מחוזית': 1 } };
async function loadCatEstimates() {
  if (!S.offCats) { const { data } = await sb.from('club_categories_official').select('season,valid_from,valid_to,rank,club_no,club,category,total,details'); S.offCats = data || []; S._offMemo = {}; }
  if (S.catEst) return;
  const { data } = await sb.rpc('scout_team_levels');
  const clubs = {};
  for (const r of data || []) {
    const id = clubId(r.team); if (!id) continue;
    const pts = (LEVEL_PTS[r.age] || {})[r.level] || 0;
    const c = clubs[id] = clubs[id] || { id, by: {}, names: new Set() };
    c.names.add(r.team);
    if (!c.by[r.age] || pts > c.by[r.age].pts) c.by[r.age] = { pts, level: r.level };   // the highest team in each age group
  }
  const list = Object.values(clubs).map((c) => ({ ...c, pts: Object.values(c.by).reduce((a, x) => a + x.pts, 0) })).sort((a, b) => b.pts - a.pts);
  // places 1–15 → 1, 16–35 → 2, 36–60 → 3, the rest → 4; equal points share the higher category
  list.forEach((c, i) => { const first = list.findIndex((x) => x.pts === c.pts); c.rank = first + 1; c.cat = c.rank <= 15 ? '1' : c.rank <= 35 ? '2' : c.rank <= 60 ? '3' : '4'; });
  S.catEst = Object.fromEntries(list.map((c) => [c.id, c]));
  const offNow = offSeasonAt();
  S.clubNames = [...new Set([...(S.offCats || []).filter((r) => r.season === offNow && !OFF_SPECIAL.test(r.club)).map((r) => r.club),
    ...list.flatMap((c) => [...c.names].map((n) => clubKey(n).replace(/\s\d+(?=\s|$)/g, '')))])].sort();
}
// the estimate for a club name (null when the club has no team in the scanned leagues → only district leagues → category 4)
function catEstimate(name) {
  if (!S.catEst || !name) return null;
  const e = S.catEst[clubId(name)];
  if (e) return e;
  return { id: clubId(name), cat: '4', pts: 0, rank: null, by: {}, none: true };
}
const estText = (e) => !e ? '' : e.none ? 'אין לקבוצה קבוצות נוער / נערים בליגות הארציות (על, לאומית, ארצית) – לכן קטגוריה 4.'
  : `${Object.entries(e.by).map(([a, x]) => `${a} – ${x.level} (${x.pts})`).join(' · ')} = ${e.pts} נק', מקום ${e.rank} → ${CAT_NAME[e.cat]}.`;
// ---- the IFA's official classification (its published PDF, loaded weekly by the server): club → place, points, category
const OFF_SPECIAL = /ותיקי|נערות|נשים|קט-רגל|אולמות/;
const OFF_GENERIC = new Set(['מועדון', 'ספורט', 'כדורגל', 'אגודת', 'נוער', 'נערות', 'עירוני', 'ע']);
// the IFA's short forms in team names → the club's full name ("ס. נס ציונה" = "סקציה נס ציונה", "א.ס." = "אגודת ספורט")
const offNorm = (s) => ` ${String(s || '')} `.replace(/(\s)מ\.כ\.?ע\.?(?=\s|[א-ת])/g, '$1מועדון כדורגל עירוני ').replace(/(\s)מ\.(?:כדורגל|כ\.?)(?=\s|[א-ת])/g, '$1מועדון כדורגל ')
  .replace(/(\s)מ\.ס\.?(?=\s|[א-ת])/g, '$1מועדון ספורט ').replace(/(\s)א\.ס\.?(?=\s|[א-ת])/g, '$1אגודת ספורט ').replace(/^\s+ס\.\s*/, 'סקציה ').replace(/^\s+ע\.\s*/, 'עירוני ')
  .replace(/\s+/g, ' ').trim();
const offKind = (s) => (/(^|\s)(מ\.ס\.?|מועדון ספורט)(\s|$)/.test(s) ? 'ms' : /(^|\s)(מ\.כ\.?|מ\.כדורגל|מועדון כדורגל)(\s|$)/.test(s) ? 'mk' : '');
const offTokens = (s) => new Set(clubKey(String(s || '').replace(/\((נוער|נערות|קט-רגל)\)/g, ' ').replace(/פתח-תקוה|פתח תקוה/g, 'פתח תקווה').replace(/יזראעל/g, 'יזרעאל'))
  .replace(/\s\d+(?=\s|$)/g, ' ').split(' ').filter((w) => w && !OFF_GENERIC.has(w)));
const offSeasons = () => [...new Map((S.offCats || []).map((r) => [r.season, { season: r.season, from: r.valid_from, to: r.valid_to }])).values()].sort((a, b) => a.from.localeCompare(b.from));
// the classification in force on a date (after the last one ends: the last one, until the IFA publishes the next)
function offSeasonAt(date) {
  const ss = offSeasons(); if (!ss.length) return null; const d = date || todayIso();
  return (ss.find((x) => x.from <= d && d <= x.to) || (d > ss[ss.length - 1].to ? ss[ss.length - 1] : null) || {}).season || null;
}
// the official club for a team name as the IFA writes it ("הפועל איתוראן קריית שמונה" → "הפועל קרית שמונה")
function officialClub(name, season) {
  if (!name || !season || !S.offCats) return null;
  const memo = (S._offMemo = S._offMemo || {}), mk = season + '|' + name;
  if (mk in memo) return memo[mk];
  const raw = offNorm(name), pool = S.offCats.filter((r) => r.season === season && (!OFF_SPECIAL.test(r.club) || OFF_SPECIAL.test(raw)));
  const id = clubId(raw), kind = offKind(raw), tk = offTokens(raw);
  const overlap = (r) => { let n = 0; const ot = offTokens(r.club); for (const w of ot) if (tk.has(w)) n++; return [n, ot.size]; };
  let cands = pool.filter((r) => clubId(r.club) === id);
  if (!cands.length) cands = pool.filter((r) => { const [n, size] = overlap(r); return n >= 2 && n === size; });   // every word of the club's name is in the team's name
  const score = (r) => { const [n, size] = overlap(r); return n * 2 - (size - n) + (kind && offKind(r.club) === kind ? 3 : 0); };
  cands.sort((a, b) => score(b) - score(a) || a.rank - b.rank);
  return (memo[mk] = cands[0] || null);
}
// the same club in another season's classification (by its IFA club number, else by name)
function officialIn(name, season) {
  const cur = officialClub(name, offSeasonAt()) || null;
  return (cur && (S.offCats || []).find((r) => r.season === season && r.club_no === cur.club_no)) || officialClub(name, season);
}
// the category to use: a category the agent picked now → the IFA's official list → one an agent saved → the estimate
function clubCatInfo(name, date) {
  if (!name) return { cat: '', src: '' };
  const ov = ((S.ui || {}).catOverride || {})[clubBase(name)];
  if (ov) return { cat: ov, src: 'manual' };
  const season = offSeasonAt(date), off = season && officialClub(name, season);
  if (off) return { cat: off.category, src: 'official', off };
  const saved = clubCat(name);
  if (saved) return { cat: saved, src: 'saved' };
  const e = catEstimate(name);
  return e ? { cat: e.cat, src: 'est', est: e } : { cat: '', src: '' };
}
// a category picked by hand: for a club on the official list only for now (the list is the IFA's); otherwise saved for everyone
function pickCat(name, v) {
  const key = clubBase(name); if (!key || !v) return;
  if (officialClub(name, offSeasonAt())) { ((S.ui.catOverride = S.ui.catOverride || {}))[key] = v; return; }
  (S.clubCats = S.clubCats || {})[key] = v;
  sb.from('club_categories').upsert({ key, category: v, updated_at: new Date().toISOString() }).then(() => {});
}
// סעיף 19(ג): the transferring club's last 30 league games (this season and back), the player's share of their minutes.
// No stoppage time (minutes capped at the game length); games marked "לא נספר" (injury, suspension…) are left out; loan seasons elsewhere are not the club's.
// When the league publishes no minutes (children leagues) the rule counts games he took part in instead.
function last30(p, club) {
  const sids = [...new Set(S.seasons.filter((r) => r.player_id === p.id && sameClub(r.team_name, club)).map((r) => r.season_id))];
  if (sameClub(p.team_name, club) && !sids.includes(p.current_season_id)) sids.push(p.current_season_id);
  const loanSince = p.transfer_status === 'loan' && p.loan_start ? p.loan_start : '';
  let list = [];
  for (const sid of sids) {
    const L = gameLength(p, sid) || 0;
    for (const g of teamGames(p, sid)) {
      if (g.status !== 'final' || (g.competition && g.competition !== 'league')) continue;
      if (loanSince && sid === p.current_season_id && !sameClub(p.team_name, club) && g.game_date >= loanSince) continue;
      list.push({ g, L, gp: S.gp.find((x) => x.game_id === g.id && x.player_id === p.id) });
    }
  }
  list = list.filter((r) => !(r.gp && r.gp.excluded_from_contract)).sort((a, b) => b.g.game_date.localeCompare(a.g.game_date)).slice(0, 30);
  if (!list.length) return null;
  const noMin = list.some((r) => r.gp && r.gp.status === 'played') || list.some((r) => !r.L);
  const took = list.filter((r) => r.gp && ['starter', 'sub_in', 'played'].includes(r.gp.status) && (r.gp.status === 'played' || (r.gp.minutes || 0) > 0)).length;
  const n = list.length, base = { games: n, took, from: list[n - 1].g.game_date, to: list[0].g.game_date };
  // fewer than 30 games known (he joined lately / older games not loaded): the missing ones can only lower his share,
  // so under 25% is sure; 25%+ is sure only if it holds even with the missing games counted as 0
  const verdict = (pct, low) => (pct < 25 ? 'yes' : low >= 25 ? 'no' : 'unsure');
  if (noMin) { const pct = (100 * took) / n; return { ...base, byGames: true, pct, ex: verdict(pct, (100 * took) / 30 * (n >= 30 ? 30 / n : 1)) }; }
  const played = list.reduce((a, r) => a + Math.min(r.gp ? r.gp.minutes || 0 : 0, r.L), 0), possible = list.reduce((a, r) => a + r.L, 0);
  const pct = (100 * played) / possible, low = n >= 30 ? pct : (100 * played) / (possible + (30 - n) * (possible / n));
  return { ...base, played, possible, byGames: false, pct, ex: verdict(pct, low) };
}
// a player's details for the calculator, from what the app knows (all can be changed on the screen)
function compFromPlayer(p) {
  const today = todayIso();
  const birth = p.birth_date || (p.birth_month_year ? (() => { const [m, y] = p.birth_month_year.split('/'); return `${y}-${m.padStart(2, '0')}-15`; })() : '');
  const rows = S.seasons.filter((s) => s.player_id === p.id).sort((a, b) => a.season_id - b.season_id);
  const loan = p.transfer_status === 'loan' && p.loan_from;
  const from = loan ? p.loan_from : p.team_name;
  const startOf = (r) => `${String(r.season_label || '').slice(0, 4) || (2000 + r.season_id - 2)}-07-01`;
  const periods = [];
  // the seasons in a row with the transferring club, going back (on loan: before the loan, with the lending club)
  let first = null, started = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const same = sameClub(rows[i].team_name, from);
    if (!same) { if (loan && !started && rows[i].season_id === p.current_season_id) continue; break; }   // this season's row is the borrowing club
    if (first && first.season_id - rows[i].season_id > 1) break;   // a season missing in between
    first = rows[i]; started = true;
  }
  const nowRow = rows.find((r) => r.season_id === p.current_season_id) || rows[rows.length - 1];
  periods.push({ from: first ? startOf(first) : nowRow ? startOf(nowRow) : today, to: today, loan: false });
  if (loan && p.loan_start) periods.push({ from: p.loan_start, to: today, loan: true });   // on loan: not counted
  // under 50% of the minutes in a training year (calendar year): from the seasons the app has minutes for
  const low = {}, hint = {};
  for (const r of rows) {
    const st = stats(p, r.season_id); if (st.pct == null || !st.games) continue;
    const y0 = +String(r.season_label || '').slice(0, 4); if (!y0) continue;
    for (const y of [y0, y0 + 1]) if (y <= +today.slice(0, 4)) (hint[y] = hint[y] || []).push(Math.round(st.pct));
  }
  for (const y of Object.keys(hint)) low[y] = hint[y].reduce((a, b) => a + b, 0) / hint[y].length < 50;
  const cur = stats(p, p.current_season_id);
  const l30 = from ? last30(p, from) : null;
  const fi = clubCatInfo(from);
  return { mode: 'player', pid: p.id, name: p.name, birth, decisive: today, fromClub: from || '', fromCat: fi.cat, fromSrc: fi.src, toClub: '', toCat: '', toSrc: '',
    periods, low, hint, fees: {}, ex25: l30 ? l30.ex === 'yes' : !loan && cur.pct != null && cur.games >= 5 && cur.pct < 25,
    ex25hint: l30 ? Math.round(l30.pct) : !loan && cur.pct != null && cur.games ? Math.round(cur.pct) : null, l30, loanNote: !!loan };
}
const compBlank = () => ({ mode: 'manual', pid: null, name: '', birth: '', decisive: todayIso(), fromClub: '', fromCat: '', toClub: '', toCat: '',
  periods: [{ from: '', to: todayIso(), loan: false }], low: {}, hint: {}, fees: {}, ex25: false, ex25hint: null });

// the calculation (פרק 4, סעיפים 18–33 + תוספת שנייה)
function compCalc(c) {
  const out = { total: 0, rows: [], exempt: [], missing: [], notes: [] };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.birth || '')) out.missing.push('תאריך לידה');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.decisive || '')) out.missing.push('מועד המעבר');
  if (!c.fromCat) out.missing.push('הקטגוריה של הקבוצה המעבירה');
  if (!c.toCat) out.missing.push('הקטגוריה של הקבוצה הקולטת');
  const per = (c.periods || []).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.from || '') && /^\d{4}-\d{2}-\d{2}$/.test(x.to || '') && x.to >= x.from);
  if (!per.some((x) => !x.loan)) out.missing.push('התקופה בקבוצה המעבירה');
  if (out.missing.length) return out;
  const b = dd(c.birth), m = dd(c.decisive), by = b.getUTCFullYear();
  const age = m.getUTCFullYear() - by - ((m.getUTCMonth() < b.getUTCMonth() || (m.getUTCMonth() === b.getUTCMonth() && m.getUTCDate() < b.getUTCDate())) ? 1 : 0);
  out.age = age;
  // exemptions (סעיף 19)
  if (age < 12) out.exempt.push('לשחקן לא מלאו 12 במועד המעבר (סעיף 19(א))');
  const own = per.filter((x) => !x.loan);
  const seasons = new Set(); for (const x of own) for (let t = dd(x.from); t <= dd(x.to) && t <= m; t = new Date(t.getTime() + 20 * dayMs)) seasons.add(t.getUTCMonth() >= 6 ? t.getUTCFullYear() : t.getUTCFullYear() - 1);
  if (seasons.size < 2) out.exempt.push('השחקן רשום בקבוצה המעבירה פחות משתי עונות רצופות (סעיף 19(ב))');
  if (c.ex25) out.exempt.push('השחקן שיחק פחות מ־25% מהדקות ב־30 משחקי הליגה האחרונים (סעיף 19(ג))');
  const toRank = CAT_RANK[c.toCat], fromRank = CAT_RANK[c.fromCat];
  const lower = toRank >= fromRank ? c.toCat : c.fromCat;   // the lower of the two categories
  const older = age >= 15;
  const pct = !older ? 1 : c.toCat === '1' || c.toCat === 'academy' ? 1 : c.toCat === '2' ? 0.7 : c.toCat === '3' ? 0.35 : 0;
  if (older && c.toCat === '4') out.exempt.push('השחקן בן 15 ומעלה ועובר לקבוצה בקטגוריה 4 – אין פיצוי (תוספת שנייה)');
  const feesCount = !older || (c.fromCat === '1' && c.toCat === '1');
  // the category of each club in each training year: the classification in force on that day (תוספת שנייה, הוראות כלליות 2);
  // a day with no classification (before 4.6.2025) → the clubs' categories now. A category picked by hand counts for all years.
  const curSeason = offSeasonAt(c.decisive), segs = offSeasons();
  const catIn = (side, season) => {
    const now = c[side + 'Cat'];
    if (!season || season === curSeason || c[side + 'Src'] === 'manual' || c[side + 'Src'] === 'saved') return now;
    const o = officialIn(c[side + 'Club'], season); return (o && o.category) || now;
  };
  const lowerOf = (f, t) => (CAT_RANK[t] >= CAT_RANK[f] ? t : f);
  const inPer = (t, x) => t >= dd(x.from).getTime() && t <= dd(x.to).getTime();
  const loans = per.filter((z) => z.loan);
  // training years: the calendar years from the year he turns 12 to the year he turns 17 (סעיף 28)
  for (let y = by + 12; y <= Math.min(by + 17, m.getUTCFullYear()); y++) {
    const ys = dd(`${y}-01-01`), ye = new Date(Math.min(dd(`${y}-12-31`).getTime(), m.getTime()));
    const yearDays = (dd(`${y + 1}-01-01`) - ys) / dayMs;
    // day by day: registered with the club (not on loan – סעיף 32), and under which classification
    const bySeason = {};
    for (let t = ys.getTime(); t <= ye.getTime(); t += dayMs) {
      if (!own.some((x) => inPer(t, x)) || loans.some((x) => inPer(t, x))) continue;
      const iso = new Date(t).toISOString().slice(0, 10), sg = segs.find((x) => x.from <= iso && iso <= x.to);
      const k = sg ? sg.season : ''; bySeason[k] = (bySeason[k] || 0) + 1;
    }
    const ageY = y - by;
    const parts = [];   // one part per category (seasons with the same category together)
    for (const [season, d] of Object.entries(bySeason)) { const lw = lowerOf(catIn('from', season), catIn('to', season)), hit = parts.find((x) => x.lower === lw);
      if (hit) { hit.days += d; hit.season = ''; } else parts.push({ season, days: d, lower: lw, full: COMP_TABLE[lw][ageY - 12] }); }
    if (parts.length === 1) parts[0].season = '';
    const days = Math.min(yearDays, parts.reduce((a2, x) => a2 + x.days, 0));
    let amount = parts.reduce((a2, x) => a2 + x.full * (x.days / yearDays), 0);
    const low = !!(c.low || {})[y]; if (low) amount *= 0.5;
    amount *= pct;
    const fee = feesCount ? +((c.fees || {})[y] || 0) : 0;
    amount = Math.max(0, amount - fee);
    const one = parts.length === 1 ? parts[0] : null;
    out.rows.push({ y, ageY, days, yearDays, parts, full: one ? one.full : null, lower: one ? one.lower : lower, low, fee, amount });
  }
  if (out.rows.some((r) => r.parts.some((x) => x.season && x.season !== curSeason && x.lower !== lower)))
    out.notes.push('בשנות אימון שבהן היה בתוקף סיווג אחר, הסכום לפי הקטגוריות של אותו סיווג.');
  out.lower = lower; out.pct = pct; out.older = older;
  out.total = out.exempt.length ? 0 : out.rows.reduce((a, r) => a + r.amount, 0);
  out.notes.push(older ? `השחקן בן ${age}: הסכום לפי ${CAT_NAME[lower]} (הנמוכה מבין שתי הקבוצות), ${Math.round(pct * 100)}% לפי הקטגוריה של הקבוצה הקולטת.`
    : `השחקן בן ${age}: הסכום לפי ${CAT_NAME[lower]} – הנמוכה מבין הקבוצה המעבירה והקולטת.`);
  return out;
}

route(/^\/comp(?:\/(\d+))?$/, async (mm) => {
  if (!morphNext) shell('מחשבון דמי השבחה', '<div class="spinner"></div>', { back: '#/' });
  if (!(await compGate())) return;
  if (!S.clubCats) { const { data } = await sb.from('club_categories').select('key,category'); S.clubCats = Object.fromEntries((data || []).map((x) => [x.key, x.category])); }
  await loadCatEstimates();
  const p = mm[1] && playerById(mm[1]);
  if (p && S.comp?.pid !== p.id) S.comp = compFromPlayer(p);
  if (!S.comp) S.comp = S.players.some((x) => x.kind === 'mine') ? { ...compBlank(), mode: 'player' } : compBlank();   // first: "my player"
  drawComp();
});
// under a category: where it came from (set by an agent / estimated, and how)
function catNote(club, src, date) {
  if (!club) return '';
  if (src === 'manual') return '<span class="muted" style="font-size:12px">✏️ נבחר ידנית לחישוב הזה.</span>';
  if (src === 'saved') return '<span class="muted" style="font-size:12px">✔︎ נקבע ידנית ונשמר לקבוצה.</span>';
  const season = offSeasonAt(date), o = season && officialClub(club, season);
  if (o) {
    const d = o.details || {}, n = S.offCats.filter((r) => r.season === season).length;
    const parts = [['בוגרים', d.seniors], ['נוער', d.youth], ["נערים א'", d.boys_a], ["נערים ב'", d.boys_b], ["נערים ג'", d.boys_c], ['מאמנים', d.coaches], ['בעלי תפקידים', d.staff],
      ['מספר שחקנים', d.players_count], ['שחקני נבחרות', (d.nat_senior || 0) + (d.nat_young || 0) + (d.nat_points || 0) + (d.academy || 0)], ['היסטוריית נבחרות', (d.hist_senior || 0) + (d.hist_young || 0)]]
      .filter(([, v]) => v != null).map(([k, v]) => `${k} ${v}`).join(' · ');
    return `<span style="font-size:12px;line-height:1.55;color:var(--lime)">✔︎ הסיווג הרשמי של ההתאחדות לעונת ${esc(season)}: <b>${esc(o.club)}</b> – מקום ${o.rank} מתוך ${n}, ${o.total} נק' → ${CAT_NAME[o.category]}.</span>
      <span class="muted" style="font-size:11.5px;line-height:1.5">הניקוד: ${parts}. לא הקבוצה הנכונה? בחר קטגוריה ידנית.</span>`;
  }
  const e = catEstimate(club); if (!e) return '';
  return `<span style="font-size:12px;line-height:1.5;color:#F5C542">≈ לא נמצאה ברשימה הרשמית של ההתאחדות. הערכה לפי חלק מהנוסחה (רמת ליגות הנוער והנערים): ${esc(estText(e))} אם הקטגוריה ידועה לך, בחר ידנית.</span>`;
}
function drawComp() {
  const el = document.querySelector('main'); if (!el || !location.hash.startsWith('#/comp')) return;
  const c = S.comp, r = compCalc(c), mine = S.players.filter((p) => p.kind === 'mine' && p.active !== false);
  const catSel = (k) => `<select class="field" data-c="${k}"><option value="">בחר קטגוריה…</option>${Object.entries(CAT_NAME).map(([v, l]) => `<option value="${v}" ${c[k] === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const result = r.missing.length
    ? `<div class="card" style="padding:16px;display:flex;flex-direction:column;gap:6px"><b style="font-size:15px">חסר כדי לחשב:</b><span class="muted" style="font-size:14px">${r.missing.join(' · ')}</span></div>`
    : `<div class="card" style="padding:16px;display:flex;flex-direction:column;gap:8px;border:1px solid var(--lime)">
        <span class="muted" style="font-size:13px">${c.name ? esc(c.name) + ' · ' : ''}פיצוי בגין קידום ואימון</span>
        <span class="num" style="font-size:52px;line-height:1;color:var(--lime)">${shekel(r.total)}</span>
        ${r.exempt.length ? `<span style="font-size:14px;color:#F5C542;font-weight:700">אין פיצוי:</span>${r.exempt.map((x) => `<span style="font-size:13.5px">• ${x}</span>`).join('')}` : ''}
        ${cpiNote(r.total, c.decisive)}
        <span class="muted" style="font-size:12.5px;line-height:1.5">${r.notes.join(' ')}</span>
        <div style="display:flex;flex-direction:column;gap:4px;margin-top:4px">${r.rows.filter((x) => x.days).map((x) => `<div style="display:flex;gap:8px;font-size:13px;align-items:baseline">
          <b style="width:44px">${x.y}</b><span class="muted" style="flex:1">גיל ${x.ageY} · ${x.parts.map((q) => `${CAT_NAME[q.lower]}${x.parts.length > 1 ? ` ${q.days} ימים` : ''}`).join(' + ')} · ${x.days === x.yearDays ? 'שנה מלאה' : `${x.days} ימים`}${x.low ? ' · 50% (פחות מחצי מהדקות)' : ''}${x.fee ? ` · פחות דמי חבר ${shekel(x.fee)}` : ''}</span>
          <b>${shekel(x.amount)}</b></div>`).join('')}</div>
        <span class="muted" style="font-size:11.5px;line-height:1.5">לפי תקנון מעמד והעברות שחקנים קטינים, פרק 4 והתוספת השנייה. הסכומים לפני עדכון המדד השנתי (1 ביוני). זה חישוב עזר – ההכרעה של ההתאחדות לפי הרישומים שלה.</span>
      </div>`;
  const years = (() => { const by = /^\d{4}/.test(c.birth) ? +c.birth.slice(0, 4) : null; if (!by) return []; const ys = []; for (let y = by + 12; y <= Math.min(by + 17, +c.decisive.slice(0, 4)); y++) ys.push(y); return ys; })();
  el.innerHTML = `<div class="stack">
    <div class="seg"><button class="${c.mode === 'player' ? 'on' : ''}" data-act="compMode" data-v="player">⚽ שחקן שלי</button><button class="${c.mode === 'manual' ? 'on' : ''}" data-act="compMode" data-v="manual">✏️ חישוב ידני</button></div>
    ${c.mode === 'player' ? `<label class="lbl">השחקן<select class="field" data-c="pid"><option value="">בחר שחקן…</option>${mine.map((p) => `<option value="${p.id}" ${c.pid === p.id ? 'selected' : ''}>${esc(p.name)} · ${esc(p.team_name || '')}</option>`).join('')}</select></label>` : ''}
    ${c.mode === 'player' && !c.pid ? '<div class="card muted" style="padding:14px;font-size:14px">בחר שחקן, והמחשבון ימלא לבד את מה שהאפליקציה יודעת עליו.</div>' : `
    ${result}
    <div class="card" style="padding:14px;display:flex;flex-direction:column;gap:10px">
      <b>פרטי המעבר</b>
      ${c.mode === 'manual' ? `<label class="lbl">שם השחקן (לא חובה)<input class="field" data-c="name" value="${esc(c.name)}"></label>` : ''}
      <div class="grid2"><label class="lbl">תאריך לידה<input class="field" type="date" data-c="birth" value="${esc(c.birth)}"></label>
        <label class="lbl">מועד המעבר<input class="field" type="date" data-c="decisive" value="${esc(c.decisive)}"></label></div>
      <label class="lbl">הקבוצה המעבירה (שהשחקן עוזב)<input class="field" data-c="fromClub" value="${esc(c.fromClub)}" placeholder="שם הקבוצה"></label>
      <label class="lbl" style="margin-top:-4px">הקטגוריה שלה${catSel('fromCat')}</label>${catNote(c.fromClub, c.fromSrc, c.decisive)}
      <label class="lbl">הקבוצה הקולטת (שהשחקן עובר אליה)<input class="field" data-c="toClub" value="${esc(c.toClub)}" placeholder="שם הקבוצה" list="clubList"></label>
      <datalist id="clubList">${(S.clubNames || []).map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
      <label class="lbl" style="margin-top:-4px">הקטגוריה שלה${catSel('toCat')}</label>${catNote(c.toClub, c.toSrc, c.decisive)}
      <span class="muted" style="font-size:12px;line-height:1.5">הקטגוריות נלקחות מהסיווג הרשמי שההתאחדות מפרסמת (סופי ב־1 ביוני, בתוקף 1.7–30.6). האפליקציה בודקת כל שבוע אם התפרסם סיווג חדש.</span>
    </div>
    <div class="card" style="padding:14px;display:flex;flex-direction:column;gap:8px">
      <b>התקופה בקבוצה המעבירה</b>
      ${c.mode === 'player' ? `<span class="muted" style="font-size:12px">מולא לפי העונות שהאפליקציה מכירה${c.loanNote ? ' – השחקן מושאל: תקופת ההשאלה לא נספרת' : ''}. בדוק ותקן אם צריך.</span>` : ''}
      ${c.periods.map((x, i) => `<div style="display:flex;flex-direction:column;gap:6px;padding:10px;border-radius:14px;border:1px solid ${x.loan ? '#F5C542' : 'var(--line)'}">
        <div class="grid2"><label class="lbl">מ־<input class="field" type="date" data-p="${i}" data-k="from" value="${esc(x.from)}"></label>
        <label class="lbl">עד<input class="field" type="date" data-p="${i}" data-k="to" value="${esc(x.to)}"></label></div>
        <div style="display:flex;gap:6px"><button class="btn2" style="flex:1;height:36px;font-size:12.5px;${x.loan ? 'border-color:#F5C542;color:#F5C542' : ''}" data-act="compLoan" data-i="${i}">${x.loan ? '🔁 בהשאלה – לא נספר (לחץ לשינוי)' : '✅ רשום בקבוצה (לחץ אם זו השאלה)'}</button>
        ${c.periods.length > 1 ? `<button class="btn2" style="height:36px;width:44px;padding:0" data-act="compDel" data-i="${i}" aria-label="מחיקה">✕</button>` : ''}</div></div>`).join('')}
      <button class="btn2" style="height:38px;font-size:13px" data-act="compAdd">＋ תקופה נוספת</button>
    </div>
    ${years.length ? `<div class="card" style="padding:14px;display:flex;flex-direction:column;gap:8px">
      <b>שנות אימון</b><span class="muted" style="font-size:12px">שיחק פחות מחצי מהדקות באותה שנה? הפיצוי לאותה שנה יורד ל־50%.</span>
      ${years.map((y) => `<div style="display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid var(--line)">
        <b style="width:86px;font-size:14px">${y}<span class="muted" style="display:block;font-size:12px;font-weight:600">גיל ${y - +c.birth.slice(0, 4)}</span></b>
        <label style="flex:1;display:flex;align-items:center;gap:8px;font-size:13px"><input type="checkbox" data-low="${y}" ${(c.low || {})[y] ? 'checked' : ''} style="width:20px;height:20px;flex:none">
          <span>פחות מ־50% דקות${(c.hint || {})[y] ? `<span class="muted" style="display:block;font-size:11.5px">לפי האפליקציה: ${c.hint[y].join(' / ')}%</span>` : ''}</span></label>
        <input class="field" type="number" inputmode="numeric" data-fee="${y}" value="${esc((c.fees || {})[y] || '')}" placeholder="דמי חבר ₪" style="width:96px;height:36px;font-size:12.5px;padding:0 8px"></div>`).join('')}
    </div>` : ''}
    <div class="card" style="padding:14px;display:flex;flex-direction:column;gap:8px">
      <b>פטורים</b>
      <label style="display:flex;align-items:center;gap:10px;font-size:14px"><input type="checkbox" data-c="ex25" ${c.ex25 ? 'checked' : ''} style="width:20px;height:20px">
        <span>שיחק פחות מ־25% מהדקות ב־30 משחקי הליגה האחרונים בקבוצה המעבירה${c.ex25hint != null ? ` <span class="muted" style="font-size:12px">(${c.l30 ? `לפי האפליקציה: ${c.ex25hint}% ב־${c.l30.games} משחקי ליגה${c.l30.byGames ? ', לפי מספר משחקים – אין נתוני דקות' : ''}` : `העונה לפי האפליקציה: ${c.ex25hint}%`})</span>` : ''}</span></label>
      <span class="muted" style="font-size:12px">גיל מתחת ל־12 ופחות משתי עונות בקבוצה נבדקים לבד.</span>
    </div>`}
  </div>`;
  el.querySelectorAll('[data-c]').forEach((i) => i.onchange = () => {
    const k = i.dataset.c, v = i.type === 'checkbox' ? i.checked : i.value;
    if (k === 'pid') { const p = playerById(v); S.comp = p ? compFromPlayer(p) : { ...S.comp, pid: null }; return drawComp(); }
    c[k] = v;
    if (k === 'fromClub' || k === 'toClub') { const side = k === 'fromClub' ? 'from' : 'to', ci = clubCatInfo(v, c.decisive); if (ci.cat) { c[side + 'Cat'] = ci.cat; c[side + 'Src'] = ci.src; } }
    if (k === 'decisive') for (const side of ['from', 'to']) if (c[side + 'Src'] === 'official') { const ci = clubCatInfo(c[side + 'Club'], v); if (ci.cat) c[side + 'Cat'] = ci.cat; }   // the classification in force on that day
    if (k === 'fromCat' || k === 'toCat') { const name = k === 'fromCat' ? c.fromClub : c.toClub;
      c[k === 'fromCat' ? 'fromSrc' : 'toSrc'] = name && officialClub(name, offSeasonAt()) ? 'manual' : 'saved'; if (v) pickCat(name, v); }
    drawComp();
  });
  el.querySelectorAll('[data-p]').forEach((i) => i.onchange = () => { c.periods[+i.dataset.p][i.dataset.k] = i.value; drawComp(); });
  el.querySelectorAll('[data-low]').forEach((i) => i.onchange = () => { (c.low = c.low || {})[i.dataset.low] = i.checked; drawComp(); });
  el.querySelectorAll('[data-fee]').forEach((i) => i.onchange = () => { (c.fees = c.fees || {})[i.dataset.fee] = +i.value || 0; drawComp(); });
}
actions.compMode = (el) => { S.comp = el.dataset.v === 'manual' ? compBlank() : { ...compBlank(), mode: 'player' }; drawComp(); };
actions.compAdd = () => { S.comp.periods.push({ from: '', to: S.comp.decisive || todayIso(), loan: false }); drawComp(); };
actions.compDel = (el) => { S.comp.periods.splice(+el.dataset.i, 1); drawComp(); };
actions.compLoan = (el) => { const x = S.comp.periods[+el.dataset.i]; x.loan = !x.loan; drawComp(); };
actions.compFor = (el) => { const p = playerById(el.dataset.id); if (p) { S.comp = compFromPlayer(p); go(`#/comp/${p.id}`); } };

function greeting() {
  const h = +new Date().toLocaleString('en-US', { timeZone: 'Asia/Jerusalem', hour: 'numeric', hour12: false });
  return h < 12 ? 'בוקר טוב' : h < 17 ? 'צהריים טובים' : h < 21 ? 'ערב טוב' : 'לילה טוב';
}

async function loadToday() {
  // the latest alerts that were actually sent (not ones scheduled for later, e.g. contract reminders months ahead)
  const { data } = await sb.from('notifications').select('*').or(`scheduled_for.is.null,scheduled_for.lte.${new Date().toISOString()}`).order('created_at', { ascending: false }).limit(40);
  const el = document.getElementById('today'); if (!el) return;
  const latest = (data || []).sort((x, y) => new Date(y.scheduled_for || y.created_at) - new Date(x.scheduled_for || x.created_at)).slice(0, 5);
  el.innerHTML = latest.map(alertCard).join('') || '<div class="card muted" style="padding:14px;font-size:14px">אין התראות חדשות.</div>';
}

route(/^\/mine$/, () => {
  const mine = S.players.filter((p) => p.kind === 'mine');
  const grp = (p) => p.age_group || (isLoadingPlayer(p) ? 'בטעינה' : 'אחר');
  // by age: בוגרים, נוער, נערים א' … ילדים ג' (then "בטעינה" / "אחר")
  const AGE_RANK = ['בוגרים', 'נוער', "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'", "ילדים ב'", "ילדים ג'"];
  const rank = (g) => { const i = AGE_RANK.indexOf(g); return i < 0 ? 99 : i; };
  const groups = [...new Set(mine.map(grp))].sort((a, b) => rank(a) - rank(b));
  const cur = S.ui.group && groups.includes(S.ui.group) ? S.ui.group : groups[0];
  shell('שחקנים שלי', `<div class="stack">
    <div class="scroll-x">${groups.map((g) => `<button class="chip ${g === cur ? 'on' : ''}" data-act="group" data-g="${esc(g)}">${esc(g)} · ${mine.filter((p) => grp(p) === g).length}</button>`).join('')}</div>
    ${mine.filter((p) => grp(p) === cur).sort((a, b) => (a.team_name || 'תתת').localeCompare(b.team_name || 'תתת', 'he') || (a.name || '').localeCompare(b.name || '', 'he')).map(playerCard).join('') || '<div class="muted">אין שחקנים.</div>'}
    <div style="height:70px"></div><button class="findfix" data-act="findPlayer" aria-label="חיפוש שחקן" title="חיפוש שחקן"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg></button><button class="btn addfix" data-act="addPlayer" data-kind="mine">+ הוספת שחקן</button>
  </div>`, { back: '#/' });
});
actions.tab = (el) => { location.replace(el.dataset.to); };
actions.group = (el) => { S.ui.group = el.dataset.g; render(); };

// "בלם · רגל ימין" under the player's name in the lists (what the agent entered by hand)
// "סלים עדוי (נערים ב')": the name with the player's age group, as in the day alerts
const nameAge = (p) => `${esc(p.name)}${p.age_group ? ` <span style="font-weight:600;opacity:.75">(${esc(p.age_group)})</span>` : ''}`;
// several players of the same age group: the age group once, after their names ("סלים עדוי, פואד סאלח (נערים ב')")
/* players of the same team always side by side: one group per team (and age group), names then (age) once.
   With game: the team is the side they play on; when our players are on both sides, the team is named too. */
const namesAge = (list, game, kinds) => { const groups = [];   // kinds: also mark each group ש (שחקן שלי) / מ (במעקב)
  for (const p of list.filter((x, i) => list.findIndex((y) => y.id === x.id) === i)) {   // a game stored under both teams lists a player twice
    const team = game ? (perspective(p, game).home ? game.home_team : game.away_team) : (p.team_name || ''), age = p.age_group || '';
    const kind = kinds ? p.kind : '';
    const g = groups.find((x) => x.team === team && x.age === age && x.kind === kind); if (g) g.ps.push(p); else groups.push({ team, age, kind, ps: [p] });
  }
  const sides = new Set(groups.map((g) => g.team)).size > 1 && !!game;
  return groups.map((g) => { const tag = [sides && g.team, g.age, g.kind && (g.kind === 'tracked' ? 'מ' : 'ש')].filter(Boolean).map(esc).join(', ');
    const up = game && upGame(g.ps[0], game);
    const one = g.ps.length === 1, also = (p) => (!up && game ? alsoUpTag(p) : '');
    return g.ps.map((p) => esc(p.name) + (one ? '' : also(p))).join(', ') + (tag ? ` <span style="font-weight:600;opacity:.75">(${tag})</span>` : '')
      + (one ? also(g.ps[0]) : '') + (up ? ` <span class="uptag">⬆️ משחק עם שנתון מעל (${esc(up)})</span>` : ''); }).join(sides ? '<br>' : ' · '); };
/* in the schedule, beside a player who also plays with the year above (in his recent games), on every game of his */
const alsoUpTag = (p) => { const u = upInfo(p); return u ? ` <span class="uptag">⬆️ משחק גם עם שנתון מעל (${esc(u.age)})</span>` : ''; };
/* the game is of an older age group than the player's own (he plays with the year above) -> that age group */
function upGame(p, g) {
  const mine = p && p.age_group, i = AGE_ORDER.indexOf(mine); if (i < 0) return '';
  const a = ageOfText(g.competition_name) || (perspective(p, g) && ageOfText(p.league_name));
  return a && AGE_ORDER.indexOf(a) >= 0 && AGE_ORDER.indexOf(a) < i ? a : '';
}
const posLine = (p) => [p.position, p.strong_foot && `רגל ${p.strong_foot}`].filter(Boolean).join(' · ');
const EDIT_BTN = (p, style = '') => `<button class="pedit" data-act="editInfo" data-id="${p.id}" aria-label="עריכת פרטים" style="${style}">✏️</button>`;
function playerCard(p) {
  return `<div style="position:relative"><button class="card pitch" data-go="#/player/${p.id}/info" style="width:100%;text-align:right;padding:14px;display:flex;gap:14px;align-items:center">
    <img class="photo" src="${photoSrc(p.photo_url)}" alt="" style="width:64px;height:76px;border-radius:16px;border:1px solid rgba(255,255,255,.12)" onerror="this.style.visibility='hidden'">
    <span style="flex:1;min-width:0;display:flex;flex-direction:column;gap:3px">
      <span style="font-size:17px;font-weight:800" class="ell">${esc(p.name)}</span>
      <span class="muted ell" style="font-size:13px">${esc(p.team_name || '')}</span>
      <span class="muted ell" style="font-size:12px">${esc(p.league_name || '')}</span>
      ${posLine(p) ? `<span class="ell" style="font-size:12px;color:var(--lime)">${esc(posLine(p))}</span>` : ''}
      ${upNote(p, true)}</span>
    <span style="display:flex;align-items:center;gap:8px;flex-shrink:0">
      <span class="num" style="font-size:44px;color:var(--lime)">${esc(p.shirt_number || '')}</span>
      ${teamCrest(p, 46, 3)}</span>
  </button></div>`;
}

route(/^\/tracked$/, () => {
  const tr = S.players.filter((p) => p.kind === 'tracked');
  shell('שחקנים במעקב', `<div class="stack">
    ${tr.length ? `<div class="grid2">${tr.map((p) => `<div class="card" style="padding:10px;display:flex;flex-direction:column;gap:8px">
      <button data-act="quick" data-id="${p.id}" style="border:0;padding:0;background:none"><img class="photo" src="${photoSrc(p.photo_url)}" alt="פרטים מהירים" style="width:100%;height:130px;border-radius:14px"></button>
      <div style="font-weight:800;overflow-wrap:anywhere">${esc(p.name)}</div><div class="muted" style="font-size:12px;overflow-wrap:anywhere">${esc(p.team_name || '')} · ${esc(p.league_name || '')}</div>
      ${posLine(p) ? `<div style="font-size:12px;color:var(--lime);overflow-wrap:anywhere">${esc(posLine(p))}</div>` : ''}
      ${upNote(p, true)}
      <button class="btn2" data-go="#/player/${p.id}/info" style="height:38px;font-size:13px">פרטי השחקן</button>
      <button class="btn2" data-act="toMine" data-id="${p.id}" style="height:38px;font-size:13px;border-color:var(--lime);color:var(--lime)">⬆️ לשחקנים שלי</button>
      <button data-act="untrack" data-id="${p.id}" style="border:0;background:none;color:#FF7A7A;font-size:12.5px;padding:4px 0;cursor:pointer">🗑️ הסרה מהמעקב</button></div>`).join('')}</div>`
    : '<div class="card muted" style="padding:14px;font-size:14px">אין עדיין שחקנים במעקב. לוחצים על "+ הוספת שחקן למעקב" ומדביקים את הקישור לדף השחקן באתר ההתאחדות.</div>'}
    <div style="height:70px"></div><button class="findfix" data-act="findPlayer" aria-label="חיפוש שחקן" title="חיפוש שחקן"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg></button><button class="btn addfix" data-act="addPlayer" data-kind="tracked">+ הוספת שחקן למעקב</button>
  </div>`, { back: '#/' });
});
// a tracked player becomes one of mine: from now on he gets the alerts of "my players"
/* 🔍 search a player by name (mine and tracked) and go straight to his page */
actions.findPlayer = () => {
  const all = S.players.filter((p) => p.active !== false).sort((a, b) => (a.name || '').localeCompare(b.name || '', 'he'));
  const norm = (t) => (t || '').replace(/["'׳״`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const md = modal(`<div class="num" style="font-size:28px">חיפוש שחקן</div>
    <input class="field" id="fp-q" placeholder="שם השחקן או הקבוצה" autocomplete="off">
    <div class="card" id="fp-list" style="overflow:hidden;max-height:55vh;overflow-y:auto;display:none">${all.map((p) => `<button class="row" data-pid="${p.id}" data-q="${esc(norm([p.name, p.team_name, p.age_group].join(' ')))}" style="width:100%;text-align:right;background:none;border-left:0;border-right:0;border-top:0;gap:10px"><span style="flex:1;min-width:0"><b class="ell" style="display:block">${nameAge(p)}</b><span class="muted ell" style="font-size:12px;display:block">${esc([p.kind === 'mine' ? 'שחקן שלי' : 'במעקב', p.team_name].filter(Boolean).join(' · '))}</span></span><span style="color:var(--lime)">←</span></button>`).join('')}</div>
    <div class="muted" id="fp-none" style="display:none;font-size:14px">לא נמצא שחקן בשם הזה.</div>`);
  const q = md.querySelector('#fp-q');
  /* only the search box; matches appear once something is typed */
  q.oninput = () => { const t = norm(q.value); let n = 0;
    md.querySelectorAll('[data-pid]').forEach((r) => { const on = !!t && r.dataset.q.includes(t); r.style.display = on ? '' : 'none'; n += on; });
    md.querySelector('#fp-none').style.display = t && !n ? '' : 'none'; md.querySelector('#fp-list').style.display = n ? '' : 'none'; };
  q.onkeydown = (e) => { if (e.key === 'Enter') { const r = [...md.querySelectorAll('[data-pid]')].find((x) => x.style.display !== 'none'); if (r) r.click(); } };
  md.querySelectorAll('[data-pid]').forEach((b) => b.onclick = () => { md.remove(); go(`#/player/${b.dataset.pid}/info`); });
  setTimeout(() => q.focus(), 50);
};
/* add a player here (same as through the assistant): the IFA profile link or player number */
actions.addPlayer = (el) => {
  const kind0 = el.dataset.kind === 'tracked' ? 'tracked' : 'mine';
  const md = modal(`<div class="num" style="font-size:28px">הוספת שחקן</div>
    <div style="font-size:14px;line-height:1.6">1. פותחים באתר ההתאחדות את הדף של השחקן.<br>2. מעתיקים את הקישור ומדביקים כאן.</div>
    <input class="field" id="ap-link" dir="ltr" inputmode="url" placeholder="https://www.football.org.il/players/player/?player_id=…">
    <div class="lbl">עמדה (אפשר לסמן כמה, או להשאיר ולהזין אחר כך)${posPicker('ap')}</div>
    <label class="lbl">רגל חזקה<select class="field" id="ap-foot"><option value="">לא ידוע / אזין אחר כך</option><option>ימין</option><option>שמאל</option><option>שתיהן</option></select></label>
    <div class="seg" id="ap-kind"><button type="button" data-k="mine" class="${kind0 === 'mine' ? 'on' : ''}">⚽ שחקן שלי</button><button type="button" data-k="tracked" class="${kind0 === 'tracked' ? 'on' : ''}">👀 במעקב</button></div>
    <button class="btn" data-add>הוספה</button>
    <button class="btn2" data-close>ביטול</button>`);
  let kind = kind0;
  md.querySelectorAll('#ap-kind [data-k]').forEach((b) => b.onclick = () => { kind = b.dataset.k; md.querySelectorAll('#ap-kind [data-k]').forEach((x) => x.classList.toggle('on', x === b)); });
  wirePosPickers(md);
  const inp = md.querySelector('#ap-link');
  md.querySelector('[data-add]').onclick = async (e) => {
    const v = inp.value.trim(), m = v.match(/player_id=(\d+)/) || v.match(/^(\d{4,})$/);
    if (!m) return alert('צריך להדביק את הקישור לדף השחקן באתר ההתאחדות (יש בו player_id=…)');
    const ifaId = +m[1]; e.target.disabled = true; e.target.textContent = 'מוסיף…';
    const extra = Object.fromEntries([['position', posValue(posPicked(md, 'ap'))], ['strong_foot', md.querySelector('#ap-foot').value]].filter(([, x]) => x));
    const { data: ex } = await sb.from('players').select('id,name,active,kind').eq('ifa_player_id', ifaId).maybeSingle();
    let r;
    if (ex) {
      if (ex.active && ex.kind === kind) {
        if (Object.keys(extra).length) await sb.from('players').update(extra).eq('id', ex.id);
        md.remove(); if (Object.keys(extra).length) await loadCore(); toast(`${ex.name} כבר ברשימה`); return go(`#/player/${ex.id}/info`); }
      /* removed earlier and added again: alerts start from now */
      r = await sb.from('players').update({ active: true, kind, ...extra, ...(ex.active ? {} : { created_at: new Date().toISOString() }) }).eq('id', ex.id);
    } else r = await sb.from('players').insert({ ifa_player_id: ifaId, kind, name: 'שחקן חדש (בטעינה)', active: true, ...extra });
    if (r.error) { e.target.disabled = false; e.target.textContent = 'הוספה'; return alert('ההוספה נכשלה. נסה שוב.'); }
    md.remove(); await loadCore(); render();
    toast(ex ? `${ex.name} נוסף ${kind === 'mine' ? 'לשחקנים שלי' : 'למעקב'}` : 'השחקן נוסף ✅ הפרטים, המשחקים והתמונה ייטענו מאתר ההתאחדות תוך כמה דקות');
  };
};
actions.toMine = async (el) => {
  const p = playerById(el.dataset.id); if (!p) return;
  if (!confirm(`להעביר את ${p.name} לשחקנים שלי?`)) return;
  el.disabled = true;
  const { error } = await sb.from('players').update({ kind: 'mine' }).eq('id', p.id);
  if (error) { el.disabled = false; return toast('לא הצלחתי להעביר. נסה שוב.'); }
  // his upcoming alerts were made for a tracked player: the server makes them again as "my player" within a minute
  await sb.from('notifications').delete().eq('player_id', p.id).eq('audience', 'tracked').is('sent_at', null).gt('scheduled_for', new Date().toISOString());
  p.kind = 'mine';
  toast(`✅ ${p.name} עבר לשחקנים שלי`);
  render();
};
// stop following a tracked player: he leaves the lists and his alerts stop; his data stays (as the assistant's remove_player)
actions.untrack = async (el) => {
  const p = playerById(el.dataset.id); if (!p) return;
  const list = p.kind === 'mine' ? 'מהשחקנים שלי' : 'מהשחקנים במעקב';
  if (!confirm(`להסיר את ${p.name} ${list}?\nלא יגיעו יותר התראות עליו. אם תוסיף אותו שוב, הנתונים שלו יחזרו.`)) return;
  el.disabled = true;
  const { error } = await sb.from('players').update({ active: false }).eq('id', p.id);
  if (error) { el.disabled = false; return toast('לא הצלחתי להסיר. נסה שוב.'); }
  await sb.from('notifications').delete().eq('player_id', p.id).is('sent_at', null);
  S.players = S.players.filter((x) => x.id !== p.id);
  toast(`${p.name} הוסר ${list}`);
  if (location.hash.startsWith('#/player/')) location.hash = p.kind === 'mine' ? '#/mine' : '#/tracked'; else render();
};
actions.quick = (el) => {
  const p = playerById(el.dataset.id); const s = stats(p); const today = todayIso();
  const next = teamGames(p).filter((g) => g.game_date >= today).slice(0, 3);
  modal(`<div class="num" style="font-size:30px;overflow-wrap:anywhere">${esc(p.name)}</div>
    <div class="grid2"><div class="card" style="padding:12px;text-align:center"><div class="num" style="font-size:40px;color:var(--lime)">${s.goals}</div><div class="muted" style="font-size:12px">שערים</div></div>
    <div class="card" style="padding:12px;text-align:center"><div class="num" style="font-size:40px;color:var(--lime)">${s.assists}</div><div class="muted" style="font-size:12px">בישולים</div></div></div>
    <p class="sec">3 המשחקים הבאים</p>
    <div class="card">${next.map((g) => { const v = perspective(p, g); return `<div class="row"><span>יום ${dayName(g.game_date)} ${fmtDate(g.game_date)}</span><span class="muted">נגד ${esc(v.opp)} · ${v.home ? 'בית' : 'חוץ'}${g.venue ? ' · ' + venueLine(g.venue) : ''}</span></div>`; }).join('') || '<div class="row muted">אין משחקים בלוח</div>'}</div>
    <button class="btn2" data-close>סגירה</button>`);
};

// Shrinks long names (data-fit="max,min,lines") until they fit without touching neighbours.
function fitText(root = document) {
  root.querySelectorAll('[data-fit]').forEach((el) => {
    const [max, min, lines] = el.dataset.fit.split(',').map(Number);
    let size = max; el.style.overflowWrap = 'normal'; el.style.fontSize = size + 'px';
    const lh = () => parseFloat(getComputedStyle(el).lineHeight) || size;
    const tooBig = () => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().height > lh() * lines + 2;
    while (size > min && tooBig()) { size -= 2; el.style.fontSize = size + 'px'; }
    if (tooBig()) el.style.overflowWrap = 'anywhere';
  });
}
window.addEventListener('resize', () => fitText());
document.fonts && document.fonts.ready.then(() => fitText());

// ---------------------------------------------------------------- player profile
const TABS = [['info', 'מידע כללי'], ['games', 'לוח משחקים'], ['stats', 'נתונים'], ['contracts', 'חוזים'], ['media', 'סרטונים ותמונות'], ['comp', 'דמי השבחה'], ['notes', 'הערות']];
const tabsFor = (p) => TABS.filter(([k]) => k !== 'comp' || p.kind === 'mine');   // training compensation: my players

route(/^\/player\/(\d+)(?:\/(\w+))?$/, async (m) => {
  const p = playerById(m[1]); if (!p) return go('#/');
  const tab = m[2] || 'info';
  shell(p.name, `<div class="stack">
    <div class="pitch hero">
      <img class="photo hero-photo" src="${photoSrc(p.photo_url)}" alt="">
      <div class="hero-num">
        <span class="num" style="font-size:${String(p.shirt_number || '').length > 2 ? 52 : 64}px;color:var(--lime)">${esc(p.shirt_number || '')}</span>
        ${teamCrest(p, 52, 4)}</div>
      <div class="hero-txt">
        <div class="num hero-name" data-fit="40,22,2">${esc(p.name)}</div>
        <div class="ell" style="font-size:14px;font-weight:600">${esc(p.team_name || '')}</div>
        <div class="muted ell" style="font-size:12px">${esc(p.league_name || '')}</div></div>
    </div>
    ${upNote(p)}
    <button class="htile" data-go="#/share/${p.id}" style="padding:10px 14px"><span class="htile-ic" style="width:38px;height:38px">📤</span><span style="flex:1;min-width:0"><b>פרופיל לשליחה</b><span class="htile-sub muted">הודעת וואטסאפ מוכנה למועדונים, עם היילייטס</span></span><span class="htile-go">←</span></button>
    ${p.kind === 'tracked' ? `<button class="btn2" data-act="toMine" data-id="${p.id}" style="border-color:var(--lime);color:var(--lime)">⬆️ העברה לשחקנים שלי</button>
      <button class="btn2" data-act="untrack" data-id="${p.id}" style="border-color:rgba(255,90,90,.55);color:#FF7A7A">🗑️ הסרה מהשחקנים במעקב</button>` : ''}
    ${p.kind === 'mine' && tab === 'info' ? `<button class="btn2" data-act="untrack" data-id="${p.id}" style="order:99;border-color:rgba(255,90,90,.4);color:#FF7A7A;opacity:.9">🗑️ הסרה מהשחקנים שלי</button>` : ''}
    <div class="scroll-x" style="margin:0 -16px;padding:0 16px">${tabsFor(p).map(([k, l]) => `<button class="chip ${k === tab ? 'on' : ''}" data-act="tab" data-to="#/player/${p.id}/${k}">${l}</button>`).join('')}</div>
    ${isLoadingPlayer(p) ? `<div class="card" style="padding:14px;font-size:14px;line-height:1.6;border:1px solid var(--lime)">⏳ <b>הנתונים של השחקן נטענים מאתר ההתאחדות.</b><br><span class="muted" style="font-size:13px">בדרך כלל זה לוקח עד כ־20 דקות: פרטים, קבוצה, משחקים, דקות ועונות קודמות. אין צורך לעשות כלום – הכול יופיע כאן לבד.</span></div>` : ''}
    <div id="tab"><div class="spinner"></div></div>
  </div>`, { back: p.kind === 'tracked' ? '#/tracked' : '#/mine', src: true });
  fitText();
  const html = await ({ info: tabInfo, games: tabGames, stats: tabStats, contracts: tabContracts, media: tabMedia, comp: tabComp, notes: tabNotes }[tab] || tabInfo)(p);
  const el = document.getElementById('tab'); if (el) el.innerHTML = html;  // the user may have moved on meanwhile
});

function seasonSelect(p) {
  const opts = S.seasons.filter((s) => s.player_id === p.id);
  const cur = curSid(p);
  return `<label class="lbl" style="flex-direction:row;align-items:center">עונה
    <select class="field" data-season style="flex:1">${opts.map((s) => `<option value="${s.season_id}" ${s.season_id == cur ? 'selected' : ''}>${esc(s.season_label || s.season_id)}</option>`).join('')}</select></label>`;
}
document.addEventListener('change', (e) => { if (e.target.matches('[data-season]')) { S.ui.season = +e.target.value; render(); } });
const isCurrentSeason = (p) => curSid(p) === p.current_season_id;

async function tabInfo(p) {
  const { data: contacts } = await sb.from('contacts').select('*').eq('player_id', p.id);
  const sid = curSid(p), cx = seasonCtx(p, sid);
  const hist = cx.row;
  // details of the selected season (past seasons: from that season's games)
  let team = p.team_name, league = p.league_name, coach = p.coach_name, shirt = p.shirt_number;
  if (!cx.current) {
    team = hist?.team_name || ''; league = hist?.league_name || '';
    const gs = teamGames(p, sid).filter((g) => g.home_coach || g.away_coach);
    const last = gs[gs.length - 1];
    coach = last ? (perspective(p, last).home ? last.home_coach : last.away_coach) || '' : '';
    const cnt = {};
    for (const g of teamGames(p, sid)) { const gp = S.gp.find((x) => x.game_id === g.id && x.player_id === p.id); if (gp && gp.shirt_number) cnt[gp.shirt_number] = (cnt[gp.shirt_number] || 0) + 1; }
    shirt = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  }
  // a detail the agent enters: ✏️ next to it turns the row into a field, right here (✓ saves, ✕ cancels)
  const ed = (key, label, shown, type = 'text', opts = []) => S.ui.edit === `${p.id}:${key}` ? inlEditHtml(p, key, label, type, opts) : inlViewHtml(p.id, key, label, shown, type, opts);
  /* just added: the coach and shirt number come from his team's game reports, read in the first minutes */
  const loading = cx.current && Date.now() - new Date(p.created_at || 0).getTime() < 2 * 3600e3;
  const opFit = p.kind === 'mine' ? S.openings.filter((o) => OPEN_ACTIVE.includes(o.status || 'open') && openFits(o, p)) : [];
  return `<div class="stack">
    ${opFit.length ? `<div class="card" style="padding:12px 14px;display:flex;flex-direction:column;gap:8px"><b style="font-size:14px">🎯 דרושים שמתאימים לו</b>
      ${opFit.map((o) => { const sent = (o.opening_sends || []).find((x) => x.player_id === p.id); return `<div style="display:flex;align-items:center;gap:8px">${openCrest(o.club)}<span style="flex:1;min-width:0;font-size:13.5px"><b>${esc(o.club)}</b> <span class="muted">· ${esc([o.league_level && lvlLabel(o.league_level), openPosText(o)].filter(Boolean).join(' · '))}</span></span>${sent ? `<span class="muted" style="font-size:12px">נשלח ${fmtDM(sent.sent_at)}</span>` : `<button class="btn2" style="height:32px;padding:0 10px;font-size:12.5px;width:auto" data-act="openSendTo" data-id="${o.id}" data-pid="${p.id}">📤 שליחה</button>`}</div>`; }).join('')}</div>` : ''}
    <div class="card" style="padding:14px">${seasonSelect(p)}</div>
    <div class="card">
      <div class="row"><span class="muted">שנת לידה</span><b>${esc(p.birth_month_year || '')}</b></div>
      ${p.kind === 'tracked' ? '' : ed('birth_date', 'תאריך לידה מלא', p.birth_date && p.birth_date.split('-').reverse().join('/'), 'date')}
      <div class="row"><span class="muted">קבוצה</span><b>${esc(team || '')}</b></div>
      <div class="row"><span class="muted">ליגה</span><b>${esc(league || '')}</b></div>
      <div class="row"><span class="muted">מאמן</span><b>${esc(coach || (loading ? 'נטען מההתאחדות…' : '-'))}</b></div>
      ${ed('position', 'עמדה', p.position, 'positions')}
      ${ed('strong_foot', 'רגל חזקה', p.strong_foot, 'select', [['', ''], ['ימין', 'ימין'], ['שמאל', 'שמאל'], ['שתיהן', 'שתיהן']])}
      <div class="row"><span class="muted">מספר חולצה</span><b>${esc(shirt || (loading ? 'נטען מההתאחדות…' : '-'))}</b></div>
      ${cx.current ? ed('transfer_status', 'סטטוס בקבוצה', p.transfer_status === 'loan' ? 'מושאל' : 'העברה קבועה', 'select', [['permanent', 'העברה קבועה'], ['loan', 'מושאל']]) : ''}
      ${cx.current && p.transfer_status === 'loan' ? ed('loan_from', 'מושאל מקבוצה', p.loan_from) + ed('loan_until', 'השאלה עד', p.loan_until && fmtDateFull(p.loan_until), 'date') : ''}
      <div class="row"><span class="muted">אזרחות</span><b>${esc(p.citizenship || '')}</b></div>
    </div>
    <p class="sec">היסטוריית קבוצות · לחיצה פותחת את העונה באתר ההתאחדות</p>
    <div class="card">${S.seasons.filter((x) => x.player_id === p.id).map((x) => `<a class="row" href="https://www.football.org.il/players/player/?player_id=${p.ifa_player_id}&season_id=${x.season_id}" target="_blank" rel="noopener" style="color:inherit;text-decoration:none;${x.season_id === sid ? 'background:rgba(200,240,60,.10)' : ''}"><span class="muted">${esc(x.season_label || x.season_id)}</span><span style="text-align:left"><b>${esc(x.team_name || '')}</b> <span class="muted" style="font-size:12px">${esc(x.league_name || '')}</span> <span style="color:var(--lime)">↗</span></span></a>`).join('')}</div>
    <p class="sec">אנשי קשר</p>
    <div class="card">${(contacts || []).map((c) => `<div class="row" style="gap:8px"><span style="min-width:0;flex:1"><span style="display:block;overflow-wrap:anywhere">${esc(c.role || '')}${c.name ? ' · ' + esc(c.name) : ''}</span>${c.phone ? `<span class="muted" style="font-size:12px;direction:ltr;unicode-bidi:embed">${esc(c.phone)}</span>` : ''}</span><span style="display:flex;gap:6px;flex-shrink:0">
      <button class="btn2" style="padding:0 10px" data-act="editPlayerContact" data-id="${p.id}" data-c="${c.id}" aria-label="עריכת איש קשר">✏️</button>
      ${c.phone ? `<a class="btn2" style="display:flex;align-items:center;text-decoration:none;color:inherit" href="tel:${esc(c.phone)}">חיוג</a><a class="btn2" style="display:flex;align-items:center;text-decoration:none;color:inherit" href="https://wa.me/${esc(c.phone.replace(/\D/g, '').replace(/^0/, '972'))}">וואטסאפ</a>` : ''}</span></div>`).join('') || '<div class="row muted">אין אנשי קשר</div>'}</div>
    <button class="btn2" data-act="addContact" data-id="${p.id}">הוספת איש קשר</button>
  </div>`;
}

actions.inlEdit = (el) => {
  const p = playerById(el.dataset.id), k = el.dataset.k, row = el.closest('[data-inlrow]');
  if (!p || !row) { S.ui.edit = `${el.dataset.id}:${k}`; return render(); }
  /* one row at a time: close another open editor in place */
  document.querySelectorAll('[data-inlrow]').forEach((r) => { const kk = r.dataset.inlrow; if (kk !== k && inlSaved[kk]) { r.outerHTML = inlSaved[kk]; delete inlSaved[kk]; } });
  let opts = []; try { opts = JSON.parse(el.dataset.opts || '[]'); } catch { /* none */ }
  inlSaved[k] = row.outerHTML; S.ui.edit = `${p.id}:${k}`;
  const tmp = document.createElement('div'); tmp.innerHTML = inlEditHtml(p, k, el.dataset.label, el.dataset.type || 'text', opts);
  const ed = tmp.firstElementChild; ed.dataset.label = el.dataset.label; ed.dataset.type = el.dataset.type || 'text'; ed.dataset.opts = el.dataset.opts || '[]';
  row.replaceWith(ed); wirePosPickers(ed);
  const f = ed.querySelector('#inl'); if (f) f.focus({ preventScroll: true });
};
/* ✏️ edits one row in place: only that row changes – no redraw, no jump, no flicker */
function inlViewHtml(pid, key, label, shown, type = 'text', opts = []) {
  return `<div class="row" data-inlrow="${key}"><span class="muted">${label}</span><button data-act="inlEdit" data-id="${pid}" data-k="${key}" data-label="${esc(label)}" data-type="${type}" data-opts="${esc(JSON.stringify(opts))}" style="border:0;background:none;padding:0;font:inherit;color:inherit;cursor:pointer;text-align:left">${shown ? `<span style="font-weight:600">${esc(shown)}</span>` : '<span style="color:var(--amber);font-weight:600">להזנה</span>'} <span style="font-size:13px">✏️</span></button></div>`;
}
function inlEditHtml(p, key, label, type = 'text', opts = []) {
  const btns = (wide) => `<button class="btn2" data-act="inlSave" data-id="${p.id}" data-k="${key}" style="${wide ? 'flex:1;' : 'padding:0 12px;'}height:38px;color:var(--lime);border-color:var(--lime)">✓${wide ? ' שמירה' : ''}</button><button class="btn2" data-act="inlCancel" data-id="${p.id}" data-k="${key}" style="${wide ? 'flex:none;padding:0 14px' : 'padding:0 12px'};height:38px">✕</button>`;
  if (type === 'positions') return `<div class="row" data-inlrow="${key}" style="flex-direction:column;align-items:stretch;gap:8px"><span class="muted">${label} (אפשר לסמן כמה)</span>${posPicker('inl', posSelected(p[key]))}<span style="display:flex;gap:6px">${btns(true)}</span></div>`;
  const v = p[key] || '';
  const field = type === 'select' ? `<select class="field" id="inl" style="height:38px;flex:1;min-width:0">${opts.map(([val, t]) => `<option value="${esc(val)}" ${v === val ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>`
    : `<input class="field" id="inl" type="${type}" value="${esc(v)}" style="height:38px;flex:1;min-width:0">`;
  return `<div class="row" data-inlrow="${key}" style="gap:8px"><span class="muted" style="flex-shrink:0">${label}</span><span style="display:flex;gap:6px;align-items:center;flex:1;min-width:0;justify-content:flex-end">${field}${btns(false)}</span></div>`;
}
const inlShown = (p, k, type, opts) => { const v = p[k];
  if (!v) return ''; if (type === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v.split('-').reverse().join('/') : v;
  if (type === 'select') return (opts.find(([x]) => x === v) || [, v])[1]; return v; };
const inlSaved = {};
actions.inlCancel = (el) => {
  const row = el.closest('[data-inlrow]'), k = el.dataset.k;
  if (row && inlSaved[k]) { row.outerHTML = inlSaved[k]; delete inlSaved[k]; S.ui.edit = null; return; }
  S.ui.edit = null; render();
};
actions.inlSave = async (el) => {
  const p = playerById(el.dataset.id), k = el.dataset.k, pk = document.querySelector('[data-pospick="inl"]'), f = document.getElementById('inl'); if (!p || (!f && !pk)) return;
  const v = { [k]: pk ? posValue(posPicked(document, 'inl')) || null : f.value.trim() || null };
  if (k === 'transfer_status' && v[k] !== 'loan') Object.assign(v, { loan_from: null, loan_until: null });
  el.disabled = true;
  const { error } = await sb.from('players').update(v).eq('id', p.id);
  if (error) { el.disabled = false; return toast('שגיאה בשמירה'); }
  Object.assign(p, v); S.ui.edit = null; toast('נשמר');
  const row = el.closest('[data-inlrow]');
  if (row && k !== 'transfer_status') {  /* just this row shows the new value */
    let opts = []; try { opts = JSON.parse(row.dataset.opts || '[]'); } catch { /* none */ }
    row.outerHTML = inlViewHtml(p.id, k, row.dataset.label, inlShown(p, k, row.dataset.type, opts), row.dataset.type, opts); delete inlSaved[k];
  } else render();
};
actions.editInfo = (el) => {
  const p = playerById(el.dataset.id);
  document.querySelectorAll('.modal-bg,.sheet-bg').forEach((x) => x.remove());
  const m = modal(`<div class="num" style="font-size:30px">עריכת פרטים</div><div class="muted" style="font-size:13px;margin-top:-6px">${esc(p.name)}</div>
    <div class="lbl">עמדה (אפשר לסמן כמה)${posPicker('ei', posSelected(p.position))}</div>
    <label class="lbl">רגל חזקה<select class="field" name="strong_foot"><option value=""></option>${['ימין', 'שמאל', 'שתיהן'].map((f) => `<option ${p.strong_foot === f ? 'selected' : ''}>${f}</option>`).join('')}</select></label>
    ${p.kind === 'tracked' ? '' : `<label class="lbl">תאריך לידה מלא<input class="field" type="date" name="birth_date" value="${esc(p.birth_date || '')}"></label>`}
    <label class="lbl">סטטוס בקבוצה<select class="field" name="transfer_status"><option value="permanent" ${p.transfer_status !== 'loan' ? 'selected' : ''}>העברה קבועה</option><option value="loan" ${p.transfer_status === 'loan' ? 'selected' : ''}>מושאל</option></select></label>
    <label class="lbl">מושאל מקבוצה (אם מושאל)<input class="field" name="loan_from" value="${esc(p.loan_from || '')}" placeholder="למשל: מכבי חיפה"></label>
    <label class="lbl">השאלה עד (אם ידוע)<input class="field" type="date" name="loan_until" value="${esc(p.loan_until || '')}"></label>
    <button class="btn" data-save>שמירה</button><button class="btn2" data-close>ביטול</button>`);
  m.querySelector('[data-save]').onclick = async () => {
    const v = Object.fromEntries([...m.querySelectorAll('[name]')].map((i) => [i.name, i.value || null]));
    v.position = posValue(posPicked(m, 'ei')) || null;
    const { error } = await sb.from('players').update(v).eq('id', p.id);
    if (error) return toast('שגיאה בשמירה'); Object.assign(p, v); m.remove(); toast('נשמר'); render();
  };
  wirePosPickers(m);
};
// "choose from the phone's contacts" (Contact Picker) and "import a contact card (vcf)" buttons of a contact form
const CONTACT_IMPORT_BTNS = `<button class="btn2" data-pick>📱 בחירה מאנשי הקשר בטלפון</button>
    <label class="btn2" style="display:flex;align-items:center;justify-content:center;cursor:pointer">📇 ייבוא מכרטיס איש קשר (vcf)<input type="file" accept=".vcf,text/vcard,text/x-vcard" data-vcf hidden></label>`;
function wireContactImport(m, fill) {
  const pick = m.querySelector('[data-pick]');
  if (pick) pick.onclick = async () => {
    if (!('contacts' in navigator && navigator.contacts.select)) {
      alert('הטלפון עוד לא מאפשר לאפליקציה לגשת לאנשי הקשר.\n\nבאייפון: הגדרות ← אפליקציות ← Safari ← מתקדם ← מאפייני דגל ← להפעיל את "Contact Picker API", ואז לסגור ולפתוח את האפליקציה.\n\nאפשרות נוספת: בכרטיס איש הקשר בטלפון ← "שיתוף איש קשר" ← "שמירה בקבצים", ואז "ייבוא מכרטיס איש קשר".');
      return;
    }
    try {
      const [ct] = await navigator.contacts.select(['name', 'tel'], { multiple: false });
      if (ct) fill((ct.name || [])[0], (ct.tel || [])[0]);
    } catch (e) { /* cancelled */ }
  };
  const vcf = m.querySelector('[data-vcf]');
  if (vcf) vcf.onchange = async () => {
    const f = vcf.files[0]; if (!f) return;
    const t = (await f.text()).replace(/\r?\n[ \t]/g, '');
    const get = (k) => { const x = t.match(new RegExp('^(?:item\\d+\\.)?' + k + '(?:;[^:\\n]*)?:(.*)$', 'mi')); return x ? x[1].trim() : ''; };
    let name = get('FN');
    if (!name) { const n = get('N').split(';'); name = [n[1], n[0]].filter(Boolean).join(' '); }
    fill(name.replace(/\\,/g, ','), get('TEL'), get('ORG').split(';')[0], get('TITLE'));
  };
}
// a player's contacts: add, edit or delete right from his page
function playerContactForm(playerId, c = {}) {
  const roles = ['אבא', 'אמא', 'השחקן', 'מאמן', 'אחר'];
  const role = c.role && !roles.includes(c.role) ? [...roles, c.role] : roles;
  const m = modal(`<div class="num" style="font-size:30px">${c.id ? 'עריכת איש קשר' : 'איש קשר חדש'}</div>
    <label class="lbl">תפקיד<select class="field" name="role">${role.map((r) => `<option ${r === (c.role || 'אבא') ? 'selected' : ''}>${esc(r)}</option>`).join('')}</select></label>
    <label class="lbl">שם<input class="field" name="name" value="${esc(c.name || '')}"></label>
    <label class="lbl">טלפון<input class="field" name="phone" type="tel" inputmode="tel" value="${esc(c.phone || '')}"></label>
    ${CONTACT_IMPORT_BTNS}
    <button class="btn" data-save>שמירה</button>
    ${c.id ? '<button class="btn2" data-del style="color:var(--red)">מחיקת איש הקשר</button>' : ''}
    <button class="btn2" data-close>ביטול</button>`);
  wireContactImport(m, (name, phone) => {
    if (name) m.querySelector('[name=name]').value = name;
    if (phone) m.querySelector('[name=phone]').value = localPhone(phone);
  });
  m.querySelector('[data-save]').onclick = async () => {
    const v = Object.fromEntries([...m.querySelectorAll('[name]')].map((i) => [i.name, i.value.trim() || null]));
    if (!v.name && !v.phone) return toast('צריך שם או טלפון');
    if (v.phone) v.phone = localPhone(v.phone);
    const { error } = c.id ? await sb.from('contacts').update(v).eq('id', c.id) : await sb.from('contacts').insert({ ...v, player_id: playerId });
    if (error) return toast('שגיאה בשמירה'); m.remove(); toast('נשמר ✅'); render();
  };
  const d = m.querySelector('[data-del]');
  if (d) d.onclick = async () => {
    if (!confirm(`למחוק את איש הקשר ${c.name || c.role || ''}?`)) return;
    const { error } = await sb.from('contacts').delete().eq('id', c.id);
    if (error) return toast('המחיקה נכשלה'); m.remove(); toast('נמחק'); render();
  };
}
actions.addContact = (el) => playerContactForm(+el.dataset.id);
actions.editPlayerContact = async (el) => {
  const { data: c } = await sb.from('contacts').select('*').eq('id', +el.dataset.c).maybeSingle();
  if (c) playerContactForm(+el.dataset.id, c);
};

function gameTile(p, g, gp) {
  const v = perspective(p, g), up = g.status !== 'final' && g.game_date >= todayIso();
  const noRes = !up && g.home_score == null;
  const comp = g.competition === 'cup' ? 'גביע' : 'ליגה';
  const pf = playedFor(p, g), older = playedUp(p, g);
  // played for an older age group: a clear, see-through yellow tile with what it was
  const upStyle = older ? 'background:rgba(255,204,0,.16);border:1.5px solid rgba(255,204,0,.75);box-shadow:0 0 0 3px rgba(255,204,0,.10)' : '';
  return `<button class="card" data-act="game" data-p="${p.id}" data-g="${g.id}" style="width:100%;text-align:right;padding:6px 8px;display:flex;flex-direction:column;gap:2px;border-radius:10px;${up ? 'border-style:dashed;border-color:rgba(200,240,60,.35);background:transparent;' : ''}${upStyle}">
    ${pf ? `<div style="font-size:10.5px;font-weight:800;color:${older ? '#FFD23F' : 'var(--muted)'}">${older ? `⬆️ שנתון מעל · ${esc(older)}` : `במדי ${esc(pf)}`}</div>` : ''}
    <div style="display:flex;justify-content:space-between;gap:4px;font-size:12px"><span class="ell" style="font-weight:700">${esc(v.opp)}</span><span class="muted" style="font-size:11px;flex-shrink:0">יום ${dayName(g.game_date)} ${fmtDate(g.game_date)}</span></div>
    <div style="display:flex;justify-content:space-between;align-items:center;gap:4px">
      ${up ? `<span class="pill up">${g.kickoff_time ? g.kickoff_time.slice(0, 5) : 'קרוב'}</span>` : noRes ? '<span class="pill" style="opacity:.7">ללא תוצאה</span>' : `<span class="pill ${v.res}">${v.ours}:${v.theirs}</span>`}
      <span class="muted ell" style="font-size:10px">${v.home ? 'ב' : 'ח'} · ${up ? (g.kickoff_time ? 'נקבע' : 'שעה טרם נקבעה') : roleText(gp)}${S.ui.allView ? ' · ' + comp : ''}</span>
      ${!up && gp?.goals ? `<span title="${gp.goals === 1 ? 'שער' : gp.goals + ' שערים'}" style="font-size:13px;flex-shrink:0;letter-spacing:-1px">${gp.goals <= 4 ? '⚽'.repeat(gp.goals) : '⚽×' + gp.goals}</span>` : ''}
      <span class="num" style="font-size:18px;flex-shrink:0">${up || !gp ? '' : gp.status === 'played' ? '✓' : gp.minutes + '′'}</span></div></button>`;
}

async function tabGames(p) {
  const sid = curSid(p), cx = seasonCtx(p, sid);
  const tg = teamGames(p, sid);
  const other = S.games.filter((g) => g.season_id === (cx.sid ?? sid) && !tg.some((t) => t.id === g.id) && playedFor(p, g));
  const gs = tg.concat(other).sort((a, b) => (a.game_date + (a.kickoff_time || '')).localeCompare(b.game_date + (b.kickoff_time || '')))
    .map((g) => ({ g, gp: S.gp.find((x) => x.game_id === g.id && x.player_id === p.id) }));
  const league = gs.filter((x) => x.g.competition !== 'cup'), cup = gs.filter((x) => x.g.competition === 'cup');
  const col = (title, list) => `<div style="display:flex;flex-direction:column;gap:4px"><p class="sec">${title}</p>${list.map((x) => gameTile(p, x.g, x.gp)).join('') || '<div class="muted" style="font-size:12px">אין משחקים</div>'}</div>`;
  const past = !cx.current ? `<div class="card" style="padding:12px 14px;font-size:14px">${esc(cx.row?.team_name || '')} · <span class="muted">${esc(cx.row?.league_name || '')}</span>${!gs.length ? '<div class="muted" style="font-size:13px;margin-top:6px">אין באתר ההתאחדות לוח משחקים לעונה זו' + (cx.row?.backfilled_at ? '' : ' (הנתונים בטעינה)') + '</div>' : ''}</div>` : '';
  return `<div class="stack">${seasonSelect(p)}${past}
    <button class="btn" data-act="table" data-id="${p.id}">טבלת הליגה</button>
    <button class="btn2" data-act="toggleView">${S.ui.allView ? 'ליגה וגביע בנפרד' : 'תצוגה מאוחדת'}</button>
    <div class="muted" style="font-size:11px">משחקים קרובים מסומנים במסגרת מקווקוות · לחיצה על משחק לפרטים</div>
    ${gs.some((x) => playedUp(p, x.g)) ? `<div style="display:flex;gap:8px;align-items:flex-start;padding:9px 11px;border-radius:12px;background:rgba(255,204,0,.12);border:1.5px solid rgba(255,204,0,.6);font-size:12.5px;line-height:1.5">
      <span style="font-size:16px">⬆️</span><span><b style="color:#FFD23F">משחק במסגרת צהובה = משחק בשנתון מעל</b>${hasMinutesCommit(p) ? '. משחקים אלה לא נספרים באחוז הדקות שבהתחייבות.' : ''}</span></div>` : ''}
    ${S.ui.allView ? `<div style="display:flex;flex-direction:column;gap:4px">${gs.map((x) => gameTile(p, x.g, x.gp)).join('')}</div>`
      : `<div class="grid2" style="gap:6px;align-items:start">${col('ליגה', league)}${col('גביע', cup)}</div>`}
  </div>`;
}
const ARROW_IN = '<svg width="12" height="12" viewBox="0 0 24 24" aria-label="נכנס" style="vertical-align:-1px"><path d="M12 4l7 9h-4.5v7h-5v-7H5z" fill="#2FBF57"/></svg>';
const ARROW_OUT = '<svg width="12" height="12" viewBox="0 0 24 24" aria-label="יצא" style="vertical-align:-1px"><path d="M12 20l-7-9h4.5V4h5v7H19z" fill="#E5484D"/></svg>';
function minutesDesc(gp, L) {
  if (!gp) return 'לא בסגל';
  const parts = [];
  if (gp.status === 'played') return 'שיחק (ללא נתוני דקות)';
  if (subsPending(gp)) return (gp.status === 'bench' ? 'ספסל' : 'פתח בהרכב') + ' · ' + SUBS_PENDING;
  if (gp.status === 'starter') parts.push('פתח בהרכב');
  if (gp.status === 'sub_in') parts.push(`${ARROW_IN} נכנס ${gp.minute_in}'`);
  if (gp.minute_out) parts.push(`${ARROW_OUT} יצא ${gp.minute_out}'`);
  if (gp.status === 'bench') parts.push('בסגל, לא שותף');
  if (gp.status === 'not_in_squad') parts.push('לא בסגל');
  if ((gp.status === 'starter' && !gp.minute_out) || gp.status === 'sub_in') parts.push(`${gp.minutes} דק'`);  // started and subbed off: the exit minute says it all
  return parts.join(' · ');
}
function minutesShort(gp) {
  if (!gp || gp.status === 'not_in_squad') return 'לא בסגל';
  if (subsPending(gp)) return (gp.status === 'bench' ? 'ספסל' : 'הרכב') + ' · טרם עודכן';
  if (gp.status === 'bench') return 'ספסל';
  if (gp.status === 'played') return 'שיחק';
  const parts = [];
  if (gp.status === 'starter') parts.push('הרכב');
  if (gp.status === 'sub_in') parts.push(`${ARROW_IN}${gp.minute_in}'`);
  if (gp.minute_out) parts.push(`${ARROW_OUT}${gp.minute_out}'`);
  return parts.join(' ') + ` · <b>${gp.minutes}'</b>`;
}
const LIST_KINDS = {
  goals: { title: 'משחקים עם שער', test: (gp) => gp && gp.goals > 0 },
  starts: { title: 'משחקים בהרכב הפותח', test: (gp) => gp && (gp.status === 'starter' || gp.status === 'played') },
  subs: { title: 'משחקים כמחליף', test: (gp) => gp && gp.status === 'sub_in' },
  unused: { title: 'משחקים שלא שותף', test: (gp) => !gp || (gp.status === 'bench' && !subsPending(gp)) || gp.status === 'not_in_squad' },
};
actions.gameList = async (el) => {
  const p = playerById(el.dataset.p); const kind = LIST_KINDS[el.dataset.kind]; const sid = curSid(p); const L = gameLength(p, sid);
  const rows = teamGames(p, sid).filter((g) => g.status === 'final').map((g) => ({ g, gp: S.gp.find((x) => x.game_id === g.id && x.player_id === p.id) })).filter((r) => kind.test(r.gp));
  let ev = [];
  if (el.dataset.kind === 'goals' && rows.length) ev = (await sb.from('game_events').select('game_id,minute,event_type').eq('player_id', p.id).in('event_type', ['goal', 'penalty_goal']).in('game_id', rows.map((r) => r.g.id))).data || [];
  const goalMins = (gid) => ev.filter((e) => e.game_id === gid).sort((a, b) => a.minute - b.minute).map((e) => `${e.minute}'${e.event_type === 'penalty_goal' ? ' (פ)' : ''}`).join(', ');
  modal(`<div class="num" style="font-size:30px">${kind.title}</div>
    <div class="muted" style="font-size:13px">${esc(p.name)} · ${rows.length} משחקים · גלילה הצידה לכל הפרטים · לחיצה על שורה לפרטי המשחק</div>
    <div class="card" style="overflow-x:auto">
      <table style="border-collapse:collapse;white-space:nowrap;font-size:12.5px;min-width:100%">
        <thead><tr class="muted" style="background:var(--bg);font-size:11.5px;text-align:right">
          <th style="padding:8px 10px">מסגרת</th><th style="padding:8px 6px">משחק</th><th style="padding:8px 6px">מועד</th><th style="padding:8px 6px">תוצאה</th><th style="padding:8px 10px">דקות</th></tr></thead>
        <tbody>${rows.map(({ g, gp }) => { const v = perspective(p, g); const goals = el.dataset.kind === 'goals' ? ` · ⚽ ${goalMins(g.id)}` : (gp && gp.goals ? ` · ⚽×${gp.goals}` : ''); return `<tr data-act="game" data-p="${p.id}" data-g="${g.id}" style="border-top:1px solid var(--line);cursor:pointer">
          <td style="padding:10px;text-align:center"><span class="tag ${g.competition === 'cup' ? 'cup' : ''}">${g.competition === 'cup' ? 'ג' : 'ל'}</span></td>
          <td style="padding:10px 6px;font-weight:700">${esc(g.home_team)} – ${esc(g.away_team)}</td>
          <td style="padding:10px 6px">יום ${dayName(g.game_date)} ${g.game_date.split('-').reverse().join('/')}</td>
          <td style="padding:10px 6px">${g.home_score == null ? '<span class="pill" style="opacity:.7">ללא תוצאה</span>' : `<span class="pill ${v.res}" dir="ltr">${g.away_score} : ${g.home_score}</span>`}</td>
          <td style="padding:10px">${minutesDesc(gp, L)}${goals}</td></tr>`; }).join('') || '<tr><td colspan="5" class="muted" style="padding:12px">אין משחקים</td></tr>'}</tbody>
      </table>
    </div><button class="btn2" data-close>סגירה</button>`);
};
actions.toggleView = () => { S.ui.allView = !S.ui.allView; render(); };
actions.table = (el) => {
  const p = playerById(el.dataset.id); const cx = seasonCtx(p, curSid(p));
  const lg = (cx.current ? S.leagues[p.ifa_league_id] : cx.lg) || {};
  const tname = cx.current ? p.team_name : (cx.row?.team_name || '');
  const rows = lg.standings || [];
  modal(`<div class="num" style="font-size:30px">טבלת הליגה</div><div class="muted" style="font-size:13px">לחיצה על שם קבוצה פותחת את דף הקבוצה בהתאחדות<br>${esc(lg.name || (cx.current ? p.league_name : cx.row?.league_name) || '')}${!rows.length ? (cx.current ? ' · ההתאחדות לא מפרסמת טבלה בליגה הזו' : ' · אין טבלה לעונה זו') : ''} · עודכן ${lg.updated_at ? new Date(lg.updated_at).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' }) : ''}</div>
    <div class="card" style="font-size:13px;overflow:hidden">
      <div style="display:grid;grid-template-columns:24px 1fr 30px 48px 30px;gap:4px;padding:8px 10px;background:var(--bg);font-weight:700" class="muted"><span>#</span><span>קבוצה</span><span>מש׳</span><span>שע׳</span><span>נק׳</span></div>
      ${rows.map((r) => `<div style="display:grid;grid-template-columns:24px 1fr 30px 48px 30px;gap:4px;padding:8px 10px;border-top:1px solid var(--line);${(r.team_id && r.team_id === cx.team) || (r.team && tname && r.team.startsWith(tname)) ? 'background:rgba(200,240,60,.14);color:var(--lime);font-weight:700' : ''}"><span>${r.pos}</span>${r.team_id ? `<a class="ell" href="https://www.football.org.il/team-details/?team_id=${r.team_id}&season_id=${lg.season_id || 28}" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline;text-decoration-color:rgba(255,255,255,.25)">${esc(r.team)}</a>` : `<span class="ell">${esc(r.team)}</span>`}<span>${r.played}</span><span>${esc(r.goals)}</span><b>${r.points}</b></div>`).join('')}
    </div><button class="btn2" data-close>סגירה</button>`);
};
actions.game = (el) => {
  const p = playerById(el.dataset.p); const g = S.games.find((x) => String(x.id) === el.dataset.g);
  const gp = S.gp.find((x) => x.game_id === g.id && x.player_id === p.id); const v = perspective(p, g);
  const m = modal(`<div class="num" style="font-size:28px">${esc(g.home_team)} – ${esc(g.away_team)}</div>
    <div class="card">
      <div class="row"><span class="muted">מסגרת</span><span>${esc(g.competition_name || (g.competition === 'cup' ? 'גביע' : 'ליגה'))}</span></div>
      <div class="row"><span class="muted">מועד</span><span>יום ${dayName(g.game_date)} ${fmtDate(g.game_date)} · ${g.kickoff_time ? g.kickoff_time.slice(0, 5) : 'שעה טרם נקבעה'}</span></div>
      <div class="row"><span class="muted">מגרש</span><span style="text-align:left">${venueLine(g.venue, { full: true, empty: 'טרם נקבע' })}</span></div>
      ${g.status === 'final' ? `<div class="row"><span class="muted">תוצאה</span>${g.home_score == null ? '<span class="muted">לא פורסמה תוצאה (ליגת ילדים)</span>' : `<span class="pill ${v.res}">${v.ours}:${v.theirs}</span>`}</div>` : ''}
      ${gp ? `<div class="row"><span class="muted">הרכב</span><b>${gp.status === 'starter' ? 'פתח בהרכב' : gp.status === 'sub_in' ? 'נכנס כמחליף' : gp.status === 'bench' ? (subsPending(gp) ? 'ספסל' : 'בסגל, לא שותף') : 'לא בסגל'}</b></div>
        ${subsPending(gp) ? `<div class="row"><span class="muted">דקות משחק</span><b>${SUBS_PENDING}</b></div>` : ''}
        ${gp.status === 'sub_in' ? `<div class="row"><span class="muted">נכנס בדקה</span><b>${gp.minute_in ?? '-'}</b></div>` : ''}
        ${gp.minute_out ? `<div class="row"><span class="muted">יצא בחילוף בדקה</span><b>${gp.minute_out}</b></div>` : ''}
        ${subsPending(gp) ? '' : `<div class="row"><span class="muted">דקות משחק</span><b>${gp.minutes}</b></div>`}
        <div class="row"><span class="muted">שערים / בישולים</span><b>${gp.goals || 0} / ${gp.assists || 0}</b></div>
        ${gp.yellow_cards || gp.red_cards ? `<div class="row"><span class="muted">כרטיסים</span><b>${gp.yellow_cards ? '🟨'.repeat(gp.yellow_cards) : ''}${gp.red_cards ? '🟥' : ''}</b></div>` : ''}` : ''}
    </div>
    ${gp ? `<label class="lbl">בישולים (ידני)<input class="field" type="number" min="0" name="assists" value="${gp.assists || 0}"></label>
    <label class="lbl" style="flex-direction:row;align-items:center;gap:10px;color:var(--ink)"><input type="checkbox" name="excluded_from_contract" ${gp.excluded_from_contract ? 'checked' : ''} style="width:22px;height:22px">לא לספור את המשחק בחישוב דקות החוזה (פציעה, נבחרת...)</label>
    <button class="btn" data-save>שמירה</button>` : ''}
    ${g.status !== 'final' ? `<a class="btn2" style="display:flex;align-items:center;justify-content:center;text-decoration:none;color:inherit" href="${icsHref(p, g)}" download="game.ics">+ הוספה ליומן</a>` : ''}
    <button class="btn2" data-go="#/game/${g.id}" data-close>כל פרטי המשחק (הרכבים, שערים, כרטיסים)</button>
    ${g.ifa_game_id ? `<a class="btn2" style="display:flex;align-items:center;justify-content:center;text-decoration:none;color:inherit" href="${IFA_GAME(g)}" target="_blank" rel="noopener">לדף המשחק באתר ההתאחדות ↗</a>` : ''}
    <button class="btn2" data-close>סגירה</button>`);
  const save = m.querySelector('[data-save]');
  if (save) save.onclick = async () => {
    const vals = { assists: +m.querySelector('[name=assists]').value || 0, excluded_from_contract: m.querySelector('[name=excluded_from_contract]').checked };
    const { error } = await sb.from('game_players').update(vals).eq('id', gp.id);
    if (error) return toast('שגיאה בשמירה'); Object.assign(gp, vals); m.remove(); toast('נשמר'); render();
  };
};

// ---------------------------------------------------------------- game screen (as on the IFA game page)
const EV_ICON = { goal: '⚽', penalty_goal: '⚽(פ)', own_goal: '⚽(ע)', yellow: '🟨', second_yellow: '🟨🟥', red: '🟥', sub_in: '🔼', sub_out: '🔽' };
async function gameScreen(q) {
  if (!morphNext) shell('פרטי המשחק', '<div class="spinner"></div>', { back: true });
  const { data: g } = await q;
  if (!g) return shell('פרטי המשחק', '<div class="card muted" style="padding:14px">המשחק לא נמצא.</div>', { back: true });
  const d = g.details || {};
  const ours = new Set(S.players.map((p) => p.ifa_player_id));
  const ourNames = Object.fromEntries(S.players.map((p) => [p.ifa_player_id, p]));
  const unsure = /^⚠️/.test(g.site_note || '');
  const off = !unsure && /נדח|בוטל|מבוטל|לא התקיים|הופסק/.test(g.site_note || '');
  const score = off ? '<span style="font-size:15px;color:#E5484D;font-weight:800">בוטל / נדחה</span>' : unsure ? '<span class="muted" style="font-size:15px">לא התקיים?</span>' : g.home_score == null ? (g.status === 'final' ? '<span class="muted" style="font-size:14px">ללא תוצאה</span>' : '<span class="muted" style="font-size:18px">–</span>')
    : `<span class="num" style="font-size:44px" dir="ltr">${g.away_score} : ${g.home_score}</span>`;
  const pl = (x) => {
    const mine = ours.has(x.id);
    const ev = (x.ev || []).filter(([k]) => k !== 'sub_in' || x.st === 'sub_in').map(([k, m]) => `<span class="gev">${EV_ICON[k] || k}${m != null ? ` ${m}'` : ''}</span>`).join('');
    const inner = `<span class="gno">${esc(x.no || '')}</span><span class="gname">${esc(x.name)}${x.c ? ' <span class="muted">(C)</span>' : ''}${ev ? `<span class="gevs">${ev}</span>` : ''}</span>`;
    return mine ? `<div class="gpl mine" data-go="#/player/${ourNames[x.id].id}">${inner}</div>` : `<div class="gpl">${inner}</div>`;
  };
  const side = (s, team) => {
    const ps = (d.players || []).filter((x) => x.side === s);
    // the group headings in yellow, so the agent sees at once who started, who came on and who stayed on the bench
    const grp = (st, label) => { const a = ps.filter((x) => x.st === st); return a.length ? `<div class="gsub ghead">${label}</div>${a.map(pl).join('')}` : ''; };
    const coach = d[s]?.coach || (s === 'home' ? g.home_coach : g.away_coach);
    return `<div class="card gside"><div class="gteam">${esc(team)}<span class="muted">${s === 'home' ? 'בית' : 'חוץ'}</span></div>
      ${ps.length ? grp('starter', 'הרכב פותח') + grp('sub_in', 'מחליפים שנכנסו') + grp('bench', 'ספסל – לא נכנסו') : '<div class="muted" style="font-size:13px;padding:6px 0">ההרכב עוד לא פורסם באתר ההתאחדות</div>'}
      ${coach ? `<div class="gsub muted">מאמן</div><div class="gpl gcoach"><span class="gname">${esc(coach)}</span></div>` : ''}</div>`;
  };
  // every event of the game, in time order; an own goal counts for (and is shown on the side of) the other team
  const evs = (d.players || []).flatMap((x) => (x.ev || []).map(([k, m]) => ({ x, k, m,
    side: k === 'own_goal' ? (x.side === 'home' ? 'guest' : 'home') : x.side }))).sort((a, b) => (a.m ?? 999) - (b.m ?? 999));
  const goals = evs.filter((e) => /goal/.test(e.k));
  const evTxt = (e) => `${EV_ICON[e.k] || e.k} ${myName(e.x)}${e.m != null ? ` <span class="muted">${e.m}'</span>` : ''}`;
  function myName(x) { return ours.has(x.id) ? `<b style="color:var(--lime)">${esc(x.name)}</b>` : esc(x.name); }
  // scorers: the home team's on the right, the away team's on the left (as the teams in the score above)
  const scorers = goals.length ? `<div class="gscorers">${['home', 'guest'].map((sd) => `<div>${goals.filter((e) => e.side === sd).map((e) => `<span>${evTxt(e)}</span>`).join('') || '<span class="muted">–</span>'}</div>`).join('')}</div>` : '';
  // game flow ("מהלך המשחק", as on the IFA game page): goals, substitutions and cards by minute, each on its team's side.
  // A substitution (who came on and who went off at the same minute, same team) is one line.
  const flowRows = [];
  for (const e of evs) {
    if (e.k === 'sub_out') continue;
    if (e.k === 'sub_in') {
      const out = evs.find((o) => o.k === 'sub_out' && o.side === e.side && o.m === e.m && !o.used);
      if (out) out.used = true;
      flowRows.push({ m: e.m, side: e.side, html: `🔄 ${myName(e.x)} <span class="muted">נכנס</span>${out ? `<br><span class="muted">במקום</span> ${myName(out.x)}` : ''}` });
    } else flowRows.push({ m: e.m, side: e.side, html: `${EV_ICON[e.k] || e.k} ${myName(e.x)}` });
  }
  for (const o of evs) if (o.k === 'sub_out' && !o.used) flowRows.push({ m: o.m, side: o.side, html: `${EV_ICON.sub_out} ${myName(o.x)} <span class="muted">יצא</span>` });
  flowRows.sort((a, b) => (a.m ?? 999) - (b.m ?? 999));
  const flow = flowRows.length ? `<details class="gflow"><summary class="btn2">מהלך המשחק</summary>
    <div class="card gflow-list"><div class="gflow-row gflow-head"><b>${esc(g.home_team)}</b><span></span><b>${esc(g.away_team)}</b></div>
    ${flowRows.map((r) => `<div class="gflow-row"><div>${r.side === 'home' ? r.html : ''}</div><span class="gflow-m" dir="ltr">${r.m != null ? r.m + "'" : ''}</span><div>${r.side === 'guest' ? r.html : ''}</div></div>`).join('')}</div></details>` : '';
  shell('פרטי המשחק', `<div class="stack">
    <div class="card" style="padding:16px;text-align:center;display:flex;flex-direction:column;gap:8px">
      <div class="muted" style="font-size:12.5px">${esc(g.competition_name || d.title || '')}</div>
      <div style="display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:8px">
        <b style="font-size:15px;line-height:1.3">${esc(g.home_team)}</b>${score}<b style="font-size:15px;line-height:1.3">${esc(g.away_team)}</b></div>
      <div class="muted" style="font-size:12.5px">יום ${dayName(g.game_date)} ${fmtDate(g.game_date)}${g.kickoff_time ? ' · ' + g.kickoff_time.slice(0, 5) : ''}</div>
      ${g.venue ? `<div style="font-size:13px">${venueLine(g.venue, { full: true })}</div>` : ''}
      ${g.site_note ? `<div style="color:var(--red);font-size:13px;font-weight:700">${esc(g.site_note)}</div>` : ''}
      ${scorers}
    </div>
    ${flow}
    ${g.ifa_game_id ? `<a class="btn" href="${IFA_GAME(g)}" target="_blank" rel="noopener" style="display:flex;align-items:center;justify-content:center;text-decoration:none">לדף המשחק באתר ההתאחדות ↗</a>` : ''}
    ${!g.details && g.status !== 'scheduled' ? '<div class="muted" style="font-size:12.5px">ההרכבים המלאים של המשחק הזה ייטענו מאתר ההתאחדות בסנכרון הקרוב. עד אז אפשר לראות אותם בקישור.</div>' : ''}
    ${g.details ? '<div class="gsides">' + side('home', g.home_team) + side('guest', g.away_team) + '</div><div class="muted" style="font-size:11.5px">השחקנים שלך מסומנים בירוק · ⚽ שער · 🟨 צהוב · 🟥 אדום · 🔼 נכנס · 🔽 יצא · מקור: football.org.il</div>' : ''}
  </div>`, { back: true });
}
route(/^\/game\/(\d+)$/, (m) => gameScreen(sb.from('games').select('*').eq('id', +m[1]).maybeSingle()));
route(/^\/g\/(\d+)$/, (m) => gameScreen(sb.from('games').select('*').eq('ifa_game_id', +m[1]).limit(1).maybeSingle()));

function icsHref(p, g) {
  const v = perspective(p, g);
  const d = g.game_date.replace(/-/g, '');
  const t = g.kickoff_time ? g.kickoff_time.slice(0, 5).replace(':', '') + '00' : null;
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SF//HE', 'BEGIN:VEVENT', `UID:${g.id}-${p.id}@safafarraj`,
    t ? `DTSTART;TZID=Asia/Jerusalem:${d}T${t}` : `DTSTART;VALUE=DATE:${d}`,
    t ? `DURATION:PT2H` : `DTEND;VALUE=DATE:${d}`,
    `SUMMARY:${p.name} – ${p.team_name} נגד ${v.opp}`, `LOCATION:${venueText(g.venue).replace(/[,;]/g, (c) => '\\' + c)}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  return 'data:text/calendar;charset=utf-8,' + encodeURIComponent(ics);
}

async function tabStats(p) {
  const sid = curSid(p), cx = seasonCtx(p, sid);
  const s = stats(p, sid);
  if (!cx.current && cx.row) {  // IFA season totals (cover games without published line-ups too)
    if (cx.row.goals != null) s.goals = cx.row.goals;
    if (cx.row.yellow_cards != null) s.yellow = cx.row.yellow_cards;
    if (cx.row.red_cards != null) s.red = cx.row.red_cards;
  }
  const { data: cs } = await sb.from('contracts').select('*').eq('player_id', p.id).in('contract_type', ['club', 'loan']).order('end_date', { ascending: false });
  const loanC = p.transfer_status === 'loan' && (cs || []).find((x) => x.contract_type === 'loan' && x.minutes_commitment_pct != null);
  const c = cx.current && (loanC || (cs || []).find((x) => x.contract_type === 'club')); const commit = c && c.minutes_commitment_pct != null ? +c.minutes_commitment_pct : null;
  const ok = commit == null ? null : s.pct >= commit;
  const color = ok == null ? 'var(--ink)' : ok ? 'var(--green)' : 'var(--red)';
  const gap = commit == null ? '' : ok ? `עוד ${Math.floor(s.played - commit / 100 * s.possible)} דק׳ עד אדום` : `חסר ${Math.ceil(commit / 100 * s.possible - s.played)} דק׳ ליעד של ${commit}% דקות משחק`;
  const bars = s.rows.map((r) => { const pl = r.gp && r.gp.status === 'played'; const mins = pl ? s.L / 2 : r.gp ? r.gp.minutes : 0; return `<button data-act="game" data-p="${p.id}" data-g="${r.g.id}" aria-label="פרטי המשחק" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;gap:2px;border:0;background:transparent;padding:0;min-width:0"><span class="num" style="font-size:14px">${pl ? '✓' : mins}</span><div style="width:100%;max-width:24px;border-radius:4px 4px 0 0;height:${Math.max(2, Math.round(mins / s.L * 110))}px;background:${mins ? 'var(--lime)' : 'rgba(255,255,255,.18)'}"></div></button>`; }).join('');
  const box = (v, l, c2 = 'var(--ink)') => `<div class="card" style="padding:12px 6px;text-align:center"><div class="num" style="font-size:40px;color:${c2}">${v}</div><div class="muted" style="font-size:12px">${l}</div></div>`;
  return `<div class="stack">${seasonSelect(p)}
    ${cx.current ? '' : `<div class="card" style="padding:12px 14px;font-size:14px">${esc(cx.row?.team_name || '')} · <span class="muted">${esc(cx.row?.league_name || '')}</span>${!cx.row?.backfilled_at ? '<div class="muted" style="font-size:13px;margin-top:6px">הנתונים של עונה זו בטעינה</div>' : s.games && !s.lineups ? '<div class="muted" style="font-size:13px;margin-top:6px">בעונה זו לא פורסמו הרכבים באתר ההתאחדות, לכן אין נתוני דקות. שערים וכרטיסים לפי סיכום העונה באתר.</div>' : ''}</div>`}
    <div class="card pitch" style="padding:18px;display:flex;flex-direction:column;gap:10px">
      <div class="sec">דקות משחק · ליגה + גביע</div>
      <div style="display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap"><span class="num" style="font-size:64px;color:${color}">${s.pct == null ? '–' : s.pct.toFixed(1) + '%'}</span><span class="muted" style="font-size:14px;padding-bottom:10px">${s.noMinutes ? 'באתר ההתאחדות לא פורסמו דקות משחק לעונה זו (ליגת ילדים) · מוצגת השתתפות בלבד' : `${s.played} / ${s.possible} דק׳${s.unknown ? ` · ${s.unknown} משחקים בלי נתוני דקות לא נכללו` : ''}`}</span></div>
      ${commit == null ? !cx.current ? '' : '<div class="muted" style="font-size:13px">אין עדיין חוזה מועדון עם התחייבות לדקות. הצבע יופיע אחרי הזנת החוזה.</div>'
      : `<div style="font-weight:700;font-size:14px;color:${color}">${ok ? 'עומד בהתחייבות החוזה' : 'לא עומד בהתחייבות החוזה'} (${gap})</div>
        <div style="height:12px;border-radius:6px;background:rgba(255,255,255,.08);position:relative;overflow:hidden"><div style="position:absolute;top:0;bottom:0;right:0;width:${Math.min(100, s.pct || 0)}%;background:${color}"></div><div style="position:absolute;top:0;bottom:0;right:${commit}%;width:2px;background:var(--ink)"></div></div>
        <div class="muted" style="font-size:12px">הקו הלבן = התחייבות בחוזה (${commit}%)</div>`}
    </div>
    <div class="grid3">${[['starts', s.starts, s.noMinutes ? 'שיחק ←' : 'פתח בהרכב ←', 'var(--lime)'], ['subs', s.subs, 'נכנס כמחליף ←'], ['unused', s.unused, 'לא שותף ←']].map(([k, v, l, c]) => `<button data-act="gameList" data-kind="${k}" data-p="${p.id}" style="border:0;padding:0;background:none;text-align:inherit">${box(v, l, c)}</button>`).join('')}</div>
    <div class="muted" style="font-size:12px;margin-top:-4px">מתוך ${s.games} משחקי הקבוצה ששוחקו · ${s.L} דק׳ למשחק</div>
    <div class="grid4"><button data-act="gameList" data-kind="goals" data-p="${p.id}" style="border:0;padding:0;background:none;text-align:inherit">${box(s.goals, 'שערים ←')}</button>${box(s.assists, 'בישולים*')}${box(s.yellow, 'צהובים', '#FFD43B')}${box(s.red, 'אדומים', 'var(--red)')}</div>
    <div class="muted" style="font-size:12px;margin-top:-4px">* בישולים מוזנים ידנית (לחיצה על משחק בלוח המשחקים)</div>
    <div class="card" style="padding:16px;display:flex;flex-direction:column;gap:10px"><div class="sec">דקות לפי משחק · לחיצה על עמודה לפרטי המשחק</div>
      <div style="position:relative;height:130px;display:flex;align-items:flex-end;gap:4px;border-bottom:1px solid rgba(255,255,255,.14)">${bars}</div>
      <div style="display:flex;gap:4px">${s.rows.map((r) => `<span class="muted" style="flex:1;font-size:9px;text-align:center">${fmtDate(r.g.game_date)}</span>`).join('')}</div></div>
  </div>`;
}

async function tabContracts(p) {
  const { data } = await sb.from('contracts').select('*').eq('player_id', p.id).order('created_at', { ascending: false });
  const hasLoan = p.transfer_status === 'loan' || (data || []).some((x) => x.contract_type === 'loan');  // loan tab: players on loan, or with a saved loan agreement
  const type = S.ui.ctype === 'loan' && !hasLoan ? 'club' : S.ui.ctype || (p.transfer_status === 'loan' ? 'loan' : 'club');
  const c = (data || []).find((x) => x.contract_type === type);
  const tname = { agent: 'חוזה עם הסוכן', club: 'חוזה עם המועדון', loan: 'הסכם השאלה' }[type];
  const dash = (v) => (v == null || v === '' ? '-' : esc(v));
  const days = c && c.end_date ? Math.round((new Date(c.end_date) - new Date(todayIso())) / 864e5) : null;
  const sched = type === 'agent' ? '4 חודשים · חודשיים · חודש · שבוע · יום לפני' : 'חצי שנה · 3 חודשים · חודש · שבוע · יום לפני';
  // the file link is prepared now: an iPhone blocks a window opened after waiting for the server
  const fileUrl = c && c.file_path ? (await sb.storage.from('contracts').createSignedUrl(c.file_path, 3600)).data?.signedUrl : null;
  return `<div class="stack">
    <div class="seg"><button class="${type === 'agent' ? 'on' : ''}" data-act="ctype" data-t="agent">חוזה עם הסוכן</button><button class="${type === 'club' ? 'on' : ''}" data-act="ctype" data-t="club">חוזה עם המועדון</button>${hasLoan ? `<button class="${type === 'loan' ? 'on' : ''}" data-act="ctype" data-t="loan">הסכם השאלה</button>` : ''}</div>
    ${c ? `
      ${!c.confirmed ? `<div style="background:rgba(255,181,71,.12);color:var(--amber);border-radius:12px;padding:10px 12px;font-size:13px">${type === 'loan' && !c.file_path ? 'ההשאלה זוהתה באתר ההתאחדות. העלה את הסכם ההשאלה והפרטים יתמלאו ממנו.' : 'הנתונים ממתינים לאישורך'}</div>` : ''}
      <div class="card pitch" style="padding:18px;display:flex;align-items:center;gap:14px">
        <div style="text-align:center"><div class="num" style="font-size:64px;color:var(--lime)">${days ?? '–'}</div><div class="muted" style="font-size:12px">ימים לסיום</div></div>
        <div class="muted" style="font-size:13px">התראות: ${sched}</div></div>
      ${c.file_path ? (fileUrl ? `<a class="btn2 filebtn" href="${esc(fileUrl)}" target="_blank" rel="noopener">📄 פתיחת קובץ החוזה</a>` : '<div class="muted" style="font-size:13px">לא הצלחתי לטעון את קובץ החוזה. נסה לרענן.</div>') : ''}
      <div class="card">
        <div class="row"><span class="muted">מועד תחילה</span><b>${dash(c.start_date && c.start_date.split('-').reverse().join('/'))}</b></div>
        <div class="row"><span class="muted">מועד סיום</span><b>${dash(c.end_date && c.end_date.split('-').reverse().join('/'))}</b></div>
        ${type === 'loan' ? `<div class="row"><span class="muted">מושאל מ</span><b>${dash(c.loan_from_club || p.loan_from)}</b></div>
        <div class="row"><span class="muted">מושאל ל</span><b>${dash(c.loan_to_club || p.loan_to)}</b></div>` : ''}
        ${type === 'loan' ? `<div class="row"><span class="muted">התחייבות לדקות משחק</span><b>${c.minutes_commitment_pct != null ? c.minutes_commitment_pct + '%' : '-'}</b></div>
        <div class="row"><span class="muted">סעיף דקות / ביצועים</span><b>${dash(c.performance_clause)}</b></div>
        <div class="row"><span class="muted">שכר / חלוקת שכר</span><b>${dash(c.salary)}</b></div>
        <div class="row"><span class="muted">אופציית רכישה</span><b>${dash(c.purchase_option)}</b></div>
        <div class="row"><span class="muted">החזרה מוקדמת</span><b>${dash(c.recall_clause)}</b></div>
        <div class="row"><span class="muted">אופציה להארכת ההשאלה</span><b>${dash(c.extension_option)}</b></div>
        <div class="row"><span class="muted">תשלומים / פיצויים</span><b>${dash(c.release_clause)}</b></div>`
        : type === 'club' ? `<div class="row"><span class="muted">התחייבות לדקות משחק</span><b>${c.minutes_commitment_pct != null ? c.minutes_commitment_pct + '%' : '-'}</b></div>
        <div class="row"><span class="muted">סעיף דקות / ביצועים</span><b>${dash(c.performance_clause)}</b></div>
        <div class="row"><span class="muted">הנחות</span><b>${dash(c.discounts)}</b></div>
        <div class="row"><span class="muted">דמי נסיעות</span><b>${dash(c.travel_allowance)}</b></div>
        <div class="row"><span class="muted">שכר</span><b>${dash(c.salary)}</b></div>
        <div class="row"><span class="muted">סעיף שחרור</span><b>${dash(c.release_clause)}</b></div>
        <div class="row"><span class="muted">אופציה להארכה</span><b>${dash(c.extension_option)}</b></div>` : `<div class="row"><span class="muted">עמלת סוכן</span><b>${dash(c.agent_fee)}</b></div>`}
      </div>
      ${c.special_terms ? `<div class="card" style="padding:12px 14px"><div style="font-size:12px;color:var(--amber);font-weight:700;margin-bottom:6px">⭐ תנאים מיוחדים${c.special_terms_ref ? ' · ' + esc(c.special_terms_ref) : ''}</div><div style="font-size:14px;line-height:1.6;white-space:pre-line;overflow-wrap:anywhere">${esc(c.special_terms)}</div></div>` : ''}
      <button class="btn2" data-act="editContract" data-p="${p.id}" data-t="${type}" data-id="${c.id}">${type === 'loan' && !c.file_path ? 'העלאת הסכם ההשאלה' : `עריכה ${!c.confirmed ? 'ואישור' : ''}`}</button>
      <button class="btn2" data-act="delContract" data-id="${c.id}" data-name="${esc(tname)}" style="border-color:rgba(255,90,90,.55);color:#FF7A7A">🗑️ מחיקת ${esc(tname)}</button>`
    : `<div class="card muted" style="padding:14px;font-size:14px">אין עדיין ${tname}. אפשר להעלות את הקובץ כאן, או לשלוח אותו ל-Claude בשיחה והוא ימלא את הפרטים בשבילך לאישורך.</div>`}
    <button class="btn" data-act="editContract" data-p="${p.id}" data-t="${type}">העלאת חוזה חדש</button>
  </div>`;
}
actions.ctype = (el) => { S.ui.ctype = el.dataset.t; render(); };
actions.delContract = async (el) => {
  if (!confirm(`למחוק את ${el.dataset.name}?\nגם הקובץ וההתראות על סיום החוזה יימחקו.`)) return;
  const { data: c } = await sb.from('contracts').select('id,file_path,player_id').eq('id', el.dataset.id).single();
  const { error } = await sb.from('contracts').delete().eq('id', el.dataset.id);
  if (error) return toast('המחיקה נכשלה');
  if (c?.file_path) await sb.storage.from('contracts').remove([c.file_path]).catch(() => {});
  await sb.from('notifications').delete().eq('kind', 'contract').like('dedupe_key', `contract:${+el.dataset.id}:%`).is('sent_at', null);
  toast('נמחק'); render();
};
actions.openFile = async (el) => {
  const { data, error } = await sb.storage.from(el.dataset.bucket).createSignedUrl(el.dataset.path, 600);
  if (error) return toast('לא ניתן לפתוח את הקובץ'); window.open(data.signedUrl, '_blank');
};
actions.editContract = async (el) => {
  let c = el.prefill ? { ...el.prefill, id: undefined } : {};
  if (el.dataset.id) c = (await sb.from('contracts').select('*').eq('id', el.dataset.id).single()).data || {};
  const loan = el.dataset.t === 'loan', club = el.dataset.t === 'club' || loan;
  const num = (v) => { const n = String(v ?? '').match(/\d+(?:\.\d+)?/); return n ? n[0] : ''; };  // "60%" → 60 (a number field drops text)
  const f = (name, label, type = 'text') => `<label class="lbl">${label}<input class="field" type="${type}" name="${name}" value="${esc(type === 'number' ? num(c[name]) : (c[name] ?? ''))}"></label>`;
  const m = modal(`<div class="num" style="font-size:30px">${loan ? 'הסכם השאלה' : club ? 'חוזה עם המועדון' : 'חוזה עם הסוכן'}</div>
    ${el.prefill?.warnings?.length ? `<div style="background:rgba(255,181,71,.14);color:var(--amber);border-radius:12px;padding:10px 12px;font-size:13px">⚠️ לא נמצא בקובץ או לא ודאי – בדוק במיוחד: ${esc(el.prefill.warnings.join(' · '))}</div>` : el.prefill ? '<div style="background:rgba(163,230,53,.12);color:var(--lime);border-radius:12px;padding:10px 12px;font-size:13px">✓ נמצאו כל השדות המרכזיים: תקופה, אופציה, דקות ופיצוי (אם קיימים בחוזה).</div>' : ''}
    ${c.replace_id ? `<div style="background:rgba(255,181,71,.14);color:var(--amber);border-radius:12px;padding:10px 12px;font-size:13px">🔁 בשמירה ההסכם הזה יחליף את ${esc(c.replace_label || 'החוזה הקיים')} (הקודם יימחק).</div>` : ''}
    ${el.prefill ? `<div class="card" style="padding:10px 12px;font-size:13px">הנתונים חולצו מהחוזה על ידי העוזר. בדוק, תקן אם צריך, ואשר. שדה ריק יוצג כ"-".${c.file_path ? ' הקובץ כבר מצורף.' : ''}</div>` : ''}
    ${el.prefill && c.file_path
      ? `<div class="card" style="padding:10px 12px;font-size:13px;color:var(--lime)">📄 הקובץ צורף ונקרא – השדות מולאו ממנו. אין צורך להעלות או לקרוא אותו שוב.</div>
         <div class="muted" style="font-size:12px" data-readst></div>`
      : `<label class="lbl">${c.file_path ? 'החלפת הקובץ (לא חובה)' : 'קובץ החוזה (PDF / Word / תמונה / סריקה)'}<input class="field" type="file" name="file" accept=".pdf,.docx,image/*" style="padding-top:10px"></label>
         ${c.file_path ? '<button class="btn2" style="height:38px;font-size:13px" data-readagain type="button">📄 מילוי השדות מהקובץ השמור (לא חובה)</button>' : ''}
         <div class="muted" style="font-size:12px" data-readst>${c.file_path ? '' : 'אחרי בחירת הקובץ השדות יתמלאו אוטומטית מתוך החוזה – בדוק ואשר.'}</div>`}
    ${f('start_date', 'מועד תחילה', 'date')}${f('end_date', 'מועד סיום', 'date')}
    <label class="lbl">תאריך לידה של השחקן<input class="field" type="date" name="player_birth_date" value="${esc(c.player_birth_date || (playerById(el.dataset.p) || {}).birth_date || '')}"><span class="muted" style="font-size:11px">נשמר גם בדף האישי של השחקן</span></label>
    ${loan ? f('loan_from_club', 'מושאל מקבוצה') + f('loan_to_club', 'מושאל לקבוצה') + f('minutes_commitment_pct', 'התחייבות לדקות משחק (%)', 'number') + f('performance_clause', 'סעיף דקות / ביצועים') + f('salary', 'שכר / חלוקת שכר') + f('purchase_option', 'אופציית רכישה') + f('recall_clause', 'החזרה מוקדמת') + f('extension_option', 'אופציה להארכת ההשאלה') + f('release_clause', 'תשלומים / פיצויים')
      : club ? f('minutes_commitment_pct', 'התחייבות לדקות משחק (%)', 'number') + f('performance_clause', 'סעיף דקות / ביצועים') + f('discounts', 'הנחות') + f('travel_allowance', 'דמי נסיעות') + f('salary', 'שכר') + f('release_clause', 'סעיף שחרור') + f('extension_option', 'אופציה להארכה') : f('agent_fee', 'עמלת סוכן')}
    <label class="lbl">תנאים מיוחדים<textarea class="field" name="special_terms_ref" rows="2" style="height:auto;padding-top:10px;resize:vertical" placeholder="לאיזה סעיף בחוזה להפנות? למשל: סעיף 6, או סעיפים 4 ו-7.2">${esc(c.special_terms_ref || '')}</textarea><span class="muted" style="font-size:11px">אקרא את הסעיף מהחוזה, אסכם אותו ואציג אותו בדף השחקן</span></label>
    ${c.special_terms ? `<div class="card" style="padding:10px 12px;font-size:13px;white-space:pre-line"><b>מה נקלט עד עכשיו:</b>\n${esc(c.special_terms)}</div>` : ''}
    <button class="btn" data-save>שמירה ואישור</button><button class="btn2" data-close>ביטול</button>`);
  // read the chosen file and let the assistant fill the fields (validity, birth date, clauses)
  let readText = null, readFor = null;
  const fileInp = m.querySelector('[name=file]');
  if (fileInp) fileInp.onchange = (ev) => { const file = ev.target.files[0]; if (file) readAndFill(file, false); };
  const again = m.querySelector('[data-readagain]');
  if (again) again.onclick = async () => {
    const st = m.querySelector('[data-readst]'); st.textContent = 'מוריד את הקובץ השמור…';
    const { data: blob } = await sb.storage.from('contracts').download(c.file_path);
    if (!blob) { st.textContent = 'לא הצלחתי לפתוח את הקובץ השמור.'; return; }
    const name = c.file_path.split('/').pop();
    readAndFill(new File([blob], name, { type: blob.type || (/\.pdf$/i.test(name) ? 'application/pdf' : '') }), true);
  };
  const readAndFill = async (file, saved) => {
    const st = m.querySelector('[data-readst]');
    const save = m.querySelector('[data-save]'); save.disabled = true;
    try {
      st.textContent = 'קורא את החוזה…';
      readText = await readDocText(file, (msg) => { st.textContent = msg; }); readFor = saved ? 'saved' : file;
      if (!readText || readText.replace(/\s+/g, '').length < 40) { st.textContent = (S.docReadError || 'לא נמצא טקסט קריא בקובץ (אולי הצילום מטושטש או חתוך). אפשר לצלם שוב בתאורה טובה, או למלא ידנית.'); return; }
      st.textContent = 'מחלץ את נתוני החוזה…';
      const small = file.type.startsWith('image/') ? await shrinkImage(file) : file;   // a big phone photo is made smaller so the server can look at it too
      const extra = saved ? { file_path: c.file_path } : (small && small.size < 3_500_000 && (isPdf(file) || /^image\/(jpeg|png|webp)$/.test(small.type)) ? { file_b64: await fileB64(small), file_type: isPdf(file) ? 'application/pdf' : small.type } : {});
      const ask = () => sb.functions.invoke('bot', { body: { mode: 'extract_contract', contract_type: loan ? 'loan' : club ? 'club' : 'agent', doc_text: readText.slice(0, 50000), player_id: +el.dataset.p, ...extra } });
      let { data } = await ask();
      if (data?.error === 'busy') { st.textContent = 'השירות עמוס – מנסה שוב בעוד רגע…'; await new Promise((r) => setTimeout(r, 15000)); ({ data } = await ask()); }   // one automatic retry
      if (data?.error === 'busy') { st.textContent = 'השירות החינמי עמוס כרגע. נסה שוב בעוד דקה (כפתור "קריאה מחדש").'; return; }
      const fields = data?.fields || {};
      let n = 0;
      for (const [k, v] of Object.entries(fields)) {
        const inp = m.querySelector(`input[name="${k}"]:not([type=file])`);
        const val = inp && inp.type === 'number' ? (String(v).match(/\d+(?:\.\d+)?/) || [''])[0] : v;
        if (inp && val != null && val !== '' && (!saved || inp.value !== String(val))) { inp.value = val; inp.style.borderColor = 'var(--lime)'; n++; }
      }
      const warn = data?.warnings || [];
      st.textContent = (n ? `מולאו ${n} שדות מתוך החוזה (מסומנים בירוק).` : 'לא נמצאו בחוזה נתונים למילוי אוטומטי. אפשר למלא ידנית.') + (warn.length ? ` ⚠️ לא נמצא או לא ודאי: ${warn.join(' · ')}.` : '');
    } catch (e) { console.error(e); st.textContent = 'הקריאה האוטומטית נכשלה. אפשר למלא ידנית.'; }
    finally { save.disabled = false; }
  };
  // opened from the assistant: if key fields are still empty, finish the reading by itself (no button needed)
  if (el.prefill) {
    const empty = ['start_date', 'end_date'].some((k) => { const i = m.querySelector(`input[name="${k}"]`); return i && !i.value; });
    if (empty && c.file_text) {
      (async () => {
        const st = m.querySelector('[data-readst]'); const save = m.querySelector('[data-save]');
        st.textContent = 'משלים נתונים מהחוזה…'; save.disabled = true;
        try {
          const { data } = await sb.functions.invoke('bot', { body: { mode: 'extract_contract', contract_type: loan ? 'loan' : club ? 'club' : 'agent', doc_text: c.file_text, player_id: +el.dataset.p, file_path: c.file_path } });
          let n = 0;
          for (const [k, v] of Object.entries(data?.fields || {})) {
            const inp = m.querySelector(`input[name="${k}"]:not([type=file])`);
            const val = inp && inp.type === 'number' ? (String(v).match(/\d+(?:\.\d+)?/) || [''])[0] : v;
            if (inp && !inp.value && val != null && val !== '') { inp.value = val; inp.style.borderColor = 'var(--lime)'; n++; }
          }
          st.textContent = n ? `הושלמו ${n} שדות נוספים מהחוזה (בירוק). בדוק ואשר.` : 'כל מה שנמצא בחוזה כבר מולא. שדות ריקים – אפשר למלא ידנית.';
        } catch (e) { st.textContent = 'אפשר למלא ידנית את השדות הריקים.'; }
        finally { save.disabled = false; }
      })();
    } else if (el.prefill) {
      // mark what the assistant filled
      for (const [k, v] of Object.entries(el.prefill)) { const inp = m.querySelector(`input[name="${k}"]:not([type=file])`); if (inp && v) inp.style.borderColor = 'var(--lime)'; }
    }
  }
  m.querySelector('[data-save]').onclick = async (ev) => {
    ev.target.disabled = true;
    const vals = { player_id: +el.dataset.p, contract_type: el.dataset.t, confirmed: true, updated_at: new Date().toISOString() };
    m.querySelectorAll('input[name]:not([type=file]), textarea[name]').forEach((i) => { vals[i.name] = i.value.trim() === '' ? null : i.value.trim(); });
    // the player's birth date goes to his profile, not to the contract
    const bd = vals.player_birth_date; delete vals.player_birth_date;
    if (bd && bd !== (playerById(el.dataset.p) || {}).birth_date) { await sb.from('players').update({ birth_date: bd }).eq('id', +el.dataset.p); }
    if (vals.contract_type === 'loan') {  // the loan agreement also updates the player's status
      await sb.from('players').update({ transfer_status: 'loan', ...(vals.loan_from_club ? { loan_from: vals.loan_from_club } : {}), ...(vals.loan_to_club ? { loan_to: vals.loan_to_club } : {}), ...(vals.end_date ? { loan_until: vals.end_date } : {}) }).eq('id', +el.dataset.p);
    }
    const file = m.querySelector('[name=file]')?.files[0];
    if (file) {
      const path = `${el.dataset.p}/${el.dataset.t}-${Date.now()}-${file.name.replace(/[^\w.]+/g, '_')}`;
      const up = await sb.storage.from('contracts').upload(path, file);
      if (up.error) { ev.target.disabled = false; return toast('שגיאה בהעלאת הקובץ'); }
      vals.file_path = path;
    }
    if (!vals.file_path && c.file_path) vals.file_path = c.file_path;
    if (readText && (readFor === 'saved' && !file)) vals.file_text = readText;
    if (file && readFor === file && readText) vals.file_text = readText;
    else if (file && (isWord(file) || isPdf(file) || file.type.startsWith('image/'))) { ev.target.textContent = 'קורא את הקובץ…'; vals.file_text = await readDocText(file, (msg) => { ev.target.textContent = msg; }); }
    else if (!file && !vals.file_text && c.file_text) vals.file_text = c.file_text;
    // the minutes % is never left empty when the minutes clause states it
    if (vals.minutes_commitment_pct == null && vals.performance_clause && /דק/.test(vals.performance_clause)) { const mm = vals.performance_clause.match(/(\d{1,3})\s*%/); if (mm && +mm[1] <= 100) vals.minutes_commitment_pct = mm[1]; }
    // special terms: the agent names the clause, the assistant reads it from the contract and summarises it
    if (!vals.special_terms_ref) vals.special_terms = null;
    else if (vals.special_terms_ref !== (c.special_terms_ref || null) || !c.special_terms || file) {
      if (!vals.file_text) { vals.special_terms = null; toast('אין טקסט מהחוזה – לא הצלחתי לקרוא את התנאים המיוחדים'); }
      else {
        ev.target.textContent = 'קורא את התנאים המיוחדים…';
        const { data: st } = await sb.functions.invoke('bot', { body: { mode: 'special_terms', ref: vals.special_terms_ref, doc_text: vals.file_text.slice(0, 50000) } });
        vals.special_terms = st?.text || null;
        if (!st?.text) toast(st?.error === 'busy' ? 'השירות עמוס – התנאים המיוחדים לא סוכמו. פתח עריכה ושמור שוב בעוד דקה.' : 'לא מצאתי את הסעיף הזה בחוזה. בדוק את מספר הסעיף.');
      }
    }
    // a new contract of the same type for the same player whose period overlaps an existing one (or that one is empty)
    // replaces it instead of adding a duplicate; a renewal that starts after the old one ends stays a separate contract
    let targetId = c.id || c.replace_id;  // "replace the existing contract with the attached one"
    if (!targetId) {
      const { data: same } = await sb.from('contracts').select('id,start_date,end_date').eq('player_id', vals.player_id).eq('contract_type', vals.contract_type).order('created_at', { ascending: false });
      const hit = (same || []).find((x) => !x.end_date || !vals.start_date || x.end_date >= vals.start_date);
      if (hit) targetId = hit.id;
    }
    const r = targetId ? await sb.from('contracts').update(vals).eq('id', targetId) : await sb.from('contracts').insert(vals);
    if (r.error) { ev.target.disabled = false; return toast('שגיאה בשמירה'); }
    m.remove(); toast('החוזה נשמר'); if (bd || vals.contract_type === 'loan') await loadCore(); render();
  };
};


// ---------------------------------------------------------------- shareable player profile
// An English profile in WhatsApp style (as agents send to clubs) + a public highlights page /p/<token>
// whose link preview shows the chosen photo. Details are filled from the app and translated once, editable.
const POS_EN = [[/שוער/, 'GK', 'Goalkeeper'], [/בלם/, 'CB', 'Center Back'], [/מגן ימ/, 'RB', 'Right Back'], [/מגן שמ/, 'LB', 'Left Back'],
  [/קשר אחורי|קשר הגנתי|קשר\s*6(?!\d)/, 'CDM', 'Defensive Midfielder'], [/קשר קדמי|קשר התקפי|קשר\s*10(?!\d)/, 'CAM', 'Attacking Midfielder'], [/קשר/, 'CM', 'Center Midfielder'],
  [/כנף ימ/, 'RW', 'Right Winger'], [/כנף שמ/, 'LW', 'Left Winger'], [/חלוץ/, 'ST', 'Striker']];
const FOOT_EN = { 'ימין': 'Right', 'שמאל': 'Left', 'שתיהן': 'Both', 'שתי הרגליים': 'Both' };
const NAT_EN = { 'ישראל': ['Israel', '🇮🇱'] };
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SHARE_BASE = 'https://player-highlights-il.vercel.app/p/';  // the public domain for shared profiles (also served by this project)
// the link carries the player's English name: /p/ahmad-ghanayem-51f9b734a6ba
const shareSlug = (f, p, token) => `${String(f.name_en || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'player'}-${String(token).replace(/-/g, '').slice(0, 12)}`;
const IFA_PLAYER = (id) => `https://www.football.org.il/players/player/?player_id=${id}`;
function ageOf(iso) { const b = new Date(iso + 'T00:00:00'), n = new Date(); let a = n.getFullYear() - b.getFullYear(); if (n.getMonth() < b.getMonth() || (n.getMonth() === b.getMonth() && n.getDate() < b.getDate())) a--; return a; }
function profileText(p, f, token) {
  const born = p.birth_date ? (() => { const [y, m, d] = p.birth_date.split('-').map(Number); return `${MONTHS_EN[m - 1]} ${d}, ${y} (${ageOf(p.birth_date)})`; })() : '';
  return [`${f.name_en || p.name}🏃`, '',
    f.nationality_en && `🌍 ${f.nationality_en} ${f.flag || ''}`.trim(),
    born && `📅 ${born}`,
    f.team_en && `🔰 ${f.team_en}${f.league_en ? ` (${f.league_en})` : ''}`,
    (f.pos_long || f.pos_short) && `📍 ${f.pos_long && f.pos_short ? `${f.pos_long} (${f.pos_short})` : f.pos_long || f.pos_short}`,   // "Right Winger (RW)"
    f.height_cm && `📏 ${(f.height_cm / 100).toFixed(2)}m`,
    f.weight_kg && `⚖️ ${f.weight_kg}kg`,
    f.foot_en && `🦶 ${f.foot_en} Foot`,
    '', token && `🎥 ${SHARE_BASE}${token === '••••' ? '••••' : shareSlug(f, p, token)}`, '',
    p.ifa_player_id && `👤 ${IFA_PLAYER(p.ifa_player_id)}`].filter((x) => x !== false && x !== null && x !== undefined && x !== 0)
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
function profileDefaults(p) {
  /* several positions: "Center Back / Right Back (CB/RB)" */
  const ps = /כל התפקידים/.test(p.position || '') ? [] : posCodes(p.position).map((c) => POS_EN.find((x) => x[1] === c)).filter(Boolean);
  const pos = ps.length ? [null, ps.map((x) => x[1]).join('/'), ps.map((x) => x[2]).join(' / ')] : null;
  const nat = NAT_EN[p.citizenship] || [p.citizenship || '', ''];
  const y = new Date().getMonth() >= 6 ? new Date().getFullYear() : new Date().getFullYear() - 1;  // the season starts in July
  return { name_en: '', team_en: '', league_en: '', pos_short: pos ? pos[1] : '', pos_long: pos ? pos[2] : '',
    nationality_en: nat[0], flag: nat[1], foot_en: FOOT_EN[p.strong_foot] || '', height_cm: null, weight_kg: null, photo_path: null,
    season_label: `${String(y).slice(2)}-${String(y + 1).slice(2)}` };
}
route(/^\/share\/(\d+)$/, async (m) => {
  const p = playerById(m[1]); if (!p) return go('#/');
  if (!morphNext) shell('פרופיל לשליחה', '<div class="spinner"></div>', { back: `#/player/${p.id}` });
  const [{ data: prof }, { data: photos }, { data: clips }] = await Promise.all([
    sb.from('player_profiles').select('*').eq('player_id', p.id).maybeSingle(),
    sb.from('media').select('id,file_path,media_type').eq('player_id', p.id).eq('media_type', 'photo').order('created_at', { ascending: false }),
    sb.from('media').select('id,created_at,file_path,action_type,game_id,game_description,taken_on,player_id').eq('player_id', p.id).eq('media_type', 'video').order('taken_on', { ascending: false })]);
  const f = { ...profileDefaults(p), ...(prof || {}) };
  for (const k of Object.keys(f)) if (f[k] === null && profileDefaults(p)[k]) f[k] = profileDefaults(p)[k];
  const urls = await Promise.all((photos || []).map((x) => sb.storage.from('media').createSignedUrl(x.file_path, 3600).then((r) => ({ path: x.file_path, url: r.data?.signedUrl }))));
  const curls = await Promise.all((clips || []).map((x) => sb.storage.from('media').createSignedUrl(x.file_path, 3600).then((r) => r.data?.signedUrl || '')));
  const cl = (clips || []).map((x, i) => ({ ...x, url: curls[i] }));
  // the clips for the video: what was chosen last time, otherwise this season's (or all, when this season has none)
  const ids = new Set(cl.map((x) => x.id));
  const saved = (prof?.highlight_clip_ids || []).filter((id) => ids.has(id));
  const thisSeason = cl.filter((x) => seasonOf(clipDate(x)) === curSeason()).map((x) => x.id);
  const sel = new Set(saved.length ? saved : thisSeason.length ? thisSeason : cl.map((x) => x.id));
  const hlSeasons = new Set(cl.filter((x) => sel.has(x.id)).map((x) => seasonOf(clipDate(x))));
  S.share = { p, f, token: prof?.token || null, photos: urls.filter((x) => x.url), clips: cl, hl: prof || {}, sel, hlSeasons };
  drawShare();
  if (!prof) shareAutoFill(true);
  if (prof && (prof.highlights_status === 'queued' || prof.highlights_status === 'working')) S.hlTimer = setTimeout(hlPoll, 5000);
});
function drawShare() {
  const { p, f, token, photos } = S.share; const el = document.querySelector('main'); if (!el || !location.hash.startsWith('#/share/')) return;
  const field = (k, label, ph = '', type = 'text') => `<label class="lbl">${label}<input class="field" data-sf="${k}" type="${type}" ${type === 'number' ? 'inputmode="decimal"' : 'dir="ltr"'} value="${esc(f[k] ?? '')}" placeholder="${esc(ph)}"></label>`;
  const pick = (path, url, label) => `<button class="sphoto ${(f.photo_path || null) === path ? 'on' : ''}" data-act="sharePhoto" data-path="${esc(path || '')}">${url ? `<img src="${esc(url)}" alt="">` : '<span>—</span>'}<small>${label}</small></button>`;
  el.innerHTML = `<div class="stack">
    <div class="card" style="padding:14px;display:flex;flex-direction:column;gap:10px">
      <b>תמונה לתצוגה המקדימה בוואטסאפ</b>
      <div class="sphotos">${pick(null, p.photo_url, 'התאחדות')}${photos.map((x, i) => pick(x.path, x.url, `שלי ${i + 1}`)).join('')}
        <label class="sphoto add">＋<small>העלאה</small><input type="file" accept="image/*" data-act="sharePhotoUp" hidden></label></div>
      <span class="muted" style="font-size:11px">מומלץ תמונה שלך (מהשחקן או מההורים) – ולא תמונה מאתר ההתאחדות.</span>
    </div>
    <div class="card" style="padding:14px;display:flex;flex-direction:column;gap:8px">
      <div style="display:flex;align-items:center;gap:8px"><b style="flex:1">הפרטים באנגלית</b><button class="btn2" style="height:34px;padding:0 12px;font-size:13px" data-act="shareAuto">✨ מילוי אוטומטי</button></div>
      ${field('name_en', 'שם', 'Ahmad Ghanayem')}
      <div class="grid2">${field('nationality_en', 'אזרחות', 'Israel')}${field('flag', 'דגל', '🇮🇱')}</div>
      ${field('team_en', 'קבוצה', 'Bnei Sakhnin')}${field('league_en', 'ליגה', 'Israel U17 National League')}
      <div class="grid2">${field('pos_short', 'עמדה (קיצור)', 'CM / CDM')}${field('foot_en', 'רגל', 'Right')}</div>
      ${field('pos_long', 'עמדה (מלא)', 'Center Midfielder & Defensive Midfielder')}
      <div class="grid2">${field('height_cm', 'גובה (ס״מ)', '179', 'number')}${field('weight_kg', 'משקל (ק״ג)', '70', 'number')}</div>
      ${field('season_label', 'עונת ההיילייטס', '26-27')}
      <span class="muted" style="font-size:11px">תאריך הלידה, הגיל והקישור להתאחדות נלקחים אוטומטית מהאפליקציה.</span>
    </div>
    <div id="hlBox">${highlightsBox()}</div>
    <p class="sec" style="margin:4px 0 0">תצוגה מקדימה</p>
    <div class="wa-bubble" id="sharePrev">${esc(profileText(p, f, token || '••••')).replace(/\n/g, '<br>')}</div>
    <button class="btn" data-act="shareSend">📤 שליחה בוואטסאפ</button>
    <button class="btn2" data-act="shareSave">שמירה</button>
    ${token ? `<a class="btn2" href="${SHARE_BASE}${shareSlug(f, p, token)}" target="_blank" rel="noopener" style="display:flex;align-items:center;justify-content:center;text-decoration:none;color:inherit">צפייה בדף ההיילייטס ↗</a>` : ''}
  </div>`;
  el.querySelectorAll('[data-sf]').forEach((i) => i.oninput = () => {
    f[i.dataset.sf] = i.type === 'number' ? (i.value ? +i.value : null) : i.value.trim() || null;
    document.getElementById('sharePrev').innerHTML = esc(profileText(p, f, token || '••••')).replace(/\n/g, '<br>');
  });
  const up = el.querySelector('[data-act=sharePhotoUp]'); if (up) up.onchange = () => sharePhotoUpload(up.files[0]);
}
// the joined highlights video (built in the background by GitHub: intro + all the player's clips)
function highlightsBox() {
  const { clips: all, hl, token, sel, hlSeasons } = S.share;
  const clips = all.filter((x) => sel.has(x.id)); const n = clips.length;
  const when = hl.highlights_updated_at ? new Date(hl.highlights_updated_at) : null;
  const newer = when && clips.some((c) => new Date(c.created_at) > when);
  const st = hl.highlights_status;
  const line = !n ? '<span class="muted" style="font-size:13px">אין עדיין סרטונים לשחקן. מעלים בדף השחקן ← "סרטונים ותמונות".</span>'
    : st === 'queued' || st === 'working' ? '<span style="font-size:13px">⏳ הסרטון בהכנה… בערך 2–3 דקות. אפשר לצאת מהמסך.</span>'
    : st === 'error' ? `<span style="font-size:13px;color:#ff6b6b">⚠️ היצירה נכשלה: ${esc(hl.highlights_error || '')}</span>`
    : st === 'ready' ? `<span style="font-size:13px">✅ מוכן · ${hl.highlights_clips || n} קטעים · עודכן ${fmtDateFull(hl.highlights_updated_at.slice(0, 10))}</span>${newer ? '<span style="font-size:12px;color:#F5C542">יש סרטונים חדשים מאז – כדאי לעדכן את הסרטון.</span>' : ''}`
    : `<span class="muted" style="font-size:13px">${n} סרטונים מוכנים לחיבור. הסרטון ייפתח מהקישור בהודעה, בלי צורך באפליקציה.</span>`;
  const busy = st === 'queued' || st === 'working';
  // which seasons, and in them which clips
  const seasons = [...new Set(all.map((x) => seasonOf(clipDate(x))).filter(Boolean))].sort().reverse();
  const pick = all.length ? `<div style="display:flex;flex-direction:column;gap:8px">
    <span style="font-size:13.5px;font-weight:700">מאילו עונות?</span>
    <div class="scroll-x" style="margin:0 -14px;padding:0 14px"><div class="ychips">${seasons.map((y) => `<button class="ychip ${hlSeasons.has(y) ? 'on' : ''}" data-act="hlSeason" data-v="${y}">עונת ${y}</button>`).join('')}</div></div>
    ${[...hlSeasons].sort().reverse().map((y) => { const list = all.filter((x) => seasonOf(clipDate(x)) === y); const on = list.filter((x) => sel.has(x.id)).length;
      return `<div style="display:flex;align-items:center;gap:8px;margin-top:4px"><b style="flex:1;font-size:13.5px">עונת ${y} · נבחרו ${on} מתוך ${list.length}</b>
        <button class="btn2" style="height:30px;padding:0 10px;font-size:12px" data-act="hlAll" data-v="${y}">${on === list.length ? 'ניקוי' : 'בחירת הכול'}</button></div>
        ${list.map((x) => `<button class="clippick ${sel.has(x.id) ? 'on' : ''}" data-act="hlClip" data-id="${x.id}"><span class="ck">${sel.has(x.id) ? '✓' : ''}</span>
          <video src="${esc(x.url)}#t=0.5" preload="metadata" muted playsinline></video>
          <span style="flex:1;min-width:0;display:flex;flex-direction:column;gap:2px"><b style="font-size:13px">${clipTag(x)}</b><span class="muted ell" style="font-size:12px">${esc(x.game_description || 'בלי משחק')}</span></span></button>`).join('')}`; }).join('')}
  </div>` : '';
  return `<div class="card" style="padding:14px;display:flex;flex-direction:column;gap:8px">
    <b>🎬 סרטון היילייטס</b>${line}${pick}
    ${all.length ? `<button class="btn2" data-act="hlMake" ${busy || !n ? 'disabled' : ''}>${st === 'ready' ? '🔄 עדכון הסרטון' : '🎬 יצירת סרטון'} (פתיח + ${n} קטעים)</button>` : ''}
    ${st === 'ready' && token ? `<a class="btn2" href="${SHARE_BASE}${shareSlug(S.share.f, S.share.p, token)}" target="_blank" rel="noopener" style="display:flex;align-items:center;justify-content:center;text-decoration:none;color:inherit">▶️ צפייה בסרטון</a>` : ''}
  </div>`;
}
async function hlPoll() {
  clearTimeout(S.hlTimer);
  const pid = S.share?.p.id; if (!pid || !location.hash.startsWith('#/share/')) return;
  const { data } = await sb.from('player_profiles').select('highlights_status,highlights_error,highlights_updated_at,highlights_clips,highlights_built_ids,token').eq('player_id', pid).maybeSingle();
  if (data) { Object.assign(S.share.hl, data); S.share.token = data.token; }
  const box = document.getElementById('hlBox'); if (box) box.innerHTML = highlightsBox();
  if (data && (data.highlights_status === 'queued' || data.highlights_status === 'working')) S.hlTimer = setTimeout(hlPoll, 15000);
  else if (data?.highlights_status === 'ready') toast('🎬 הסרטון מוכן');
}
// highlights: seasons and clips chosen for the video
const hlRedraw = () => { const box = document.getElementById('hlBox'); if (box) box.innerHTML = highlightsBox(); };
const hlSeasonLabel = () => { const ys = [...S.share.hlSeasons].sort(); S.share.f.season_label = ys.map((y) => y.slice(2, 4) + '-' + y.slice(5)).join(' · ') || S.share.f.season_label;
  const i = document.querySelector('[data-sf=season_label]'); if (i) i.value = S.share.f.season_label || ''; };
actions.hlSeason = (el) => {
  const y = el.dataset.v, { hlSeasons, sel, clips } = S.share, of = clips.filter((x) => seasonOf(clipDate(x)) === y);
  if (hlSeasons.has(y)) { hlSeasons.delete(y); of.forEach((x) => sel.delete(x.id)); } else { hlSeasons.add(y); of.forEach((x) => sel.add(x.id)); }
  hlSeasonLabel(); hlRedraw();
};
actions.hlAll = (el) => { const { sel, clips } = S.share, of = clips.filter((x) => seasonOf(clipDate(x)) === el.dataset.v);
  const all = of.every((x) => sel.has(x.id)); of.forEach((x) => (all ? sel.delete(x.id) : sel.add(x.id))); hlRedraw(); };
actions.hlClip = (el) => { const id = +el.dataset.id, { sel } = S.share; sel.has(id) ? sel.delete(id) : sel.add(id); hlRedraw(); };
actions.hlMake = async () => {
  if (!(await shareSave())) return;
  const { data, error } = await sb.rpc('request_highlights', { pid: S.share.p.id });
  if (error || data !== 'queued') return toast(data === 'no clips' ? 'לא נבחרו סרטונים' : 'לא הצלחתי להתחיל ביצירה');
  S.share.hl.highlights_status = 'queued'; document.getElementById('hlBox').innerHTML = highlightsBox();
  S.hlTimer = setTimeout(hlPoll, 20000);
};
async function shareAutoFill(quiet) {
  const { p, f } = S.share;
  if (!quiet) toast('ממלא באנגלית…');
  const { data, error } = await sb.functions.invoke('bot', { body: { mode: 'profile_en', fields: { name: p.name, team: p.team_name, league: p.league_name, position: p.position } } });
  if (error || !data || data.error) return quiet ? null : toast('המילוי האוטומטי לא זמין כרגע');
  for (const k of ['name_en', 'team_en', 'league_en', 'pos_short', 'pos_long']) if (data[k] && (!quiet || !f[k])) f[k] = data[k];
  drawShare();
}
actions.shareAuto = () => shareAutoFill(false);
actions.sharePhoto = (el) => { S.share.f.photo_path = el.dataset.path || null; drawShare(); };
async function sharePhotoUpload(file) {
  if (!file) return; const { p } = S.share;
  toast('מעלה תמונה…');
  const path = `${p.id}/${Date.now()}-${file.name.replace(/[^\w.]+/g, '_')}`;
  const up = await sb.storage.from('media').upload(path, file);
  if (up.error) return toast('ההעלאה נכשלה');
  await sb.from('media').insert({ player_id: p.id, file_path: path, media_type: 'photo', action_type: 'תמונת פרופיל', taken_on: todayIso() });
  const { data } = await sb.storage.from('media').createSignedUrl(path, 3600);
  S.share.photos.unshift({ path, url: data?.signedUrl }); S.share.f.photo_path = path; drawShare();
}
async function shareSave() {
  const { p, f } = S.share;
  const row = { player_id: p.id, updated_at: new Date().toISOString() };
  for (const k of ['name_en', 'team_en', 'league_en', 'pos_short', 'pos_long', 'height_cm', 'weight_kg', 'foot_en', 'nationality_en', 'flag', 'photo_path', 'season_label']) row[k] = f[k] ?? null;
  if (S.share.clips.length) row.highlight_clip_ids = [...S.share.sel];   // the clips chosen for the video
  const { data, error } = await sb.from('player_profiles').upsert(row).select('token').single();
  if (error) { toast('השמירה נכשלה'); return null; }
  S.share.token = data.token; return data.token;
}
actions.shareSave = async () => { if (await shareSave()) { toast('נשמר ✅'); drawShare(); } };
const waNumber = (ph) => { const d = String(ph || '').replace(/\D/g, ''); return d.startsWith('0') ? '972' + d.slice(1) : d; };
// the video in the message is always ONE joined video (intro, then the goals one after another, the assists, the good actions):
// when it is missing or no longer matches the chosen clips, it is made first, and the message is sent when it is ready
const hlFresh = () => {
  const { hl, sel, clips } = S.share; if (hl.highlights_status !== 'ready') return false;
  const built = [...(hl.highlights_built_ids || [])].map(Number).sort((x, y) => x - y), want = clips.filter((c) => sel.has(c.id)).map((c) => c.id).sort((x, y) => x - y);
  if (!hl.highlights_built_ids) { const when = new Date(hl.highlights_updated_at); return !clips.some((c) => sel.has(c.id) && new Date(c.created_at) > when); }
  return built.length === want.length && built.every((x, i) => x === want[i]);
};
actions.shareSend = async () => {
  if (!S.share.f.name_en) await shareAutoFill(true);   // the opening card of the video is in English
  const token = await shareSave(); if (!token) return;
  const chosen = S.share.clips.filter((c) => S.share.sel.has(c.id)).length;
  if (chosen && !hlFresh()) {
    const md = modal(`<div class="num" style="font-size:26px">🎬 הכנת הפרופיל בעיצומה</div>
      <div style="font-size:14px;line-height:1.6">כל ${chosen} הקטעים מתחברים לסרטון אחד: פתיח, השערים ברצף, הבישולים ואז הפעולות הטובות.<br>זה לוקח בערך 2–3 דקות. כשהסרטון מוכן, ייפתח כאן מסך השליחה.</div>
      <div class="hlnote">💡 אפשר לסגור את החלון ואפילו את האפליקציה – ההכנה ממשיכה. כשהסרטון מוכן תקבל התראה "${esc(S.share.p.name)} · הפרופיל מוכן לשליחה", ולחיצה עליה פותחת את מסך השליחה.</div>
      <div class="spinner"></div><span class="muted" data-st style="font-size:12.5px;text-align:center">מתחיל…</span>
      <button class="btn2" data-close>סגירה (ההכנה ממשיכה, תקבל התראה)</button>`);
    const st = md.querySelector('[data-st]');
    if (!['queued', 'working'].includes(S.share.hl.highlights_status)) {
      const { data, error } = await sb.rpc('request_highlights', { pid: S.share.p.id });
      if (error || data !== 'queued') { md.remove(); return toast('לא הצלחתי להתחיל ביצירת הסרטון'); }
      S.share.hl.highlights_status = 'queued'; hlRedraw();
    }
    const t0 = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 8000));
      if (!document.body.contains(md)) return;   // closed: the video keeps being made; "שליחה" again when it is ready
      const { data } = await sb.from('player_profiles').select('highlights_status,highlights_error,highlights_updated_at,highlights_clips,highlights_built_ids,token').eq('player_id', S.share.p.id).maybeSingle();
      if (data) Object.assign(S.share.hl, data); hlRedraw();
      const s2 = data && data.highlights_status;
      if (s2 === 'error') { md.remove(); return toast('⚠️ יצירת הסרטון נכשלה: ' + (data.highlights_error || '')); }
      if (s2 === 'ready' && hlFresh()) { md.remove(); break; }
      st.textContent = `${s2 === 'working' ? 'מחבר את הקטעים' : 'ממתין לתור'}… ${Math.round((Date.now() - t0) / 1000)} שניות`;
      if (Date.now() - t0 > 12 * 60000) { md.remove(); return toast('זה לוקח יותר מהרגיל. נסה "שליחה" שוב בעוד כמה דקות.'); }
    }
  }
  pickRecipient(profileText(S.share.p, S.share.f, token));
};
function pickRecipient(text) {
  const t = S.ui.sendTo;
  if (t && t.phone && S.share?.p?.id === t.pid && Date.now() - t.at < 3 * 3600e3) {
    const md0 = modal(`<div class="num" style="font-size:26px">למי לשלוח?</div>
      <button class="btn" data-to>📱 שליחה ל${esc(t.name || t.phone)} בוואטסאפ</button>
      <button class="btn2" data-other>נמען אחר</button>`);
    md0.querySelector('[data-to]').onclick = async () => {
      window.open(`https://wa.me/${waNumber(t.phone)}?text=${encodeURIComponent(text)}`, '_blank'); md0.remove(); S.ui.sendTo = null;
      if (t.opening) {  /* written down on the opening: who was sent and when */
        const o = S.openings.find((x) => x.id === t.opening), pl = playerById(t.pid);
        const units0 = o ? openUnits(o) : [], has0 = posCodes(pl?.position);
        const unit = units0.length === 1 ? units0[0] : units0.find((u) => posCodes(u).some((c) => has0.includes(c))) || null;
        await sb.from('opening_sends').insert({ opening_id: t.opening, player_id: t.pid, player_name: pl?.name || null, unit });
        if (o) {  /* the positions this player fits that were still open -> "נשלח פרופיל" */
          const units = openUnits(o), has = posCodes(pl?.position), ps = Object.fromEntries(units.map((u) => [u, unitStatus(o, u)]));
          const hit = units.filter((u) => ps[u] === 'open' && (!has.length || u === 'כל התפקידים' || u === 'הדרוש' || posCodes(u).some((c) => has.includes(c))));
          (hit.length ? hit : units.filter((u) => ps[u] === 'open')).forEach((u) => { ps[u] = 'sent'; });
          await sb.from('openings').update({ pos_status: ps, status: openAggregate(ps), status_at: new Date().toISOString() }).eq('id', o.id);
        }
        loadCore().catch(() => {});
      }
    };
    md0.querySelector('[data-other]').onclick = () => { md0.remove(); S.ui.sendTo = null; pickRecipient(text); };
    return;
  }
  const list = (S.contacts || []).filter((c) => c.phone);
  const row = (c) => `<button class="row" data-wa="${esc(waNumber(c.phone))}" data-q="${esc([c.name, c.club, c.role].join(' ').toLowerCase())}" style="width:100%;text-align:right;background:none;border-left:0;border-right:0;border-top:0;gap:10px"><span style="flex:1;min-width:0"><b class="ell" style="display:block">${esc(c.name)}</b><span class="muted ell" style="font-size:12px;display:block">${esc([c.role, c.club].filter(Boolean).join(' · '))}</span></span><span style="color:var(--lime)">וואטסאפ ←</span></button>`;
  const md = modal(`<div class="num" style="font-size:28px">למי לשלוח?</div>
    <button class="btn" data-wa="">📱 בחירה בתוך וואטסאפ</button>
    ${list.length ? `<input class="field" placeholder="חיפוש איש קשר / קבוצה" data-find><div class="card" style="overflow:hidden;max-height:46vh;overflow-y:auto">${list.map(row).join('')}</div>` : '<div class="muted" style="font-size:13px">אין עדיין אנשי קשר עם טלפון בלשונית "אנשי קשר" – אפשר לבחור ישירות בוואטסאפ.</div>'}
    <button class="btn2" data-close>ביטול</button>`);
  md.querySelectorAll('[data-wa]').forEach((b) => b.onclick = () => {
    const n = b.dataset.wa; window.open(`https://wa.me/${n}?text=${encodeURIComponent(text)}`, '_blank'); md.remove();
  });
  const fi = md.querySelector('[data-find]');
  if (fi) fi.oninput = () => { const q = fi.value.trim().toLowerCase(); md.querySelectorAll('.row[data-q]').forEach((r) => { r.style.display = !q || r.dataset.q.includes(q) ? '' : 'none'; }); };
};

// "דמי השבחה" on the player's page: if he moved today – how much, for each category of the receiving club, and how it was counted
async function tabComp(p) {
  if (!(await compGate())) return '';
  if (!S.clubCats) { const { data } = await sb.from('club_categories').select('key,category'); S.clubCats = Object.fromEntries((data || []).map((x) => [x.key, x.category])); }
  await loadCatEstimates();
  const c = compFromPlayer(p);
  const catSel = `<select class="field" data-compcat="${esc(c.fromClub)}"><option value="">בחר קטגוריה…</option>${Object.entries(CAT_NAME).map(([v, l]) => `<option value="${v}" ${c.fromCat === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const head = `<div class="card" style="padding:14px;display:flex;flex-direction:column;gap:8px">
    <span class="muted" style="font-size:13px">אם ${esc(p.name)} עובר היום (${fmtDate(todayIso())})</span>
    <span style="font-size:14px">הקבוצה המעבירה: <b>${esc(c.fromClub || '—')}</b>${c.loanNote ? ' <span class="muted">(הקבוצה המשאילה)</span>' : ''}</span>
    <label class="lbl">הקטגוריה שלה${catSel}</label>${catNote(c.fromClub, c.fromSrc)}</div>`;
  if (!S.seasons.some((s) => s.player_id === p.id)) return `<div class="stack"><div class="card muted" style="padding:14px;font-size:14px">עוד אין לאפליקציה את העונות של השחקן מאתר ההתאחדות (בדרך כלל נטען תוך כמה דקות אחרי ההוספה). אפשר לחשב ידנית במחשבון.</div><button class="btn2" data-act="compFor" data-id="${p.id}">פתיחה במחשבון</button></div>`;
  if (!c.fromCat) return `<div class="stack">${head}<div class="card muted" style="padding:14px;font-size:14px">בחר את הקטגוריה של הקבוצה המעבירה (מתפרסמת באתר ההתאחדות כל שנה). היא תישמר, ומיד יופיע החישוב.</div></div>`;
  // the receiving club (optional): its category picks the line below
  const toClub = (S.ui.compToClub || {})[p.id] || '';
  const toInfo = toClub ? clubCatInfo(toClub) : null;
  const pick = (toInfo && toInfo.cat) || S.ui.compTo || '1';
  const sc = ['1', '2', '3', '4'].map((k) => ({ k, r: compCalc({ ...c, toCat: k, toClub: toInfo && toInfo.cat === k ? toClub : '', toSrc: toInfo && toInfo.cat === k ? toInfo.src : '' }) }));
  const cur = sc.find((x) => x.k === pick).r;
  const how = cur.missing.length ? `<span class="muted">חסר: ${cur.missing.join(' · ')}</span>` : `
    ${cur.exempt.length ? `<b style="color:#F5C542;font-size:14px">אין פיצוי:</b>${cur.exempt.map((x) => `<span style="font-size:13.5px">• ${x}</span>`).join('')}` : ''}
    ${cpiNote(cur.total)}
    <span style="font-size:13px;line-height:1.6">${cur.notes.join(' ')}</span>
    ${cur.rows.filter((x) => x.days).map((x) => `<div style="padding:8px 0;border-top:1px solid var(--line);font-size:13px;line-height:1.6">
      <div style="display:flex;gap:8px"><b style="flex:1">${x.y} · גיל ${x.ageY}</b><b>${shekel(cur.exempt.length ? 0 : x.amount)}</b></div>
      <span class="muted">${x.parts.map((q) => `${shekel(q.full)} (${CAT_NAME[q.lower]}, גיל ${x.ageY}${q.season ? `, סיווג ${q.season}` : ''}) × ${q.days === x.yearDays ? 'שנה מלאה' : `${q.days}/${x.yearDays} ימים`}`).join(' + ')}${x.low ? ' × 50% (פחות מחצי מהדקות)' : ''}${cur.older && cur.pct !== 1 ? ` × ${Math.round(cur.pct * 100)}%` : ''}${x.fee ? ` − דמי חבר ${shekel(x.fee)}` : ''}</span></div>`).join('')}
    ${c.l30 ? `<span style="font-size:12.5px;line-height:1.5;padding-top:6px;border-top:1px solid var(--line)">30 משחקי הליגה האחרונים של ${esc(c.fromClub)} (${fmtDateFull(c.l30.from)}–${fmtDateFull(c.l30.to)}, נמצאו ${c.l30.games}): ${c.l30.byGames ? `שיחק ב־${c.l30.took} משחקים` : `${c.l30.played} מתוך ${c.l30.possible} דקות`} = <b>${Math.round(c.l30.pct)}%</b> → ${c.l30.ex === 'yes' ? 'פחות מ־25%: פטור לפי סעיף 19(ג)' : c.l30.ex === 'no' ? '25% ומעלה: אין פטור לפי סעיף 19(ג)' : `לא ודאי – נמצאו רק ${c.l30.games} משחקים, והמשחקים החסרים עד 30 עלולים להוריד מתחת ל־25%. בדוק ידנית`}. בלי תוספת זמן; משחקים שסומנו "לא נספר" (פציעה, הרחקה) לא נכללים.</span>` : ''}
    <span class="muted" style="font-size:12px;line-height:1.5">התקופה בקבוצה: ${c.periods.map((x) => `מ־${fmtDateFull(x.from)} עד ${fmtDateFull(x.to)}${x.loan ? ' (השאלה, לא נספרת)' : ''}`).join(' · ')}${Object.keys(c.hint || {}).length ? ` · דקות לפי האפליקציה: ${Object.entries(c.hint).map(([y, v]) => `${y}: ${v.join('/')}%`).join(', ')}` : ''}</span>`;
  return `<div class="stack">${head}
    <div class="card" style="padding:14px;display:flex;flex-direction:column;gap:6px">
      <b>לאן הוא עובר?</b>
      <input class="field" data-comptoclub="${p.id}" value="${esc(toClub)}" placeholder="שם הקבוצה הקולטת (לא חובה)" list="clubList2">
      <datalist id="clubList2">${(S.clubNames || []).map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
      ${toInfo && toInfo.cat ? `<span style="font-size:13px">${esc(toClub)} → <b>${CAT_NAME[toInfo.cat]}</b></span>${catNote(toClub, toInfo.src)}` : toClub ? '<span class="muted" style="font-size:12px">לא נמצאה ברשימה הרשמית – בחר קטגוריה למטה.</span>' : ''}
      <b style="margin-top:6px">לפי הקטגוריה של הקבוצה הקולטת</b>
      ${sc.map(({ k, r }) => `<button class="clippick ${k === pick ? 'on' : ''}" data-act="compTo" data-v="${k}" data-id="${p.id}" style="justify-content:space-between">
        <span style="font-size:14px;font-weight:700">אם יעבור לקבוצה ב${CAT_NAME[k]}</span>
        <span class="num" style="font-size:24px;color:${k === pick ? 'var(--lime)' : 'inherit'}">${r.missing.length ? '—' : shekel(r.total)}</span></button>`).join('')}
    </div>
    <div class="card" style="padding:14px;display:flex;flex-direction:column;gap:6px">
      <b>איך זה חושב – מעבר לקבוצה ב${CAT_NAME[pick]}</b>${how}
    </div>
    <button class="btn2" data-act="compFor" data-id="${p.id}">פתיחה במחשבון לשינוי פרטים</button>
    <span class="muted" style="font-size:11.5px;line-height:1.5">חישוב עזר לפי תקנון מעמד והעברות שחקנים קטינים, פרק 4 והתוספת השנייה, לפני עדכון המדד השנתי. הקביעה המחייבת היא של ההתאחדות לפי הרישומים שלה.</span>
  </div>`;
}
actions.compTo = (el) => { S.ui.compTo = el.dataset.v; if (S.ui.compToClub) delete S.ui.compToClub[el.dataset.id]; render(); };
document.addEventListener('change', (e) => {   // the receiving club typed on the player's page
  const t = e.target; if (!t.matches || !t.matches('[data-comptoclub]')) return;
  (S.ui.compToClub = S.ui.compToClub || {})[t.dataset.comptoclub] = t.value.trim(); render();
});
document.addEventListener('change', (e) => {   // the transferring club's category, chosen on the player's page: saved for everyone
  const t = e.target; if (!t.matches || !t.matches('[data-compcat]') || !t.value) return;
  if (!clubBase(t.dataset.compcat)) return;
  pickCat(t.dataset.compcat, t.value); render();
});
async function tabMedia(p) {
  const { data } = await sb.from('media').select('*').eq('player_id', p.id).order('taken_on', { ascending: false }).order('created_at', { ascending: false });
  const items = data || [];
  const urls = await Promise.all(items.map((x) => sb.storage.from('media').createSignedUrl(x.file_path, 3600).then((r) => r.data?.signedUrl)));
  S.ui.mediaUrls = Object.fromEntries(items.map((x, i) => [x.id, urls[i]]));
  S.ui.mediaItems = Object.fromEntries(items.map((x) => [x.id, x]));
  const cap = (x) => x.game_id ? (x.game_description || 'משחק') : (x.game_description || '');   // nothing when no game was given
  const tile = (x) => {
    const u = esc(S.ui.mediaUrls[x.id] || '');
    return `<button data-act="openMedia" data-id="${x.id}" class="mtile">
      ${x.media_type === 'video' ? `<video src="${u}#t=0.5" preload="metadata" muted playsinline></video><span class="mplay">▶</span>${x.action_type ? `<span class="mtag">${clipTag(x)}</span>` : ''}` : `<img src="${u}" alt="" loading="lazy">`}
      ${cap(x) ? `<span class="mcap ell">${esc(cap(x))}</span>` : ''}</button>`;
  };
  // the tile with its "⋯" (move to another section / game); a tile of several clips has none – open it and move each
  const wrap = (inner, id) => `<div class="mwrap">${inner}${id ? `<button class="mmore" data-act="editMedia" data-id="${id}" aria-label="העברה או מחיקה">⋯</button><button class="mshare" data-act="shareMedia" data-id="${id}" aria-label="שיתוף">${SHARE_ICON}</button>` : ''}</div>`;
  // several clips from the same game = one tile (tap → that game's clips); side by side only different games
  const byGame = (list) => { if ((S.ui.mediaSec || 'video') === 'video' && (S.ui.mediaKind || 'שער') === 'פעולה טובה') return list.map((x) => [x]);   // good actions: every clip on its own
    const m = new Map(); for (const x of list) { const k = x.game_id ? 'g' + x.game_id : 'one' + x.id; /* grouped only when a specific game was chosen */ m.set(k, [...(m.get(k) || []), x]); } return [...m.values()]; };
  const gtile = (grp) => grp.length === 1 ? wrap(tile(grp[0]), grp[0].id) : `<div class="mwrap">${tile(grp[0]).replace('data-act="openMedia"', `data-act="openMediaGroup" data-ids="${grp.map((x) => x.id).join(',')}"`)
    .replace('<span class="mcap', `<span class="mcount">${grp.length} קטעים</span><span class="mcap`)}<button class="mmore" data-act="editMediaGroup" data-ids="${grp.map((x) => x.id).join(',')}" aria-label="העברה או מחיקה">⋯</button></div>`;
  // first videos or photos, and for videos: goals / assists / good actions
  // by season: the seasons that have clips, newest first (the current one is opened first)
  const seasons = [...new Set(items.map((x) => seasonOf(clipDate(x))).filter(Boolean))].sort().reverse();
  let season = S.ui.mediaSeason; if (season !== 'all' && !seasons.includes(season)) season = seasons.includes(curSeason()) ? curSeason() : seasons[0] || 'all';
  const inSeason = (x) => season === 'all' || seasonOf(clipDate(x)) === season;
  // a button that opens the list of seasons
  const seasonBar = seasons.length ? `<label class="ysel">📅 <select onchange="window.sfSeason(this.value)">${[...seasons, 'all'].map((y) => `<option value="${y}" ${y === season ? 'selected' : ''}>${y === 'all' ? 'כל העונות' : 'עונת ' + y}</option>`).join('')}</select><span class="ychev">▾</span></label>` : '';
  const videos = items.filter((x) => x.media_type === 'video' && inSeason(x)), photos = items.filter((x) => x.media_type !== 'video' && inSeason(x));
  const sec = S.ui.mediaSec || 'video', kind = S.ui.mediaKind || 'שער';
  const byKind = (k) => videos.filter((x) => clipKind(x.action_type) === k);
  const shown = sec === 'photo' ? photos : byKind(kind);
  const empty = sec === 'photo' ? 'אין עדיין תמונות.' : `אין עדיין סרטונים של ${kind === 'שער' ? 'שערים' : kind === 'בישול' ? 'בישולים' : 'פעולות טובות'}.`;
  return `<div class="stack">
    ${seasonBar}
    <div class="seg"><button class="${sec === 'video' ? 'on' : ''}" data-act="mediaSec" data-v="video">🎬 סרטונים (${videos.length})</button><button class="${sec === 'photo' ? 'on' : ''}" data-act="mediaSec" data-v="photo">🖼️ תמונות (${photos.length})</button></div>
    ${sec === 'video' ? `<div class="seg seg-sm" style="grid-template-columns:repeat(3,minmax(0,1fr))">${CLIP_KINDS.map(([k, l]) => `<button class="${k === kind ? 'on' : ''}" data-act="mediaKind" data-v="${k}">${l}</button>`).join('')}</div>` : ''}
    ${shown.length ? (() => {
      // videos: a row of official games (league / cup) and a row of training games, each scrolling sideways
      // official: the known games by date, then the ones he didn't remember
      const unk = (x) => !x.game_id && x.game_description === OFFICIAL_UNKNOWN;
      const official = [...shown.filter((x) => x.game_id).sort((a, b) => (b.taken_on || '').localeCompare(a.taken_on || '')), ...shown.filter(unk)];
      const tr = shown.filter(isTraining), other = shown.filter((x) => !x.game_id && !isTraining(x) && !unk(x));
      const row = (title, list) => list.length ? `<p class="sec" style="margin:6px 0 0">${title}</p><div class="hrow">${byGame(list).map(gtile).join('')}</div>` : '';
      if (sec === 'video') return row('🏆 משחקים רשמיים · ליגה וגביע', official) + row('🏋️ משחקי אימון', tr) + row('📁 בלי משחק / אחר', other);
      const rest = shown.filter((x) => !isTraining(x));
      return (rest.length ? `<div class="grid2">${byGame(rest).map(gtile).join('')}</div>` : '')
        + (tr.length ? `<p class="sec" style="margin:6px 0 0">🏋️ משחקי אימון</p><div class="grid2">${byGame(tr).map(gtile).join('')}</div>` : ''); })()
      : `<div class="card muted" style="padding:14px;font-size:14px">${empty}</div>`}
    <button class="btn" data-act="addMedia" data-id="${p.id}">${sec === 'photo' ? 'העלאת תמונות' : `העלאת סרטונים · ${kind === 'שער' ? '⚽ שערים' : kind === 'בישול' ? '🎯 בישולים' : '⭐ פעולות טובות'}`}</button></div>`;
}
window.sfSeason = (v) => { S.ui.mediaSeason = v; render(); };
actions.mediaSec = (el) => { S.ui.mediaSec = el.dataset.v; render(); };
actions.mediaKind = (el) => { S.ui.mediaKind = el.dataset.v; render(); };

// the label on a clip: for goals, how many he scored in that game by the IFA site ("⚽ 2 שערים"), not the number of clips
function clipTag(x) {
  if (x.action_type === 'שער') {
    const n = x.game_id ? S.gp.find((r) => r.game_id === x.game_id && r.player_id === x.player_id)?.goals || 0 : 0;
    return n > 1 ? `⚽ ${n} שערים` : '⚽ שער';
  }
  if (x.action_type === 'בישול') {
    const n = x.game_id ? S.gp.find((r) => r.game_id === x.game_id && r.player_id === x.player_id)?.assists || 0 : 0;
    return n > 1 ? `🎯 ${n} בישולים` : '🎯 בישול';
  }
  return '⭐ פעולה';
}
// clips are filed in three groups – goals, assists and good actions – and the highlights video keeps each group together
const CLIP_KINDS = [['שער', '⚽ שערים'], ['בישול', '🎯 בישולים'], ['פעולה טובה', '⭐ פעולות טובות']];
const clipKind = (a) => a === 'שער' || a === 'בישול' ? a : 'פעולה טובה';   // older types (דריבל, מסירה…) are good actions
const MAX_UPLOAD_MB = 50;   // the storage limit for one file
// a season runs July–June: 2026-12-07 → "2026/27"
const seasonOf = (iso) => { if (!iso) return null; const y = +iso.slice(0, 4), mo = +iso.slice(5, 7); const s = mo >= 7 ? y : y - 1; return `${s}/${String(s + 1).slice(2)}`; };
const curSeason = () => seasonOf(todayIso());
const clipDate = (x) => x.taken_on || (x.created_at || '').slice(0, 10);
const TRAINING = 'משחק אימון';
const OFFICIAL_UNKNOWN = 'משחק רשמי';   // an official game he doesn't remember   // clips from training games are filed together
const isTraining = (x) => !x.game_id && String(x.game_description || '').startsWith(TRAINING);
const isMediaFile = (f) => /^(image|video)\//.test(f.type || '') || /\.(jpe?g|png|heic|heif|webp|gif|mov|mp4|m4v|3gp|webm)$/i.test(f.name || '');
const isVideoFile = (f) => (f.type || '').startsWith('video') || /\.(mov|mp4|m4v|3gp|webm)$/i.test(f.name || '');
// the player's games up to today, newest first, as "נגד X · 28/11 · 3:1"
// the player's games this season up to today, newest first – in every team he played for this season
// (e.g. on loan: the games with the club he came from too)
const mediaGames = (p) => {
  if (!p) return [];
  const sid = p.current_season_id, upTo = todayIso();
  const mine = new Set(S.gp.filter((r) => r.player_id === p.id).map((r) => r.game_id));
  const own = new Set(teamGames(p).map((g) => g.id));
  return S.games.filter((g) => (own.has(g.id) || (mine.has(g.id) && g.season_id === sid)) && (g.status === 'final' || g.game_date <= upTo))
    .sort((a, b) => (b.game_date || '').localeCompare(a.game_date || ''));
};
// "בני סכנין נגד מכבי חיפה" seen from the team he played for in that game (not always his current team)
function mediaSide(p, g) {
  if ((g.team_ids || []).includes(p.ifa_team_id) || g.ifa_team_id === p.ifa_team_id) return perspective(p, g);
  const on = ourName({ season_id: g.season_id, ifa_team_id: g.ifa_team_id });
  const home = on ? g.home_team === on : true;
  const ours = home ? g.home_score : g.away_score, theirs = home ? g.away_score : g.home_score;
  return { home, opp: home ? g.away_team : g.home_team, ours, theirs, res: ours == null ? null : ours > theirs ? 'W' : ours < theirs ? 'L' : 'D' };
}
const mediaGameLabel = (p, g) => { const v = mediaSide(p, g); const other = !(g.team_ids || []).includes(p.ifa_team_id) && g.ifa_team_id !== p.ifa_team_id;
  return `נגד ${v.opp} · ${fmtDate(g.game_date)}${v.ours != null ? ` · ${v.ours}:${v.theirs}` : ''}${other ? ` (במדי ${(v.home ? g.home_team : g.away_team).replace(/\s*["״][^"״]*["״]\s*$/, '')})` : ''}`; };
// a game named in the assistant's message ("מהמשחק נגד סכנין", "מ־28/11", "המשחק האחרון")
function gameFromText(p, games, text) {
  const t = normHe(text || ''); if (!t || !games.length) return null;
  if (/המשחק האחרון|משחק אחרון|אתמול|היום/.test(t)) {
    if (/אתמול/.test(t)) return games.find((g) => g.game_date === isoDay(new Date(new Date(todayIso() + "T12:00:00").getTime() - 864e5))) || null;
    if (/היום/.test(t)) return games.find((g) => g.game_date === todayIso()) || null;
    return games[0];
  }
  const d = t.match(/(\d{1,2})[./](\d{1,2})/);
  if (d) { const dd = d[1].padStart(2, '0'), mm = d[2].padStart(2, '0'); const g = games.find((x) => (x.game_date || '').slice(5) === `${mm}-${dd}`); if (g) return g; }
  const words = t.split(/[\s,.?!:;()"]+/).map((w) => w.replace(/^(נגד|מול|ב|ל|מ|ה)(?=[א-ת]{3,})/, '')).filter((w) => w.length >= 3 && !/^(משחק|המשחק|נגד|מול|סרטון|סרטונים|תמונה|תמונות|שער|שערים)$/.test(w));
  const hit = games.filter((g) => { const o = normHe(mediaSide(p, g).opp || ''); return words.some((w) => o.includes(w)); });
  return hit.length ? hit[0] : null;
}
actions.addMedia = (el) => { const sec = S.ui.mediaSec || 'video';
  mediaForm(playerById(el.dataset.id), [], '', sec === 'photo' ? { only: 'photo' } : { only: 'video', kind: S.ui.mediaKind || 'שער' }); };
// one form for the player's page and for files sent to the assistant: several photos and videos at once.
// Videos: "שער / בישול" (games where, by the app, he scored / gave an assist) or "פעולה טובה" (all games);
// a game can always be written by hand too.
function mediaForm(p, preset = [], text = '', fixed = {}) {
  if (!p) return;
  const games = mediaGames(p);
  const gpOf = (g) => S.gp.find((x) => x.game_id === g.id && x.player_id === p.id);
  const scored = games.filter((g) => gpOf(g)?.goals > 0);
  const t = normHe(text || '');
  let files = preset.slice(), kind = fixed.kind || (/בישול|אסיסט/.test(t) ? 'בישול' : /שער|גול/.test(t) ? 'שער' : /פעולה|פעולות/.test(t) ? 'פעולה טובה' : null);
  let fromGame = null, full = false;   // full: the whole list instead of only the games with a goal / assist
  const guess = gameFromText(p, games, text);
  if (guess) fromGame = true;
  const m = modal(`<div class="num" style="font-size:28px">${fixed.only === 'photo' ? 'תמונות' : fixed.kind ? { 'שער': '⚽ שער', 'בישול': '🎯 בישול', 'פעולה טובה': '⭐ פעולה טובה' }[fixed.kind] : 'סרטונים ותמונות'}</div>
    <div class="muted" style="margin-top:-6px;font-size:14px">${esc(p.name)}</div>
    <label class="btn2" style="display:flex;align-items:center;justify-content:center;cursor:pointer">📷 בחירה מהגלריה (כמה שרוצים)<input type="file" name="file" accept="${fixed.only === 'photo' ? 'image/*' : fixed.only === 'video' ? 'video/*' : 'image/*,video/*'}" multiple hidden></label>
    <div data-files class="muted" style="font-size:13.5px;text-align:center"></div>
    <div class="lbl" data-catbox>מה בסרטון?
      <div class="seg" data-cat style="margin-top:6px"><button type="button" data-c="ga">⚽ שער / 🎯 בישול</button><button type="button" data-c="good">⭐ פעולה טובה</button></div>
      <div data-ga style="margin-top:10px">שער או בישול?<div class="seg seg-sm" style="margin-top:6px"><button type="button" data-k="שער">⚽ שער</button><button type="button" data-k="בישול">🎯 בישול</button></div></div></div>
    <div class="lbl" data-fgbox>האם זה ממשחק מסוים?<div class="seg" data-fg style="margin-top:6px"><button type="button" data-v="1">כן, ממשחק</button><button type="button" data-v="0">לא</button></div></div>
    <label class="lbl" data-game><span data-gtitle>איזה משחק?</span><select class="field" name="game_id"></select>
      <span data-gnote class="muted" style="font-size:12.5px;font-weight:500"></span></label>
    <label class="lbl" data-train style="display:none">משחק אימון – פרטים (לא חובה)<input class="field" name="train_write" placeholder="למשל: נגד מכבי חיפה · 05/12"></label>
    <label class="lbl" data-write style="display:none">שם המשחק<input class="field" name="game_write" placeholder="למשל: נגד הפועל עכו · אתמול"></label>
    <label class="lbl" data-other style="display:none">תיאור (לא חובה)<input class="field" name="game_description" placeholder="למשל: אימון / משחק ידידות נגד…"></label>
    <div data-prog class="muted" style="font-size:13px;text-align:center"></div>
    <button class="btn" data-save>שמירה</button><button class="btn2" data-close>ביטול</button>`);
  const $ = (s) => m.querySelector(s), sel = $('[name=game_id]');
  const opt = (g) => { const x = gpOf(g); const marks = `${x?.goals ? ` · ⚽${x.goals > 1 ? '×' + x.goals : ''}` : ''}${x?.assists ? ` · 🎯${x.assists > 1 ? '×' + x.assists : ''}` : ''}`;
    return `<option value="${g.id}">${esc(mediaGameLabel(p, g) + marks)}</option>`; };
  // before any file is picked the question is already shown (most uploads are clips); only photos → no clip type
  const vids = () => files.length || fixed.only === 'photo' ? files.filter(isVideoFile).length : 1;
  const ga = () => vids() && (kind === 'שער' || kind === 'בישול' || kind === 'ga');
  const gaKnown = () => kind === 'שער' || kind === 'בישול';
  // the games offered: with a goal / an assist for those clips, otherwise all of them
  const list = () => kind === 'שער' && vids() && !full ? scored : games;   // assists: all games (the IFA site doesn't record assists)
  const fillGames = () => {
    const keep = sel.value, l = list();
    sel.innerHTML = `<option value="">${l.length ? 'בחר משחק…' : '—'}</option>${l.map(opt).join('')}`
      + (kind === 'שער' && vids() && !full && l.length < games.length ? '<option value="__all">📋 משחק אחר מהרשימה המלאה…</option>' : '')
      + '<option value="__training">🏋️ משחק אימון</option><option value="__write">✏️ לכתוב שם משחק בעצמי</option>'
      + '<option value="__none_official">🤷 לא זוכר איזה – משחק רשמי</option><option value="__none_training">🤷 לא זוכר איזה – משחק אימון</option>';
    if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
    $('[data-gtitle]').textContent = kind === 'שער' && vids() && !full ? 'באיזה משחק? (משחקים שכבש בהם)' : 'איזה משחק?';
    $('[data-gnote]').textContent = kind === 'שער' && vids() && !full && !l.length ? 'לפי האפליקציה עוד אין משחק שבו כבש העונה – בחר "משחק אחר" או כתוב את שם המשחק.' : '';
  };
  const show = () => {
    const v = files.filter(isVideoFile).length, ph = files.length - v, big = files.filter((f) => f.size > MAX_UPLOAD_MB * 1048576);
    $('[data-files]').innerHTML = files.length ? `נבחרו: ${[v ? `${v} ${v === 1 ? 'סרטון' : 'סרטונים'}` : '', ph ? `${ph} ${ph === 1 ? 'תמונה' : 'תמונות'}` : ''].filter(Boolean).join(' ו־')}`
      + (big.length ? `<br><b style="color:#F5C542">⚠️ ${big.length === 1 ? 'קובץ אחד גדול' : `${big.length} קבצים גדולים`} מ־${MAX_UPLOAD_MB}MB ולא יעלה: ${big.map((f) => esc(f.name)).join(', ')}</b>` : '') : 'עוד לא נבחרו קבצים';
    $('[data-catbox]').style.display = vids() && !fixed.kind ? '' : 'none';   // chosen already on the player's page
    m.querySelectorAll('[data-cat] button').forEach((b) => b.classList.toggle('on', b.dataset.c === (ga() ? 'ga' : kind === 'פעולה טובה' ? 'good' : '')));
    $('[data-ga]').style.display = ga() ? '' : 'none';
    m.querySelectorAll('[data-ga] button').forEach((b) => b.classList.toggle('on', b.dataset.k === kind));
    // a goal / an assist is always from a game: no need to ask
    $('[data-fgbox]').style.display = ga() ? 'none' : '';
    m.querySelectorAll('[data-fg] button').forEach((b) => b.classList.toggle('on', fromGame != null && b.dataset.v === (fromGame ? '1' : '0')));
    const gameOn = ga() || fromGame === true;
    $('[data-game]').style.display = gameOn && (!ga() || gaKnown()) ? '' : 'none';   // the games come after "שער או בישול?"
    $('[data-write]').style.display = gameOn && sel.value === '__write' ? '' : 'none';
    $('[data-train]').style.display = gameOn && sel.value === '__training' ? '' : 'none';
    $('[data-other]').style.display = !ga() && fromGame === false ? '' : 'none';
  };
  sel.onchange = () => { if (sel.value === '__all') { full = true; fillGames(); sel.value = ''; } show(); if (sel.value === '__write') $('[name=game_write]').focus(); };
  $('[name=file]').onchange = (e) => { files = files.concat([...e.target.files].filter(isMediaFile)); e.target.value = ''; fillGames(); show(); };
  m.querySelectorAll('[data-cat] button').forEach((b) => b.onclick = () => { kind = b.dataset.c === 'ga' ? (gaKnown() ? kind : 'ga') : 'פעולה טובה'; full = false; fillGames(); show(); });
  m.querySelectorAll('[data-ga] button').forEach((b) => b.onclick = () => { kind = b.dataset.k; full = false; fillGames(); show(); });
  m.querySelectorAll('[data-fg] button').forEach((b) => b.onclick = () => { fromGame = b.dataset.v === '1'; show(); });
  fillGames();
  if (guess) { if (![...sel.options].some((o) => o.value === String(guess.id))) { full = true; fillGames(); } sel.value = String(guess.id); }
  else if (/אימון/.test(t)) { fromGame = true; sel.value = '__training'; }   // "שער במשחק אימון"
  show();
  return new Promise((done) => {
    m.addEventListener('click', (e) => { if (e.target === m || e.target.closest('[data-close]')) done(null); });
    $('[data-save]').onclick = async (ev) => {
      const ok = files.filter((f) => f.size <= MAX_UPLOAD_MB * 1048576);
      if (!files.length) return toast('בחר תמונות או סרטונים מהגלריה');
      if (!ok.length) return toast(`כל הקבצים גדולים מ־${MAX_UPLOAD_MB}MB`);
      if (vids() && !kind) return toast('בחר מה בסרטונים: שער / בישול או פעולה טובה');
      if (kind === 'ga' && vids()) return toast('ענה: שער או בישול?');
      const gameOn = ga() || fromGame === true;
      if (!gameOn && fromGame == null) return toast('ענה: האם זה ממשחק מסוים?');
      const train = sel.value === '__training' ? $('[name=train_write]').value.trim() : null;
      const written = sel.value === '__write' ? $('[name=game_write]').value.trim() : train != null ? TRAINING + (train ? ' · ' + train : '')
        : sel.value === '__none_official' ? OFFICIAL_UNKNOWN : sel.value === '__none_training' ? TRAINING : '';
      const g = gameOn && !sel.value.startsWith('__') ? games.find((x) => String(x.id) === sel.value) : null;
      if (gameOn && !g && !written) return toast(sel.value === '__write' ? 'כתוב את שם המשחק' : 'בחר את המשחק');
      if (!navigator.onLine) return toast('אין חיבור לאינטרנט – אי אפשר להעלות קבצים כרגע');
      ev.target.disabled = true;
      const desc = g ? mediaGameLabel(p, g) : written || $('[name=game_description]').value.trim() || null;
      let saved = 0; const failed = [];
      for (const [i, f] of ok.entries()) {
        $('[data-prog]').textContent = `מעלה ${i + 1} מתוך ${ok.length}…`;
        const path = `${p.id}/${Date.now()}-${i}-${(f.name || 'file').replace(/[^\w.]+/g, '_')}`;
        const up = await sb.storage.from('media').upload(path, f, { contentType: f.type || undefined });
        if (up.error) { failed.push(f.name); continue; }
        const video = isVideoFile(f);
        const { error } = await sb.from('media').insert({ player_id: p.id, file_path: path, media_type: video ? 'video' : 'photo',
          action_type: video ? kind : null, game_id: g ? g.id : null, game_description: desc, taken_on: g ? g.game_date : todayIso() });
        if (error) { failed.push(f.name); await sb.storage.from('media').remove([path]); } else saved++;
      }
      m.remove();
      if (saved) { const v = ok.some(isVideoFile); S.ui.mediaSec = v ? 'video' : 'photo'; if (v) S.ui.mediaKind = clipKind(kind); }   // show what was just added
      const skipped = files.length - ok.length;
      toast(saved ? `נשמרו ${saved} קבצים${desc && gameOn ? ' · ' + desc : ''}${failed.length + skipped ? ` (${failed.length + skipped} לא עלו)` : ''}` : 'ההעלאה לא הצליחה. נסה שוב.');
      if ((location.hash || '').includes(`/player/${p.id}`)) render();
      done({ saved, failed: failed.length + skipped, game: gameOn ? desc : null });
    };
  });
}
// the clips of one game together: a small window with all of them, tap one to open it
actions.openMediaGroup = (el) => {
  const list = el.dataset.ids.split(',').map((id) => S.ui.mediaItems?.[id]).filter(Boolean); if (!list.length) return;
  const x0 = list[0], vid = list.filter((x) => x.media_type === 'video').length;
  const m = modal(`<div class="num" style="font-size:24px;line-height:1.2">${esc(x0.game_description || 'לא ממשחק מסוים')}</div>
    <div class="muted" style="margin-top:-6px;font-size:13px">${vid ? `${vid} ${vid === 1 ? 'סרטון' : 'סרטונים'}` : ''}${vid && list.length - vid ? ' · ' : ''}${list.length - vid ? `${list.length - vid} תמונות` : ''}</div>
    <div class="grid2">${list.map((x) => { const u = esc(S.ui.mediaUrls[x.id] || ''); return `<div class="mwrap"><button data-act="openMedia" data-id="${x.id}" class="mtile">${x.media_type === 'video' ? `<video src="${u}#t=0.5" preload="metadata" muted playsinline></video><span class="mplay">▶</span>` : `<img src="${u}" alt="">`}</button><button class="mmore" data-act="editMedia" data-id="${x.id}" aria-label="העברה או מחיקה">⋯</button><button class="mshare" data-act="shareMedia" data-id="${x.id}" aria-label="שיתוף">${SHARE_ICON}</button></div>`; }).join('')}</div>
    <button class="btn" data-close>סגירה</button>`);
  m.querySelectorAll('[data-act=openMedia],[data-act=editMedia]').forEach((b) => b.addEventListener('click', () => m.remove()));
};
/* "⋯" on a tile of several clips: pick the clip, then move or delete it */
actions.editMediaGroup = (el) => {
  const xs = String(el.dataset.ids).split(',').map((id) => S.ui.mediaItems?.[id]).filter(Boolean); if (!xs.length) return;
  const m = modal(`<div class="num" style="font-size:26px">${xs.length} קטעים: העברה או מחיקה</div>
    <div class="card" style="overflow:hidden">${xs.map((x, i) => `<div class="row" style="gap:8px"><b style="flex:1">קטע ${i + 1}${x.action_type ? ' · ' + esc(clipTag(x)) : ''}</b>
      <button class="btn2" data-one="${x.id}" style="width:auto;height:34px;padding:0 10px;font-size:13px">⋯ העברה</button>
      <button data-onedel="${x.id}" title="מחיקה" aria-label="מחיקה" style="border:0;background:none;font-size:17px;padding:2px;cursor:pointer">🗑️</button></div>`).join('')}</div>
    <button class="btn2" data-close>סגירה</button>`);
  m.querySelectorAll('[data-one]').forEach((b) => b.onclick = () => { m.remove(); actions.editMedia({ dataset: { id: b.dataset.one } }); });
  m.querySelectorAll('[data-onedel]').forEach((b) => b.onclick = () => mediaDelete(S.ui.mediaItems[b.dataset.onedel], m));
};
// "⋯" on a clip: move it to another section (goal / assist / good action) or another game – also "don't remember which"
actions.editMedia = (el) => {
  const x = S.ui.mediaItems?.[el.dataset.id]; const p = x && playerById(x.player_id); if (!x || !p) return;
  const games = mediaGames(p), video = x.media_type === 'video';
  const gpOf = (g) => S.gp.find((r) => r.game_id === g.id && r.player_id === p.id);
  let kind = video ? clipKind(x.action_type) : null;
  const cur = x.game_id ? String(x.game_id) : x.game_description === OFFICIAL_UNKNOWN ? '__none_official' : x.game_description === TRAINING ? '__none_training'
    : isTraining(x) ? '__training' : x.game_description ? '__write' : '__nogame';
  const QUICK = { 'שער': '⚽ לשערים', 'בישול': '🎯 לבישולים', 'פעולה טובה': '⭐ לפעולות טובות' };
  const KNAME = { 'שער': 'שערים', 'בישול': 'בישולים', 'פעולה טובה': 'פעולות טובות' };
  const m = modal(`<div class="num" style="font-size:26px">${video ? 'הסרטון' : 'התמונה'}</div>
    ${video ? `<button type="button" class="btn2" data-open="move" style="display:flex;justify-content:space-between;align-items:center"><span>↔️ העברה</span><span class="muted" style="font-size:13px">עכשיו ב${KNAME[kind]} ▾</span></button>
    <div data-sec="move" style="display:none;gap:8px">${Object.entries(QUICK).filter(([k]) => k !== kind).map(([k, l]) => `<button type="button" class="btn2" data-quick="${k}" style="flex:1;height:46px;font-size:14px;border-color:var(--lime);color:var(--lime)">${l}</button>`).join('')}</div>` : ''}
    <button type="button" class="btn2" data-open="game" style="display:flex;justify-content:space-between;align-items:center"><span>🏟️ שינוי המשחק</span><span class="muted" style="font-size:13px">▾</span></button>
    <div data-sec="game" style="display:none;flex-direction:column;gap:10px">
    <label class="lbl">מאיזה משחק?<select class="field" name="game">
      <option value="__nogame">בלי משחק</option>
      ${games.map((g) => { const r = gpOf(g); return `<option value="${g.id}">${esc(mediaGameLabel(p, g) + (r?.goals ? ` · ⚽${r.goals > 1 ? '×' + r.goals : ''}` : ''))}</option>`; }).join('')}
      <option value="__none_official">🤷 לא זוכר איזה – משחק רשמי</option><option value="__none_training">🤷 לא זוכר איזה – משחק אימון</option>
      <option value="__training">🏋️ משחק אימון – עם פרטים</option><option value="__write">✏️ לכתוב שם משחק בעצמי</option></select></label>
    <label class="lbl" data-txt style="display:none"><span data-txtl>פרטים</span><input class="field" name="txt"></label>
    <button class="btn" data-save>שמירת המשחק</button></div>
    <button class="btn2" data-mdel style="border-color:rgba(255,90,90,.55);color:#FF7A7A">🗑️ מחיקת ${video ? 'הסרטון' : 'התמונה'}</button>
    <button class="btn2" data-close>ביטול</button>`);
  const $ = (q) => m.querySelector(q), sel = $('[name=game]'), txt = $('[name=txt]');
  $('[data-mdel]').onclick = () => mediaDelete(x, m);
  m.querySelectorAll('[data-open]').forEach((b) => b.onclick = () => {
    const sec = m.querySelector(`[data-sec="${b.dataset.open}"]`), open = sec.style.display === 'none';
    sec.style.display = open ? 'flex' : 'none'; b.querySelector('.muted:last-child').textContent = b.querySelector('.muted:last-child').textContent.replace(/[▾▴]$/, open ? '▴' : '▾');
  });
  m.querySelectorAll('[data-quick]').forEach((b) => b.onclick = async () => {
    b.disabled = true;
    const { error } = await sb.from('media').update({ action_type: b.dataset.quick }).eq('id', x.id);
    if (error) { b.disabled = false; return toast('לא הצלחתי להעביר'); }
    x.action_type = b.dataset.quick; m.remove(); toast(`הועבר ${QUICK[b.dataset.quick].replace(/^\S+\s/, '')}`); render();
  });
  sel.value = cur;
  if (cur === '__training') txt.value = String(x.game_description).replace(TRAINING, '').replace(/^\s*·\s*/, '');
  if (cur === '__write') txt.value = x.game_description || '';
  const show = () => { const t = sel.value === '__training' || sel.value === '__write'; $('[data-txt]').style.display = t ? '' : 'none';
    $('[data-txtl]').textContent = sel.value === '__write' ? 'שם המשחק' : 'פרטי משחק האימון (לא חובה)'; };
  sel.onchange = show; show();
  m.querySelectorAll('[data-kind] button').forEach((b) => b.onclick = () => { kind = b.dataset.k; m.querySelectorAll('[data-kind] button').forEach((y) => y.classList.toggle('on', y === b)); });
  $('[data-save]').onclick = async (ev) => {
    const v = sel.value, g = games.find((y) => String(y.id) === v), t = txt.value.trim();
    if (v === '__write' && !t) return toast('כתוב את שם המשחק');
    const desc = g ? mediaGameLabel(p, g) : v === '__none_official' ? OFFICIAL_UNKNOWN : v === '__none_training' ? TRAINING : v === '__training' ? TRAINING + (t ? ' · ' + t : '') : v === '__write' ? t : null;
    ev.target.disabled = true;
    const { error } = await sb.from('media').update({ action_type: video ? kind : null, game_id: g ? g.id : null, game_description: desc, taken_on: g ? g.game_date : x.taken_on }).eq('id', x.id);
    if (error) { ev.target.disabled = false; return toast('לא הצלחתי לשמור. נסה שוב.'); }
    m.remove(); toast('✅ הועבר');
    if (video) S.ui.mediaKind = kind;   // show where it went
    render();
  };
};
// ---- sharing one photo / clip: the phone's share sheet (WhatsApp, mail, messages, AirDrop…) with the file itself
const SHARE_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3M7 8l5-5 5 5"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>';
async function mediaFile(x) {
  const c = (S.ui.mediaFiles = S.ui.mediaFiles || {});
  if (c[x.id]) return c[x.id];
  return (c[x.id] = (async () => {
    let url = S.ui.mediaUrls?.[x.id];
    if (!url) { const { data } = await sb.storage.from('media').createSignedUrl(x.file_path, 3600); url = data?.signedUrl; }
    const r = await fetch(url); if (!r.ok) throw new Error('download');
    const blob = await r.blob(), p = playerById(x.player_id);
    const ext = (x.file_path.split('.').pop() || (x.media_type === 'video' ? 'mp4' : 'jpg')).toLowerCase();
    const name = `${(p ? p.name : 'player').replace(/[\\/:*?"<>|]/g, '')}${x.action_type ? ' - ' + x.action_type : ''}.${ext}`;
    return new File([blob], name, { type: blob.type || (x.media_type === 'video' ? 'video/mp4' : 'image/jpeg') });
  })().catch((e) => { delete c[x.id]; throw e; }));
}
actions.shareMedia = async (el) => {
  const x = S.ui.mediaItems?.[el.dataset.id]; if (!x) return;
  const p = playerById(x.player_id), title = `${p ? p.name : ''}${x.action_type ? ' · ' + x.action_type : ''}`;
  const ready = S.ui.mediaFiles && S.ui.mediaFiles[x.id];
  const label = el.innerHTML; el.disabled = true;
  if (!ready || !el.dataset.ok) el.innerHTML = '⏳';
  let file;
  try { file = await mediaFile(x); } catch { el.disabled = false; el.innerHTML = label; return toast('לא הצלחתי להוריד את הקובץ. נסה שוב.'); }
  el.disabled = false; el.innerHTML = label;
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title }); return; }
    catch (e) {
      if (e && e.name === 'AbortError') return;   // closed the share sheet
      // the download took a moment and the phone no longer counts it as a tap: one more tap opens the sheet
      el.dataset.ok = '1'; return toast('הקובץ מוכן – לחץ שוב על השיתוף');
    }
  }
  // no share sheet (a computer): save the file instead
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  toast('הקובץ נשמר – אפשר לצרף אותו לוואטסאפ או למייל');
};
// a photo or video opened in a window, with the game it is from underneath
actions.openMedia = (el) => {
  const x = S.ui.mediaItems?.[el.dataset.id]; if (!x) return;
  const u = esc(S.ui.mediaUrls?.[x.id] || ''), p = playerById(x.player_id);
  const g = x.game_id ? S.games.find((y) => y.id === x.game_id) : null;
  let info;
  if (g) {
    const v = p ? mediaSide(p, g) : null;
    info = `<div class="card" style="padding:12px 14px;display:flex;flex-direction:column;gap:4px">
      <div style="font-size:12px" class="muted">${x.media_type === 'video' ? `${x.action_type ? clipTag(x) : '🎬 סרטון'} · ` : '🖼️ '}מהמשחק</div>
      <div style="font-size:15.5px;font-weight:800">${esc(g.home_team)} – ${esc(g.away_team)}${g.home_score != null ? ` <span class="pill ${v?.res || ''}">${esc(g.home_score)}:${esc(g.away_score)}</span>` : ''}</div>
      <div class="muted" style="font-size:13px">יום ${dayName(g.game_date)} · ${fmtDate(g.game_date)}${g.kickoff_time && g.kickoff_time.slice(0, 5) !== '00:00' ? ' · ' + g.kickoff_time.slice(0, 5) : ''} · ${g.competition === 'cup' ? 'גביע' : 'ליגה'}${g.venue ? ' · ' + esc(g.venue) : ''}</div>
      <button class="btn2" data-go="#/game/${g.id}" style="margin-top:6px">לדף המשחק ←</button></div>`;
  } else {
    // no game given: no game line at all, only a description he wrote (e.g. "אימון")
    info = x.game_description ? `<div class="card" style="padding:12px 14px;font-size:14px">${x.media_type === 'video' ? `🎬 ${esc(x.action_type || 'סרטון')} · ` : '🖼️ '}${esc(x.game_description)}</div>` : '';
  }
  const m = modal(`${x.media_type === 'video'
      ? `<video src="${u}" controls playsinline autoplay style="width:100%;max-height:60vh;border-radius:14px;background:#000"></video>`
      : `<img src="${u}" alt="" style="width:100%;max-height:60vh;object-fit:contain;border-radius:14px;background:#000">`}
    ${info}
    <button class="btn" data-act="shareMedia" data-id="${x.id}" style="display:flex;gap:8px;align-items:center;justify-content:center">${SHARE_ICON} שיתוף – וואטסאפ, מייל ועוד</button>
    <button class="btn2" data-del style="color:#FF8A80">מחיקה</button>
    <button class="btn" data-close>סגירה</button>`);
  m.querySelector('[data-go]')?.addEventListener('click', () => m.remove());
  mediaFile(x).catch(() => {});   // ready in advance: the share sheet then opens at once
  m.querySelector('[data-del]').onclick = () => mediaDelete(x, m);
};
async function mediaDelete(x, m) {
  if (!confirm(`למחוק ${x.media_type === 'video' ? 'את הסרטון' : 'את התמונה'}? אי אפשר לשחזר.`)) return;
  const { error } = await sb.from('media').delete().eq('id', x.id);
  if (error) return toast('לא הצלחתי למחוק');
  await sb.storage.from('media').remove([x.file_path]);
  m?.remove(); toast('נמחק'); render();
}

async function tabNotes(p) {
  const { data } = await sb.from('notes').select('*').eq('player_id', p.id).order('note_date', { ascending: false });
  return `<div class="stack">${(data || []).map((n) => `<div class="card" style="padding:14px;display:flex;flex-direction:column;gap:6px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px" class="muted"><b style="color:var(--lime)">${esc(n.from_who)} ← ${esc(n.to_who)}</b><span style="margin-inline-start:auto">${n.note_date.split('-').reverse().join('/')}</span><button data-act="delNote" data-id="${n.id}" title="מחיקה" aria-label="מחיקה" style="border:0;background:none;font-size:15px;padding:0 2px;cursor:pointer">🗑️</button></div>
      <div style="font-size:14px;line-height:1.5;white-space:pre-line">${esc(n.body)}</div></div>`).join('') || '<div class="card muted" style="padding:14px;font-size:14px">אין עדיין הערות.</div>'}
    <button class="btn" data-act="addNote" data-id="${p.id}">הוספת הערה</button></div>`;
}
actions.delNote = async (el) => {
  if (!confirm('למחוק את ההערה?')) return;
  const { error } = await sb.from('notes').delete().eq('id', el.dataset.id);
  if (error) return toast('המחיקה נכשלה'); toast('ההערה נמחקה'); render();
};
actions.addNote = (el) => {
  const opts = ['השחקן', 'המאמן', 'הסוכן', 'ההורים'].map((o) => `<option>${o}</option>`).join('');
  const m = modal(`<div class="num" style="font-size:30px">הערה חדשה</div>
    <div class="grid2"><label class="lbl">מי נתן<select class="field" name="from_who">${opts}</select></label><label class="lbl">למי<select class="field" name="to_who"><option>הסוכן</option><option>השחקן</option><option>המאמן</option><option>ההורים</option></select></label></div>
    <label class="lbl">תאריך<input class="field" type="date" name="note_date" value="${todayIso()}"></label>
    <label class="lbl">ההערה<textarea class="field" name="body"></textarea></label>
    <button class="btn" data-save>שמירה</button><button class="btn2" data-close>ביטול</button>`);
  m.querySelector('[data-save]').onclick = async () => {
    const v = Object.fromEntries([...m.querySelectorAll('[name]')].map((i) => [i.name, i.value]));
    if (!v.body.trim()) return toast('ההערה ריקה');
    const { error } = await sb.from('notes').insert({ ...v, player_id: +el.dataset.id });
    if (error) return toast('שגיאה בשמירה'); m.remove(); render();
  };
};

// ---------------------------------------------------------------- schedule
const todayCount = () => { const t = todayIso(); const seen = []; for (const p of S.players) for (const g of teamGames(p)) if (g.game_date === t && !seen.some((x) => x.id === g.id || sameGame(x, g))) seen.push(g); return seen.length; };
const SV = (d) => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const STAB_IC = {
  mine: SV('<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>'),
  tracked: SV('<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  today: SV('<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4"/><circle cx="12" cy="15" r="2" fill="currentColor"/>'),
  my: SV('<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>')
};
const scheduleSeg = (aud) => {
  const myN = [...S.myGames].filter((id) => { const g = S.games.find((x) => x.id === id); return g && g.game_date >= todayIso(); }).length;
  const tab = (k, label, n) => `<button class="stab ${aud === k ? 'on' : ''}" data-go="#/schedule?aud=${k}">${STAB_IC[k]}<span>${label}</span>${n ? `<i>${n}</i>` : ''}</button>`;
  return `<nav class="stabs">${tab('mine', 'שחקנים שלי')}${tab('tracked', 'במעקב')}${tab('today', 'היום', todayCount())}${tab('my', 'הלוח שלי', myN)}</nav>`;
};
// section title of the schedule: icon, title, date line, count
const schedHead = (ic, title, sub, n) => `<div class="shead"><span class="shead-ic">${ic}</span><div class="shead-tx"><b>${title}</b>${sub ? `<span>${sub}</span>` : ''}</div><span class="shead-n">${n ? (n === 1 ? 'משחק אחד' : n + ' משחקים') : 'אין משחקים'}</span></div>`;
// every game of the day for my players / tracked players, whether picked for "הלוח שלי" or not
function todayScheduleView() {
  const t = todayIso();
  const who = S.ui.todayWho || 'mine';
  const ps = S.players.filter((p) => (who === 'all' ? p.kind === 'mine' || p.kind === 'tracked' : p.kind === who));
  const list = [];
  for (const p of ps) for (const g of teamGames(p)) if (g.game_date === t) { const e = list.find((y) => y.g.id === g.id || sameGame(y.g, g)); if (e) e.ps.push(p); else list.push({ g, ps: [p] }); }
  list.sort((a, b) => (a.g.kickoff_time || '99').localeCompare(b.g.kickoff_time || '99'));
  const now = new Date();
  const state = (g) => {
    if (g.status === 'final') return g.home_score != null ? 'final' : 'done';
    if (g.site_note && /נדח|בוטל|מבוטל|לא התקיים|הופסק/.test(g.site_note)) return 'off';
    if (!g.kickoff_time || g.kickoff_time.slice(0, 5) === '00:00') return 'later';
    const ko = new Date(`${t}T${g.kickoff_time}`); const min = (now - ko) / 60000;
    return min < 0 ? 'later' : min < 110 ? 'live' : 'done';
  };
  const badge = { live: '<span class="tstate live">● משוחק עכשיו</span>', done: '<span class="tstate">הסתיים · ממתין לתוצאה</span>', off: '<span class="tstate off">בוטל / נדחה</span>', later: '' };
  const row = ({ g, ps: gps }) => {
    const p = gps[0]; const v = perspective(p, g); const st = state(g);
    return `<div class="row" style="align-items:center">
      ${dateCol(g)}
      <button style="flex:1;min-width:0;background:none;border:0;text-align:right;padding:0;color:inherit" data-go="#/game/${g.id}">
        <div style="font-size:14px;font-weight:800;line-height:1.35;overflow-wrap:anywhere">${esc(g.home_team)} – ${esc(g.away_team)}</div>
        <div class="schpl">${namesAge(gps, g, who === 'all')}</div>
        <div class="muted ell" style="font-size:11px">${esc(g.competition_name || (g.competition === 'cup' ? 'גביע' : 'ליגה'))}</div>
        <div class="vrow">${venueLine(g.venue)}</div>
        ${badge[st] || ''}${g.site_note && st !== 'off' ? `<div style="font-size:11px;color:#F5C542">${esc(g.site_note)}</div>` : ''}
      </button>
      ${st === 'final' ? `<span class="pill ${v.res}" style="flex-shrink:0">${v.ours}:${v.theirs}</span>` : `<span class="addbtn ${S.myGames.has(g.id) ? 'on' : ''}" data-act="myToggle" data-g="${g.id}" role="button" aria-label="הוספה ללוח המשחקים שלי">${S.myGames.has(g.id) ? '✓' : '+'}</span>`}
    </div>`;
  };
  // games of the day per audience (one game stored under both teams counts once)
  const dayN = (k) => { const seen = []; for (const p of S.players.filter((x) => (k === 'all' ? x.kind === 'mine' || x.kind === 'tracked' : x.kind === k))) for (const g of teamGames(p)) if (g.game_date === t && !seen.some((x) => x.id === g.id || sameGame(x, g))) seen.push(g); return seen.length; };
  const wb = (k, label) => { const n = k === who ? list.length : dayN(k); return `<button class="${who === k ? 'on' : ''}" data-act="todayWho" data-w="${k}">${label}${n ? ` · ${n}` : ''}</button>`; };
  shell('לוח משחקים', `<div class="stack">
    ${scheduleSeg('today')}
    <div class="seg seg-sm seg-3">${wb('mine', 'שחקנים שלי')}${wb('tracked', 'במעקב')}${wb('all', 'מאוחד')}</div>
    ${schedHead('📅', 'המשחקים של היום', `יום ${dayName(t)} · ${fmtDate(t)}`, list.length)}
    ${list.length ? `<div class="card" style="overflow:hidden">${list.map(row).join('')}</div>` : `<div class="card muted" style="padding:14px;font-size:14px">אין היום משחקים ל${who === 'mine' ? 'שחקנים שלך' : who === 'tracked' ? 'שחקנים במעקב' : 'שחקנים שלך ולשחקנים במעקב'}.</div>`}
    ${who === 'all' && list.length ? '<div style="font-size:13px;font-weight:700;color:#FFD400">ש = שחקן שלי · מ = שחקן במעקב</div>' : ''}
    <div class="muted" style="font-size:12px">לחיצה על משחק: כל פרטי המשחק וקישור לאתר ההתאחדות · + מוסיף ל"הלוח שלי"</div>
  </div>`, { tab: 'schedule', src: true });
}
actions.todayWho = (el) => { S.ui.todayWho = el.dataset.w; render(); };
const dateCol = (g) => `<div style="width:52px;text-align:center;flex-shrink:0"><div class="num" style="font-size:22px;color:var(--lime);line-height:1">${fmtDate(g.game_date)}</div><div class="muted" style="font-size:10px">יום ${dayName(g.game_date)}</div><div style="font-size:13px;font-weight:800;margin-top:2px">${g.kickoff_time && g.kickoff_time.slice(0, 5) !== '00:00' ? g.kickoff_time.slice(0, 5) : '<span class="muted" style="font-size:10px;font-weight:600">שעה טרם נקבעה</span>'}</div></div>`;
function myScheduleView() {
  const today = todayIso();
  const picked = S.games.filter((g) => S.myGames.has(g.id) && g.game_date >= today)
    .sort((a, b) => (a.game_date + (a.kickoff_time || '')).localeCompare(b.game_date + (b.kickoff_time || '')));
  // one row per game, even when it is stored once under each team
  const groups = [];
  for (const g of picked) if (!groups.some((x) => x.g.id === g.id || sameGame(x.g, g))) groups.push({ g, ids: S.games.filter((x) => x.id === g.id || sameGame(x, g)).map((x) => x.id) });
  const clashes = myClashes(groups.map((x) => x.g));
  const rows = groups.map(({ g, ids }) => {
    const cl = clashes.get(g.id) || [];
    const ps = S.players.filter((p) => teamGames(p).some((x) => ids.includes(x.id)));
    const p0 = ps[0];
    // players of the same team, list and age group on one line: names, then (team, age group, ש/מ) once
    const lines = [];
    for (const p of ps) { const v = perspective(p, g), team = v.home ? g.home_team : g.away_team, key = [team, p.kind, p.age_group || ''].join('|');
      const e = lines.find((x) => x.key === key); if (e) e.ps.push(p); else lines.push({ key, team, kind: p.kind, age: p.age_group || '', ps: [p] }); }
    lines.sort((a, b) => (a.team + a.age).localeCompare(b.team + b.age, 'he') || (a.kind === 'mine' ? -1 : 1));
    const label = (l) => { const up = upGame(l.ps[0], g);
      return `<b>${l.ps.map((p) => esc(p.name) + (up ? '' : alsoUpTag(p))).join(', ')}</b> <span style="font-weight:500">(${esc(l.team)}${l.age ? `, ${esc(l.age)}` : ''}, ${l.kind === 'tracked' ? 'מ' : 'ש'})</span>${up ? ` <span class="uptag">⬆️ משחק עם שנתון מעל (${esc(up)})</span>` : ''}`; };
    return `<div class="row" style="align-items:center;flex-wrap:wrap${cl.length ? ';background:rgba(255,204,0,.09);box-shadow:inset -4px 0 0 #FFCC00' : ''}">
      ${dateCol(g)}
      <button style="flex:1;min-width:0;background:none;border:0;text-align:right;padding:0;color:inherit" data-act="game" data-p="${p0 ? p0.id : ''}" data-g="${g.id}">
        <div style="font-size:14px;font-weight:800;line-height:1.35;overflow-wrap:anywhere">${esc(g.home_team)} – ${esc(g.away_team)}</div>
        <div class="schpl">${lines.map(label).join('<br>')}</div>
        <div class="muted ell" style="font-size:11px">${g.competition === 'cup' ? 'גביע' : 'ליגה'}</div>
        <div class="vrow">${venueLine(g.venue)}</div>
      </button>
      <span class="addbtn on" data-act="myToggle" data-g="${ids.filter((i) => S.myGames.has(i)).join(',')}" role="button" aria-label="הסרה מהלוח שלי">✕</span>
      ${cl.length ? `<div style="flex-basis:100%;font-size:12.5px;color:#FFD84D;font-weight:700;padding-inline-start:62px">⚠️ חופף ל: ${cl.map((c) => `${esc(c.g.home_team)} – ${esc(c.g.away_team)} ב־${c.g.kickoff_time.slice(0, 5)} (${gapText(c.d)})`).join(' · ')}</div>` : ''}
    </div>`;
  }).join('');
  const nClash = clashes.size;
  shell('לוח משחקים', `<div class="stack">
    ${scheduleSeg('my')}
    ${nClash ? `<button class="clashline" data-act="clashInfo">⚠️ ${nClash} משחקים חופפים בלוח שלך (בפס צהוב) · <u>מה זה?</u></button>` : ''}
    ${rows ? `<div class="card" style="overflow:hidden">${rows}</div>` : '<div class="card muted" style="padding:14px;font-size:14px;line-height:1.6">עדיין לא בחרת משחקים. בלשוניות "שחקנים שלי" ו"שחקנים במעקב" לוחצים על + ליד משחק כדי להוסיף אותו לכאן.</div>'}
    <div class="muted" style="font-size:12px">משחקים שעברו יורדים מהרשימה אוטומטית</div>
    <div style="font-size:13px;font-weight:700;color:#FFD400">ש = שחקן שלי · מ = שחקן במעקב</div>
  </div>`, { tab: 'schedule', src: true });
}
/* "לתשומת ליבך": the games of "הלוח שלי" that clash, in a window – on entering לוח משחקים, and from the line above the board */
function myClashPairs() {
  const today = new Date().toISOString().slice(0, 10);
  const mine = (S.games || []).filter((g) => S.myGames?.has(g.id) && g.game_date >= today && g.status !== 'final');
  const cl = myClashes(mine), pairs = [];
  for (const [id, list] of cl) for (const c of list) if (id < c.g.id) pairs.push({ a: mine.find((g) => g.id === id), b: c.g, d: c.d });
  return pairs.sort((x, y) => (x.a.game_date + kickMin(x.a)).localeCompare(y.a.game_date + kickMin(y.a)));
}
function clashNotice(force, newId) {
  /* newId: a game just added that clashes – only its pairs, once, right then */
  const pairs = myClashPairs().filter((p) => !newId || p.a.id === newId || p.b.id === newId); if (!pairs.length) return;
  const onBoard = /aud=my/.test(location.hash);
  const key = pairs.map((p) => p.a.id + '-' + p.b.id).join(','); let seen = '';
  try { seen = localStorage.getItem('sf-clash-ok') || ''; } catch { /* private mode */ }
  if (!force && !newId && seen === key) return;
  const dl = (g) => `${new Date(g.game_date + 'T12:00').toLocaleDateString('he-IL', { weekday: 'short', day: 'numeric', month: 'numeric' })}`;
  const gl = (g) => `<div class="cpair-g"><b dir="ltr">${(g.kickoff_time || '').slice(0, 5)}</b> ${esc(g.home_team)} – ${esc(g.away_team)}</div>`;
  const md = modal(`<div class="cbox-t">⚠️ לתשומת ליבך</div>
    <div class="cbox-p">${newId ? 'המשחק שבחרת חופף למשחק שכבר שריינת בלוח שלך (עד שעה ורבע הפרש), קשה להגיע לשניהם:' : 'יש בלוח שלך משחקים חופפים (עד שעה ורבע הפרש), קשה להגיע לשניהם:'}</div>
    <div class="cbox-list">${pairs.map((p) => `<div class="cpair"><div class="cpair-h">${dl(p.a)} · ${gapText(p.d)}</div>${gl(p.a)}${gl(p.b)}</div>`).join('')}</div>
    <div class="cbox-p muted">בלוח הם מסומנים בפס צהוב. כדאי להשאיר אחד ולהסיר את השני ב־✕.</div>
    ${force || newId ? '' : '<label class="cbox-mute"><input type="checkbox" data-mute> לא להציג שוב על המשחקים האלה</label>'}
    ${newId ? '<div class="cbox-btns"><button class="btn" data-goboard>ללוח שלי</button><button class="btn2" data-undo>בטל בחירה</button></div>'
      : onBoard ? '<button class="btn" data-close>הבנתי</button>' : '<div class="cbox-btns"><button class="btn" data-goboard>ללוח שלי</button><button class="btn2" data-close>הבנתי</button></div>'}`);
  /* "בטל בחירה": the game just picked comes off the board again */
  const un = md.querySelector('[data-undo]');
  if (un) un.onclick = async () => { md.remove(); S.myGames.delete(newId); render(); await sb.from('my_games').delete().eq('game_id', newId); toast('הבחירה בוטלה – המשחק הוסר מהלוח שלך'); };
  md.classList.add('mcenter');
  const mute = () => { if (md.querySelector('[data-mute]')?.checked) { try { localStorage.setItem('sf-clash-ok', key); } catch { /* private mode */ } } };
  md.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', mute));
  const gb = md.querySelector('[data-goboard]'); if (gb) gb.onclick = () => { mute(); md.remove(); go('#/schedule?aud=my'); };
}
actions.clashInfo = () => clashNotice(true);
/* games of "הלוח שלי" on the same day whose kickoffs are 75 minutes apart or less: you can't be at both */
const CLASH_MIN = 75;
/* "הפרש 45 דקות" / "הפרש שעה" / "הפרש שעה ורבע" / "באותה שעה" */
const gapText = (d) => !d ? 'באותה שעה' : 'הפרש ' + ({ 15: 'רבע שעה', 30: 'חצי שעה', 45: '45 דקות', 60: 'שעה', 75: 'שעה ורבע' }[d] || (d > 60 ? `שעה ו־${d - 60} דקות` : `${d} דקות`));
const kickMin = (g) => { const t = (g.kickoff_time || '').slice(0, 5); if (!t || t === '00:00') return null; const [h, m] = t.split(':').map(Number); return h * 60 + m; };
function myClashes(list) {
  const out = new Map();
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = list[i], b = list[j], ta = kickMin(a), tb = kickMin(b);
    if (a.game_date !== b.game_date || ta == null || tb == null || sameGame(a, b)) continue;
    const d = Math.abs(ta - tb); if (d > CLASH_MIN) continue;
    if (!out.has(a.id)) out.set(a.id, []); if (!out.has(b.id)) out.set(b.id, []);
    out.get(a.id).push({ g: b, d }); out.get(b.id).push({ g: a, d });
  }
  return out;
}
actions.myToggle = async (el) => {
  const all = String(el.dataset.g).split(',').map(Number);
  if (all.length > 1) { for (const i of all) S.myGames.delete(i); await sb.from('my_games').delete().in('game_id', all); render(); return; }
  const id = all[0];
  const g = S.games.find((x) => x.id === id) || {};
  if (S.myGames.has(id)) { S.myGames.delete(id); await sb.from('my_games').delete().eq('game_id', id); }
  else {
    S.myGames.add(id); await sb.from('my_games').insert({ game_id: id, game_date: g.game_date, home_team: g.home_team, away_team: g.away_team });
    const mine = S.games.filter((x) => S.myGames.has(x.id) && x.game_date === g.game_date);
    if ((myClashes(mine).get(id) || []).length) clashNotice(true, id);
  }
  render();
};

// ---------------------------------------------------------------- contacts & openings
const waNum = (ph) => { let d = String(ph || '').replace(/\D/g, ''); if (d.startsWith('0')) d = '972' + d.slice(1); return d; };
// Israeli number as written locally: +972 52 123 4567 -> 052-1234567
function localPhone(ph) {
  let d = String(ph || '').replace(/[^\d+]/g, '');
  if (!d) return ph || '';
  if (d.startsWith('+972')) d = '0' + d.slice(4); else if (d.startsWith('00972')) d = '0' + d.slice(5); else if (d.startsWith('972') && d.length >= 11) d = '0' + d.slice(3);
  d = d.replace(/^0+(?=0)/, '');
  if (/^05\d{8}$/.test(d) || /^07\d{8}$/.test(d)) return d.slice(0, 3) + '-' + d.slice(3);
  if (/^0[2-489]\d{7}$/.test(d)) return d.slice(0, 2) + '-' + d.slice(2);
  return d;
}
const telNum = (ph) => String(ph || '').replace(/[^\d+]/g, '');
function phoneModal(name, phone, sub, openingId, callOnly = false) {
  const md = modal(`<div style="text-align:center"><div style="font-size:18px;font-weight:800">${esc(name || '')}</div>${sub ? `<div class="muted" style="font-size:13px">${esc(sub)}</div>` : ''}
    <div class="num" dir="ltr" style="font-size:34px;margin:12px 0;color:var(--lime)">${esc(phone ? localPhone(phone) : '-')}</div></div>
    ${phone ? `<div class="callbtns"><a href="tel:${telNum(phone)}" style="background:var(--lime);color:var(--bg)">📞 חיוג</a>${callOnly ? '' : `<a href="https://wa.me/${waNum(phone)}" target="_blank" rel="noopener" style="background:#25D366;color:#fff">💬 וואטסאפ</a>`}</div>` : '<div class="muted" style="text-align:center">לא הוזן מספר</div>'}
    ${openingId && phone ? `<button class="btn" data-sendprof style="margin-top:6px">📤 שליחת פרופיל שחקן</button>` : ''}
    <button class="btn2" data-close style="margin-top:6px">${callOnly ? 'ביטול' : 'סגירה'}</button>`);
  const sp = md.querySelector('[data-sendprof]');
  if (sp) sp.onclick = () => { md.remove(); actions.openSendProfile({ dataset: { id: openingId } }); };
}
actions.phone = (el) => phoneModal(el.dataset.name, el.dataset.phone, el.dataset.sub, el.dataset.opening, el.dataset.call === '1');

route(/^\/contacts$/, () => {
  const q = (S.ui.cq || '').trim();
  const list = S.contacts.filter((c) => !q || [c.club, c.name, c.role, c.age_group, c.league_level, c.phone].some((x) => (x || '').includes(q)));
  shell('אנשי קשר', `<div class="stack">
    <div class="sc-head" style="flex-direction:row;gap:8px"><input class="field" id="cq" placeholder="חיפוש: מועדון, שם, תפקיד…" value="${esc(q)}" style="flex:1"><button class="btn" style="width:auto;padding:0 16px" data-act="editContact">+ הוספה</button></div>
    ${list.length ? `<div class="card" style="overflow:hidden">${clubGroups(list).flatMap(([, cs]) => cs).map((c) => `<div class="row" style="align-items:center;gap:10px">
      ${clubCrest(c.club, 30)}
      <button style="flex:1;min-width:0;background:none;border:0;text-align:right;padding:0;color:inherit;font-size:13px;line-height:1.45" data-act="editContact" data-id="${c.id}"><b style="font-size:14.5px">${esc(c.name)}</b>
        <div style="overflow-wrap:anywhere">${[c.club, c.role, (c.age_group || '') + (c.league_level ? `${c.age_group ? ' ' : ''}(${c.league_level}${c.league_area ? ' ' + c.league_area : ''})` : '')].filter(Boolean).map((x, i) => (i ? ' <span class="muted">·</span> ' : '') + esc(x)).join('')}</div>
      </button>
      ${c.phone ? `<button class="cico" data-act="contactMsg" data-id="${c.id}" aria-label="הודעה">💬</button><button class="cico" data-act="phone" data-call="1" data-name="${esc(c.name)}" data-phone="${esc(c.phone)}" data-sub="${esc([c.role, c.club].filter(Boolean).join(' · '))}" aria-label="חיוג">📞</button>` : ''}<button class="cico cico-del" data-act="delContact" data-id="${c.id}" title="מחיקה" aria-label="מחיקה">🗑️</button>
    </div>`).join('')}</div>` : `<div class="card muted" style="padding:14px;font-size:14px">${q ? 'לא נמצאו אנשי קשר.' : 'עדיין אין אנשי קשר. לוחצים על "+ הוספה".'}</div>`}
    <div class="muted" style="font-size:12px">📞 חיוג · 💬 וואטסאפ · 🗑️ מחיקה · לחיצה על השורה: עריכה</div>
  </div>`, { tab: 'contacts' });
  ensureAllCrests(); ensurePlayerCrests();
  const inp = document.getElementById('cq');
  inp.oninput = () => { S.ui.cq = inp.value; clearTimeout(S._cqT); S._cqT = setTimeout(() => { render(); const i = document.getElementById('cq'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }, 250); };
});
/* 💬 on a contact: a new WhatsApp message, or one of my players' profiles */
actions.contactMsg = (el) => {
  const c = S.contacts.find((x) => x.id === +el.dataset.id); if (!c?.phone) return;
  const md = modal(`<div class="num" style="font-size:24px">💬 ${esc(c.name)}</div>
    <div class="muted" style="font-size:13px;margin-top:-6px">${esc([c.club, c.role].filter(Boolean).join(' · '))}</div>
    <a class="btn" href="https://wa.me/${waNum(c.phone)}" target="_blank" rel="noopener" data-close style="display:grid;place-items:center;text-decoration:none">✉️ הודעה חדשה בוואטסאפ</a>
    <button class="btn2" data-prof>📤 שליחת פרופיל של שחקן</button>`);
  md.querySelector('[data-prof]').onclick = () => {
    md.remove();
    const youth = c.age_group === 'מחלקת נוער' ? ['נוער', "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'", "ילדים ב'", "ילדים ג'"] : c.age_group ? [c.age_group] : null;
    const mine = S.players.filter((p) => p.kind === 'mine' && p.active !== false), fit = youth ? mine.filter((p) => youth.includes(p.age_group)) : mine;
    const rest = mine.filter((p) => !fit.includes(p));
    const row = (p) => `<button class="row" data-pid="${p.id}" style="width:100%;text-align:right;background:none;border-left:0;border-right:0;border-top:0;gap:10px"><span style="flex:1;min-width:0"><b class="ell" style="display:block">${nameAge(p)}</b><span class="muted ell" style="font-size:12px;display:block">${esc([p.position, p.team_name].filter(Boolean).join(' · '))}</span></span><span style="color:var(--lime);font-size:13px">בחירה ←</span></button>`;
    const by = (a, b) => (a.name || '').localeCompare(b.name || '', 'he');
    const m2 = modal(`<div class="num" style="font-size:24px">📤 שליחת פרופיל ל${esc(c.name)}</div>
      <div style="font-weight:700;font-size:14px">איזה שחקן לשלוח?</div>
      ${fit.length ? `<div class="card" style="overflow:hidden">${fit.sort(by).map(row).join('')}</div>` : ''}
      ${rest.length ? `<details ${fit.length ? '' : 'open'}><summary class="muted" style="cursor:pointer;font-size:13.5px;padding:4px 0">${fit.length ? 'עוד שחקנים שלך' : 'השחקנים שלך'} · ${rest.length}</summary><div class="card" style="overflow:hidden;margin-top:6px">${rest.sort(by).map(row).join('')}</div></details>` : ''}
      ${mine.length ? '' : '<div class="muted">אין עדיין שחקנים שלי.</div>'}
      <button class="btn2" data-close>ביטול</button>`);
    m2.querySelectorAll('[data-pid]').forEach((b) => b.onclick = () => {
      S.ui.sendTo = { pid: +b.dataset.pid, name: c.name || '', phone: c.phone, at: Date.now() };
      m2.remove(); go(`#/share/${b.dataset.pid}`);
    });
  };
};
actions.delContact = async (el) => {
  const c = S.contacts.find((x) => x.id === +el.dataset.id); if (!c) return;
  if (!confirm(`למחוק את ${c.name}${c.club ? ' (' + c.club + ')' : ''} מאנשי הקשר?`)) return;
  const { error } = await sb.from('network_contacts').delete().eq('id', c.id);
  if (error) return alert('המחיקה נכשלה');
  await loadCore(); render(); toast('איש הקשר נמחק');
};
actions.editContact = async (el) => {
  const c = S.contacts.find((x) => x.id === +el.dataset.id) || {};
  const LT = await leagueTeams();
  const OTHER = '__other', AUTO = '';
  /* "מחלקת נוער": the whole youth department of a club (e.g. its youth director), not one age group */
  const YOUTH_DEPT = 'מחלקת נוער', YOUTH_AGES = ['נוער', "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'", "ילדים ב'", "ילדים ג'"];
  const ages = [...new Set(['בוגרים', YOUTH_DEPT, ...OPEN_ORDER.filter((a) => a !== 'בוגרים'), ...(c.age_group && !OPEN_ORDER.includes(c.age_group) && c.age_group !== YOUTH_DEPT ? [c.age_group] : [])])];
  const m = modal(`<div class="num" style="font-size:28px">${c.id ? 'עריכת איש קשר' : 'איש קשר חדש'}</div>
    ${c.id ? '' : CONTACT_IMPORT_BTNS}
    <label class="lbl">שם<input class="field" name="name" value="${esc(c.name || '')}"></label>
    <label class="lbl">תפקיד<input class="field" name="role" value="${esc(c.role || '')}" placeholder="מאמן, מנהל מקצועי, יו״ר…"></label>
    <label class="lbl">מספר<input class="field" name="phone" type="tel" dir="ltr" value="${esc(c.phone || '')}"></label>
    <label class="lbl">שנתון<select class="field" name="age_group"><option value="">לא ידוע</option>${ages.map((x) => `<option ${x === c.age_group ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></label>
    <label class="lbl">ליגה<select class="field" id="ct-lvl"></select>${c.league_name ? `<span class="muted" style="font-size:11px">${esc(c.league_name)}</span>` : ''}</label>
    <label class="lbl" id="ct-area-l">אזור<select class="field" id="ct-area"></select></label>
    <label class="lbl">מועדון<select class="field" id="ct-club"></select><input class="field" name="club" id="ct-club-t" style="margin-top:6px" placeholder="בוחרים שנתון למעלה, ואז המועדון מרשימה" value="${esc(c.club || '')}"></label>
    <button class="btn" data-save>שמירה</button>
    ${c.id ? '<button class="btn2" data-del style="color:#E5484D">מחיקה</button>' : ''}`);
  const $ = (q) => m.querySelector(q), opt = (list, cur) => list.map((x) => `<option ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('');
  const ageS = $('[name=age_group]'), lvlS = $('#ct-lvl'), areaS = $('#ct-area'), clubS = $('#ct-club'), clubT = $('#ct-club-t');
  /* club search: every club in the IFA lists (all ages), one name per club; matches appear while typing */
  const sugg = document.createElement('div'); sugg.className = 'csugg'; sugg.style.display = 'none'; clubT.after(sugg);
  /* each club once, with its highest league (seniors before youth at the same level) - the clubs of the top leagues come first.
     A club keeps every spelling it appears under (הפ' / הפועל, קריית / קרית, ע. / עירוני…), so any of them finds it. */
  /* ע.ק. אתא = עירוני קרית אתא, ק. גת = קרית גת (before anything drops the dots) */
  const kExp = (t) => String(t || '').replace(/(^|\s)ע\.\s*ק\.\s*/g, '$1עירוני קרית ').replace(/(^|\s)ק\.\s*(?=[א-ת])/g, '$1קרית ');
  const sNorm = (t) => kExp(t)
    .replace(/["'׳״`.\-]/g, '').replace(/קריית/g, 'קרית').replace(/\s+/g, ' ').trim();
  const allClubs = (() => {
    const by = new Map();
    const add = (raw, rank, row) => {
      const nm = String(raw || '').replace(/\s+/g, ' ').trim(); if (!nm) return;
      /* one club for its numbered teams ("X 2", "X 3"); the kind of club stays in the key - מ.ס. (מועדון ספורט),
         מ.כ. (מועדון כדורגל) and א.ס. (אגודת ספורט) of the same town are different clubs */
      const base = nm.replace(/\s*\((נוער|ילדים)\)\s*$/, '');
      /* (מ.כפר סבא is מכבי כפר סבא: מ.כ / מ.ס only before a dot, a space or the end) */
      const t = base.match(/^(מ\.\s?ס(?=[.\s]|$)\.?|מועדון ספורט|מ\.\s?כ(?=[.\s]|$)\.?|מ\.כדורגל|מועדון כדורגל|א\.\s?ס(?=[.\s]|$)\.?|אגודת ספורט)\s*/);
      const kind = !t ? '' : /^א|אגודת/.test(t[1]) ? 'אס ' : /ס/.test(t[1]) ? 'מס ' : 'מכ ';
      const rest = kExp(t ? base.slice(t[0].length) : base).replace(/^ע(\.\s*|\s+)/, 'עירוני ')   /* מ.כ.ע אריאל = מ.כ.ע. אריאל */
        ;   /* (ע.ק. / ק. → kExp) */
      const k = kind + clubKey(rest).replace(/\s\d+(?=\s|$)/g, ''), shown = nm.replace(/\s*\((נוער|ילדים)\)\s*$/, '').replace(/(\s["'״][^"'״]+["'״])+$/, '').replace(/\s*["'״]?צו פיוס["'״]?/g, '').replace(/\s\d+$/, '').replace(/\s+/g, ' ').trim() || nm;   /* shown without a slogan ("צו פיוס") */
      const c0 = by.get(k) || { name: shown, rank, row, alias: new Set() };
      if (shown.length < c0.name.length) c0.name = shown;
      if (rank < c0.rank) { c0.rank = rank; c0.row = row; }
      c0.alias.add(sNorm(nm)); c0.alias.add(sNorm(k)); c0.alias.add(sNorm(kind + clubKey(rest)));   /* also with the team number: "הפועל הוד השרון 2" */
      c0.alias.add(sNorm(nm.replace(/\s["'״][^"'״]+["'״]/g, ' ')));   /* without a nickname in quotes: מ.ס. בני "ממבע" הגולן = מ.ס. בני הגולן */
      by.set(k, c0);
    };
    LT.forEach((r) => add(r.team, lvlIdx(r.level) * 2 + (r.age === 'בוגרים' ? 0 : 1), r));
    /* clubs on the IFA lists that are not in a league above (e.g. ליגה ג', clubs of the official club list) - after them */
    (S.offCats || []).filter((r) => r.season === offSeasonAt() && !OFF_SPECIAL.test(r.club)).forEach((r) => add(r.club, 98, { level: 'אחר', age: '' }));
    /* a youth team named after a sponsor ("מכבי ת"א שחר") is its club ("מכבי ת"א"): the club once, at its best league */
    const keys = [...by.keys()].sort((x, y) => x.length - y.length);
    for (const k of keys) {
      if (!by.has(k)) continue;
      const root = keys.find((r) => r !== k && r.split(' ').length >= 2 && by.has(r) && k.startsWith(r + ' '));
      if (root) { const a = by.get(root), b = by.get(k); if (b.rank < a.rank) { a.rank = b.rank; a.row = b.row; } b.alias.forEach((x) => a.alias.add(x)); by.delete(k); }
    }
    return [...by.values()];
  })();
  const lvlLabel = (r) => `${r.level === 'על' ? 'ליגת העל' : r.level === 'אחר' ? '' : 'ליגה ' + r.level}${r.age ? ' · ' + r.age : ''}`.replace(/^ · /, '');
  const searchMode = () => !ageS.value || ageS.value === YOUTH_DEPT;   /* no age group (or the whole youth department): search every club */
  const showSugg = () => {
    if (!searchMode()) return;
    const q = sNorm(clubT.value); if (q.length < 2) { sugg.innerHTML = ''; return; }
    const qk = sNorm(clubKey(kExp(clubT.value)));   /* also as the club key: "הפ' חיפה" = "הפועל חיפה", "ע. מודיעין" = "עירוני מודיעין" */
    const pos = (c0) => Math.min(...[...c0.alias].map((x) => { const i = x.indexOf(q), j = x.indexOf(qk); return Math.min(i < 0 ? 99 : i, j < 0 ? 99 : j); }));
    /* every club with what was typed in one of its spellings, the top leagues first; at the same level the name that starts with it first */
    const hits = allClubs.filter((c0) => pos(c0) < 99)
      .sort((a, b) => a.rank - b.rank || pos(a) - pos(b) || a.name.length - b.name.length).slice(0, 30);
    sugg.innerHTML = hits.length ? hits.map((c0) => `<button type="button" data-pick="${esc(c0.name)}">${esc(c0.name)}<span class="muted" style="font-size:11.5px;margin-inline-start:6px">${esc(lvlLabel(c0.row))}</span></button>`).join('') : '<div class="muted" style="padding:8px 10px;font-size:13px">לא נמצא מועדון בשם הזה. אפשר להשאיר את מה שהקלדת.</div>';
  };
  clubT.addEventListener('input', showSugg);
  sugg.addEventListener('click', (e) => { const b = e.target.closest('[data-pick]'); if (!b) return; clubT.value = b.dataset.pick; cur.club = b.dataset.pick; sugg.innerHTML = `<div class="csugg-ok">✓ נבחר: ${esc(b.dataset.pick)}</div>`; });
  const cur = { level: c.league_auto === false ? c.league_level : AUTO, area: c.league_area || '', club: c.club || '' };
  /* same as in "דרושים": age group → league → area (צפון / דרום…) → the clubs of that league */
  const fillLeague = () => {
    if (searchMode()) {  /* no age group / the youth department: no league, a search box over every club on the IFA site */
      lvlS.closest('label').style.display = 'none'; $('#ct-area-l').style.display = 'none';
      clubS.style.display = 'none'; clubT.style.display = ''; clubT.placeholder = '🔍 מקלידים שם, למשל: דבוריה';
      sugg.style.display = '';
      return;
    }
    sugg.style.display = 'none'; clubT.placeholder = 'בוחרים שנתון למעלה, ואז המועדון מרשימה';
    lvlS.closest('label').style.display = '';
    const rows = LT.filter((r) => r.age === ageS.value);
    const lvls = [...new Set(rows.map((r) => r.level))].sort((x, y) => lvlIdx(x) - lvlIdx(y));
    const others = CONTACT_LEVELS.filter((l) => !lvls.includes(l));
    lvlS.innerHTML = `<option value="${AUTO}" ${cur.level === AUTO ? 'selected' : ''}>אוטומטי לפי ההתאחדות${c.league_auto !== false && c.league_level ? ` (${esc(c.league_level)})` : ''}</option>` + opt(lvls, cur.level) + opt(others, cur.level);
    if (cur.level === AUTO && rows.length) {  /* no league chosen: every club of this age group; picking one fills its league and area */
      $('#ct-area-l').style.display = 'none'; clubS.disabled = false; clubS.style.display = '';
      const teams = [...new Set(rows.map((r) => r.team))].sort((x, y) => x.localeCompare(y, 'he')), known = teams.includes(cur.club);
      clubS.innerHTML = `<option value="" ${cur.club ? '' : 'selected'}>בחירת מועדון…</option>` + opt(teams, cur.club) + `<option value="${OTHER}" ${cur.club && !known ? 'selected' : ''}>אחר (הקלדה)</option>`;
      clubT.style.display = cur.club && !known ? '' : 'none';
      return;
    }
    const inLvl = cur.level ? rows.filter((r) => r.level === cur.level) : [];
    const areas = [...new Set(inLvl.map((r) => r.area))].sort((x, y) => x.localeCompare(y, 'he')), multi = areas.length > 1;
    $('#ct-area-l').style.display = multi ? '' : 'none';
    if (!areas.includes(cur.area)) cur.area = multi ? '' : (areas[0] || '');
    areaS.innerHTML = `<option value="" ${cur.area ? '' : 'selected'}>בחירת אזור…</option>` + opt(areas, cur.area);
    const teams = [...new Set(inLvl.filter((r) => r.area === cur.area).map((r) => r.team))].sort((x, y) => x.localeCompare(y, 'he'));
    if (multi && !cur.area) { clubS.style.display = ''; clubS.disabled = true; clubS.innerHTML = '<option>קודם בוחרים אזור</option>'; clubT.style.display = 'none'; return; }
    clubS.disabled = false;
    if (!teams.length) { clubS.style.display = 'none'; clubT.style.display = ''; return; }
    const known = teams.includes(cur.club);
    clubS.style.display = '';
    clubS.innerHTML = `<option value="" ${cur.club ? '' : 'selected'}>בחירת מועדון…</option>` + opt(teams, cur.club) + `<option value="${OTHER}" ${cur.club && !known ? 'selected' : ''}>אחר (הקלדה)</option>`;
    clubT.style.display = cur.club && !known ? '' : 'none';
  };
  ageS.onchange = () => { cur.area = ''; fillLeague(); };
  lvlS.onchange = () => { cur.level = lvlS.value; cur.area = ''; fillLeague(); };
  areaS.onchange = () => { cur.area = areaS.value; cur.club = ''; fillLeague(); };
  clubS.onchange = () => {
    if (clubS.value === OTHER) { clubT.value = ''; cur.club = ' '; clubT.style.display = ''; clubT.focus(); return; }
    cur.club = clubS.value; clubT.value = clubS.value; clubT.style.display = 'none';
    const r = cur.level === AUTO && LT.find((x) => x.age === ageS.value && x.team === cur.club);
    if (r) { cur.level = r.level; cur.area = r.area; fillLeague(); }
  };
  fillLeague();
  const fill = (name, phone, org, title) => {
    const set = (k, v) => { const i = m.querySelector(`[name=${k}]`); if (v && !i.value) i.value = v; };
    set('name', name); set('phone', phone ? localPhone(phone) : phone); set('club', org); set('role', title);
  };
  wireContactImport(m, fill);
  m.querySelector('[data-save]').onclick = async () => {
    const v = Object.fromEntries([...m.querySelectorAll('[name]')].map((i) => [i.name, i.value.trim() || null]));
    if (!v.name) { alert('צריך שם'); return; }
    if (v.phone) v.phone = localPhone(v.phone);
    v.club = (clubS.style.display !== 'none' && !clubS.disabled && clubS.value && clubS.value !== OTHER ? clubS.value : clubT.value).trim() || null;
    v.league_level = lvlS.value || null; v.league_area = v.league_level && $('#ct-area-l').style.display !== 'none' ? (areaS.value || null) : null;
    if (v.age_group === YOUTH_DEPT) { v.league_level = null; v.league_area = null; v.league_auto = false; v.league_name = null; }
    // empty = automatic: the server checks the IFA leagues for this club + age group within ~10 minutes
    if (v.league_level) { v.league_auto = false; v.league_name = null; }
    else if (v.age_group === YOUTH_DEPT) { v.league_level = null; v.league_key = null; }
    else { v.league_auto = true; delete v.league_level; if (c.league_auto === false || v.club !== c.club || v.age_group !== c.age_group) { v.league_key = null; if (c.league_auto === false) v.league_level = null; } }
    const r = c.id ? await sb.from('network_contacts').update(v).eq('id', c.id) : await sb.from('network_contacts').insert(v);
    if (r.error) { alert('שמירה נכשלה'); return; }
    m.remove(); await loadCore(); render();
    if (await ensureCrest(v.club)) render();
  };
  const d = m.querySelector('[data-del]');
  if (d) d.onclick = async () => { if (!confirm('למחוק את איש הקשר?')) return; await sb.from('network_contacts').delete().eq('id', c.id); m.remove(); await loadCore(); render(); };
};

const OPEN_AGES = ['בוגרים', 'נוער', "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'", "ילדים ב'", "ילדים ג'"];
const LEVELS = ['על', 'לאומית', 'ארצית', 'אחר'];
const CONTACT_LEVELS = ['על', 'לאומית', 'ארצית', 'אזורית'];
const OPEN_ORDER = ['בוגרים', 'נוער', "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'", "ילדים ב'", "ילדים ג'"];
const OPEN_LVL_ORDER = ['על', 'לאומית', "א'", "ב'", 'ארצית', 'אזורית', 'אחר'];
const lvlIdx = (l) => { const i = OPEN_LVL_ORDER.indexOf(l || 'אחר'); return i < 0 ? 9 : i; };
const openCrest = (club) => `<img class="crest" src="${esc(clubCrestUrl(club) || NO_CREST)}" alt="" referrerpolicy="no-referrer" style="width:22px;height:22px;padding:1px;vertical-align:middle;margin-inline-end:6px" ${NO_CREST_ERR}>`;
const OPEN_POS = ['שוער', 'בלם', 'מגן ימני', 'מגן שמאלי', 'קשר 6', 'קשר 8', 'קשר 10', 'כנף ימני', 'כנף שמאלי', 'חלוץ'];
const OPEN_STATUS = { open: '🟢 פתוח', sent: '📤 נשלח פרופיל', talks: '💬 בשיחות', signed: '✅ נחתם', closed: '⛔ לא רלוונטי' };
const OPEN_ACTIVE = ['open', 'sent', 'talks'];
const lvlLabel = (l) => l === 'אחר' ? 'ליגה אחרת' : l === 'על' ? 'ליגת על' : 'ליגה ' + l;
const fmtDM = (iso) => { const d = new Date(iso); return `${d.getDate()}/${d.getMonth() + 1}`; };
/* position codes of a text ("בלם / מגן ימני" -> CB, RB) */
const posCodes = (t) => [...new Set(String(t || '').split(/[\/,;]|\sאו\s|\sו(?=[א-ת])/).map((x) => (POS_EN.find(([re]) => re.test(x)) || [])[1]).filter(Boolean))];
/* one picker for every position field: "כל התפקידים" + a box per position; the value is "בלם / מגן ימני" */
const posSelected = (t) => { t = String(t || ''); if (/כל התפקידים/.test(t)) return [...OPEN_POS];
  const exact = OPEN_POS.filter((x) => t.split(/\s*\/\s*/).includes(x)); if (exact.length) return exact;
  const cs = posCodes(t); return OPEN_POS.filter((x) => cs.includes(posCodes(x)[0])); };
const posValue = (list) => list.length === OPEN_POS.length ? 'כל התפקידים' : list.join(' / ');
function posPicker(key, selected = []) {
  const all = OPEN_POS.every((x) => selected.includes(x));
  return `<div data-pospick="${key}"><label style="display:flex;align-items:center;gap:8px;font-size:14.5px;font-weight:700;margin-top:6px"><input type="checkbox" data-posall ${all ? 'checked' : ''} style="width:20px;height:20px;flex:none">כל התפקידים</label>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px 12px;margin-top:6px">${OPEN_POS.map((x) => `<label style="display:flex;align-items:center;gap:8px;font-size:14.5px;font-weight:400"><input type="checkbox" data-pos value="${esc(x)}" ${selected.includes(x) ? 'checked' : ''} style="width:20px;height:20px;flex:none">${esc(x)}</label>`).join('')}</div></div>`;
}
function wirePosPickers(root) {
  root.querySelectorAll('[data-pospick]').forEach((w) => {
    const all = w.querySelector('[data-posall]'), boxes = [...w.querySelectorAll('[data-pos]')];
    all.onchange = () => boxes.forEach((b) => { b.checked = all.checked; });
    boxes.forEach((b) => b.onchange = () => { all.checked = boxes.every((x) => x.checked); });
  });
}
const posPicked = (root, key) => [...root.querySelectorAll(`[data-pospick="${key}"] [data-pos]:checked`)].map((i) => i.value);
const openPositions = (o) => o.positions?.length ? o.positions : (o.role ? [o.role] : []);
const openPosText = (o) => OPEN_POS.every((x) => (o.positions || []).includes(x)) ? 'כל התפקידים' : openPositions(o).join(' / ');
/* a player of mine fits an opening: same age group, and one of the wanted positions (or no position entered) */
const openFits = (o, p) => p.kind === 'mine' && p.active !== false && (!o.age_group || p.age_group === o.age_group)
  && (() => { const want = posCodes(openPositions(o).join('/')); if (!want.length) return true; const has = posCodes(p.position); return !has.length || has.some((c) => want.includes(c)); })();
/* the club's place in its league table (daily from the IFA site) */
function openLT(o) {
  const LT = S.leagueTeams || [];
  const k = clubKey(o.club), same = (t) => { const x = clubKey(t); return x === k || x.startsWith(k + ' ') || k.startsWith(x + ' '); };
  /* a club typed short ("מכבי הרצליה") still finds its IFA team ("מכבי הרצליה ליאור אסולין") in that age group / league */
  const lt = (o.league_id && LT.find((r) => r.league_id === o.league_id && (r.team === o.club || same(r.team))))
    || LT.find((r) => r.team === o.club && r.age === o.age_group) || LT.find((r) => r.age === o.age_group && (!o.league_level || r.level === o.league_level) && same(r.team));
  return { lt, same };
}
function openRank(o) {
  const T = S.leagueTables || {}, { lt, same } = openLT(o);
  const lid = o.league_id || lt?.league_id;
  const st = lid && T[lid]; if (!st?.length) return null;
  const row = st.find((r) => r.team === o.club) || st.find((r) => r.team === lt?.team) || st.find((r) => same(r.team));
  return row ? { ...row, of: st.length } : null;
}
/* the club's page on the IFA site for that age group (each age group is its own team there) and this season */
function openTeamUrl(o, rk) {
  const { lt } = openLT(o);
  const tid = lt?.team_id || rk?.team_id; if (!tid) return '';
  const sid = lt?.season_id || S.leagueTableSeason?.[o.league_id || lt?.league_id] || 28;
  return `https://www.football.org.il/team-details/?team_id=${tid}&season_id=${sid}`;
}
async function loadOpenExtras() {
  if (S._openExtras) return; S._openExtras = true;
  await leagueTeams();
  try { const { data } = await sb.from('league_tables').select('league_id,season_id,standings').order('season_id'); S.leagueTables = Object.fromEntries((data || []).map((r) => [r.league_id, r.standings])); S.leagueTableSeason = Object.fromEntries((data || []).map((r) => [r.league_id, r.season_id])); } catch { /* offline */ }
  if (location.hash.startsWith('#/openings')) render();
}
/* the opening's positions as units for status: one unit for "כל התפקידים" */
const openUnits = (o) => { const t = openPosText(o); return t === 'כל התפקידים' || !openPositions(o).length ? [t || 'הדרוש'] : (o.positions?.length ? o.positions : [t]); };
const unitStatus = (o, u) => (o.pos_status || {})[u] || (OPEN_ACTIVE.includes(o.status || 'open') || openUnits(o).length === 1 ? (o.status || 'open') : 'open');
/* the opening's overall status from its positions: all done -> archive */
function openAggregate(ps) {
  const v = Object.values(ps);
  if (v.length && v.every((x) => !OPEN_ACTIVE.includes(x))) return v.includes('signed') ? 'signed' : 'closed';
  return v.includes('talks') ? 'talks' : v.includes('sent') ? 'sent' : 'open';
}
function openRow(o) {
  const fits = S.players.filter((p) => openFits(o, p)).length, sends = (o.opening_sends || []).length, rk = openRank(o);
  const units = openUnits(o), multi = units.length > 1;
  const ico = 'border:0;background:none;padding:2px 3px;font-size:15px;cursor:pointer;color:inherit;white-space:nowrap';
  const stBtn = multi
    ? `<button class="chip" style="font-size:12px;padding:3px 8px;white-space:nowrap" data-act="opStatus" data-id="${o.id}">סטטוס ▾</button>`
    : `<button class="chip" style="font-size:12px;padding:3px 8px;white-space:nowrap" data-act="opStatus" data-id="${o.id}">${OPEN_STATUS[unitStatus(o, units[0])]}</button>`;
  return `<tr style="${OPEN_ACTIVE.includes(o.status || 'open') ? '' : 'opacity:.7'}">
    <td style="min-width:96px"><div style="display:flex;align-items:center;gap:5px">${openCrest(o.club)}${(() => { const u = openTeamUrl(o, rk); return u
      ? `<a href="${esc(u)}" target="_blank" rel="noopener" title="דף הקבוצה באתר ההתאחדות" style="font-size:13.5px;font-weight:800;color:inherit;overflow-wrap:anywhere;text-decoration:underline;text-decoration-color:rgba(200,240,60,.55);text-underline-offset:3px">${esc(o.club)} <span style="font-size:11px;color:var(--lime);text-decoration:none">↗</span></a>`
      : `<b style="font-size:13.5px;overflow-wrap:anywhere">${esc(o.club)}</b>`; })()}</div>
      <div class="muted" style="font-size:11.5px;line-height:1.45;margin-top:2px">${[o.league_area, rk ? `מקום ${rk.pos}/${rk.of}` : '', `נוסף ${fmtDM(o.created_at)}`].filter(Boolean).map(esc).join(' · ')}</div></td>
    <td style="font-size:13px">${esc(openPosText(o) || '-')}${o.notes ? `<div class="muted" style="font-size:11.5px;line-height:1.4;margin-top:2px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden">📝 ${esc(o.notes)}</div>` : ''}</td>
    <td style="font-size:13px">${o.contact_name || o.contact_phone ? `<button class="lnk" style="font-size:13px" data-act="phone" data-name="${esc(o.contact_name || '')}" data-phone="${esc(o.contact_phone || '')}" data-sub="${esc(o.club)}" data-opening="${o.id}">${esc(o.contact_name || o.contact_phone)}</button>` : '-'}</td>
    <td style="width:1%"><div style="display:flex;flex-direction:column;align-items:flex-start;gap:4px">${stBtn}
      <div style="display:flex;align-items:center;flex-wrap:nowrap"><button style="${ico}${fits ? ';color:var(--lime)' : ''}" title="מתאימים" aria-label="מתאימים" data-act="openSendProfile" data-id="${o.id}">🎯${fits ? `<small style="font-size:11px">${fits}</small>` : ''}</button>${sends ? `<button style="${ico}" title="נשלחו" aria-label="נשלחו" data-act="opSends" data-id="${o.id}">📤<small style="font-size:11px">${sends}</small></button>` : ''}<button style="${ico}" title="עריכה" aria-label="עריכה" data-act="editOpening" data-id="${o.id}">✏️</button><button style="${ico}" title="מחיקה" aria-label="מחיקה" data-act="delOpening" data-id="${o.id}">🗑️</button></div></div></td></tr>`;
}
const openTable = (list) => `<div class="card" style="padding:2px 4px"><table class="tbl" style="width:100%;table-layout:auto"><thead><tr><th>מועדון</th><th>עמדה</th><th>איש קשר</th><th>סטטוס</th></tr></thead><tbody>${list.map(openRow).join('')}</tbody></table></div>`;
route(/^\/openings$/, () => {
  loadOpenExtras();
  const ages = [...new Set([...OPEN_ORDER, ...S.openings.map((o) => o.age_group)])].filter((a) => S.openings.some((o) => o.age_group === a));
  const FIXED_AGES = ['בוגרים', 'נוער', "נערים א'", "נערים ב'", "נערים ג'"], FIXED_LVLS = ['על', 'לאומית'];
  const allAges = [...new Set([...FIXED_AGES, ...ages])].sort((x, y) => OPEN_ORDER.indexOf(x) - OPEN_ORDER.indexOf(y));
  const age = allAges.includes(S.ui.openAge) ? S.ui.openAge : allAges[0];
  const inAge = S.openings.filter((o) => o.age_group === age);
  const lvls = [...new Set([...(FIXED_AGES.includes(age) ? FIXED_LVLS : []), ...inAge.map((o) => o.league_level || 'אחר')])].sort((x, y) => lvlIdx(x) - lvlIdx(y));
  const lvl = lvls.includes(S.ui.openLvl) ? S.ui.openLvl : lvls[0];
  const inLvl = inAge.filter((o) => (o.league_level || 'אחר') === lvl);
  const sortO = (x, y) => (x.league_area || '').localeCompare(y.league_area || '', 'he') || (x.club || '').localeCompare(y.club || '', 'he');
  const active = inLvl.filter((o) => OPEN_ACTIVE.includes(o.status || 'open')).sort(sortO), archived = inLvl.filter((o) => !OPEN_ACTIVE.includes(o.status || 'open'));
  const n = (k) => k ? ` · ${k}` : '';
  const actN = (l) => inAge.filter((o) => (o.league_level || 'אחר') === l && OPEN_ACTIVE.includes(o.status || 'open')).length;
  shell('דרושים', `<div class="stack">
    <div class="scroll-x">${allAges.map((g) => `<button class="chip ${g === age ? 'on' : ''}" data-act="openAge" data-g="${esc(g)}">${esc(g)}</button>`).join('')}</div>
    <div class="seg seg-sm" style="grid-template-columns:repeat(${lvls.length},minmax(0,1fr))">${lvls.map((l) => `<button class="${l === lvl ? 'on' : ''}" data-act="openLvl" data-l="${esc(l)}">${esc(lvlLabel(l))}${n(actN(l))}</button>`).join('')}</div>
    <button class="btn" data-act="editOpening" data-age="${esc(age)}" data-lvl="${esc(lvl)}">+ הוספת דרוש · ${esc(lvlLabel(lvl))} ${esc(age)}</button>
    ${active.length ? openTable(active) : `<div class="card muted" style="padding:14px;font-size:14px">אין כרגע דרושים פתוחים ב${esc(lvlLabel(lvl))} ${esc(age)}.</div>`}
    ${archived.length ? `<details><summary class="muted" style="padding:6px 2px;cursor:pointer;font-size:13.5px">🗂️ ארכיון: נחתם / לא רלוונטי · ${archived.length}</summary><div style="margin-top:8px">${openTable(archived)}</div></details>` : ''}
    <button class="helpfix" data-act="openHelp" aria-label="מקרא: מה כל סימן בדרושים">ℹ️ מקרא</button>
  </div>`, { tab: 'openings' });
});
/* what every part of an opening's row does: icon, then one plain sentence */
actions.openHelp = () => {
  const row = (ic, t, d) => `<div class="guide-r"><span class="guide-ic">${ic}</span><div><b>${t}</b><div class="guide-d">${d}</div></div></div>`;
  modal(`<div class="num" style="font-size:22px">ℹ️ איך עובדים עם הדרושים</div>
    <div class="guide">
      ${row('➕', 'הוספת דרוש', 'בוחרים שכבת גיל וליגה למעלה ולוחצים "+ הוספת דרוש". את הקבוצה בוחרים מהרשימה, בלי להקליד.')}
      ${row('↗', 'שם המועדון', 'פותח את דף הקבוצה באתר ההתאחדות, בשנתון של הדרוש.')}
      ${row('👤', 'איש הקשר', 'לחיצה על השם: חיוג, וואטסאפ או שליחת פרופיל של שחקן.')}
      ${row('🎯', 'שחקנים מתאימים', 'השחקנים שלך מאותה שכבת גיל שמתאימים לתפקיד. המספר ליד הסמל אומר כמה.')}
      ${row('🟢', 'סטטוס', 'לכל תפקיד בנפרד: פתוח, נשלח, בשיחות, נחתם. בפנים רואים לאילו שחקנים שלחת ומתי, ואפשר לסמן שחקן ששלחת מחוץ לאפליקציה.')}
      ${row('✏️', 'עריכה', 'שינוי פרטי הדרוש: תפקידים, איש קשר, הערות.')}
      ${row('🗑️', 'מחיקה', 'מוחקת את הדרוש. דרוש שנחתם או שכבר לא רלוונטי עובר לארכיון למטה.')}
    </div>
    <button class="btn" data-close>הבנתי</button>`);
};
actions.opStatus = (el) => {
  const o = S.openings.find((x) => x.id === +el.dataset.id); if (!o) return;
  const units = openUnits(o), cur = Object.fromEntries(units.map((u) => [u, unitStatus(o, u)]));
  const sends = o.opening_sends || [];
  const md = modal(`<div class="num" style="font-size:26px">סטטוס${units.length > 1 ? ' לכל תפקיד' : ''}</div><div class="muted" style="font-size:13px">${esc(o.club)} · ${esc(o.age_group || '')}</div>
    <div style="display:flex;flex-direction:column;gap:6px"><b style="font-size:14px">השחקנים ששלחת</b><div style="display:flex;flex-wrap:wrap;gap:6px">${Object.entries(SEND_STAGE).map(([k, l]) => { const n = sends.filter((x) => (x.stage || 'sent') === k).length;
      return `<button class="chip" style="font-size:13px;${n ? '' : 'opacity:.45'}" ${n ? `data-stage="${k}"` : 'disabled'}>${l} · ${n}</button>`; }).join('')}</div>
      ${sends.length ? '' : '<div class="muted" style="font-size:12.5px">עדיין לא נשלח פרופיל לדרוש הזה.</div>'}
      <button class="btn2" style="height:38px;font-size:13.5px" data-addsend>+ סימון שחקן ששלחתי</button></div>
    <hr style="border:0;border-top:1px solid rgba(255,255,255,.08);margin:2px 0">
    ${units.map((u, i) => `<div style="display:flex;flex-direction:column;gap:6px"><b style="font-size:15px">${esc(u)}</b>
      <div style="display:flex;flex-wrap:wrap;gap:6px">${Object.entries(OPEN_STATUS).map(([k, l]) => `<button class="chip ${cur[u] === k ? 'on' : ''}" style="font-size:13px" data-u="${i}" data-st="${k}">${l}</button>`).join('')}</div></div>`).join('<hr style="border:0;border-top:1px solid rgba(255,255,255,.08);margin:2px 0">')}
    <button class="btn" data-save>שמירה</button>`);
  md.querySelectorAll('[data-stage]').forEach((b) => b.onclick = () => { md.remove(); openPlayersWin(o.id, b.dataset.stage); });
  md.querySelector('[data-addsend]').onclick = () => { md.remove(); openMarkSent(o.id); };
  md.querySelectorAll('[data-st]').forEach((b) => b.onclick = () => {
    cur[units[+b.dataset.u]] = b.dataset.st;
    md.querySelectorAll(`[data-u="${b.dataset.u}"]`).forEach((x) => x.classList.toggle('on', x === b));
  });
  md.querySelector('[data-save]').onclick = async () => {
    const status = openAggregate(cur);
    const { error } = await sb.from('openings').update({ pos_status: cur, status, status_at: new Date().toISOString() }).eq('id', o.id);
    if (error) return alert('השמירה נכשלה');
    md.remove(); await loadCore(); render();
    if (!OPEN_ACTIVE.includes(status) && OPEN_ACTIVE.includes(o.status || 'open')) toast('כל התפקידים בדרוש הסתיימו – הוא עבר לארכיון (למטה)');
  };
};
const SEND_STAGE = { sent: '📤 נשלח פרופיל', talks: '💬 בשיחות', signed: '✅ נחתם', closed: '⛔ לא רלוונטי' };
const STAGE_RANK = { open: 0, sent: 1, talks: 2, signed: 3, closed: -1 };
/* the players sent to an opening (all, or of one stage); each with its own stage */
function openPlayersWin(id, stage) {
  const o = S.openings.find((x) => x.id === +id); if (!o) return;
  const list = [...(o.opening_sends || [])].filter((x) => !stage || (x.stage || 'sent') === stage).sort((a, b) => b.sent_at.localeCompare(a.sent_at));
  const md = modal(`<div class="num" style="font-size:26px">${stage ? SEND_STAGE[stage] : '📤 נשלחו'}</div><div class="muted" style="font-size:13px">${esc(o.club)}${o.contact_name ? ' · אל ' + esc(o.contact_name) : ''}</div>
    ${list.length ? `<div class="card" style="overflow:hidden">${list.map((x) => { const pl = playerById(x.player_id); const d = new Date(x.sent_at);
      return `<div class="row" style="gap:8px;align-items:center"><button style="flex:1;min-width:0;text-align:right;color:inherit;background:none;border:0;padding:0;cursor:pointer;font:inherit" ${pl ? `data-go="#/player/${pl.id}/info"` : ''}><b class="ell" style="display:block">${pl ? nameAge(pl) : esc(x.player_name || '')}</b><span class="muted" style="font-size:12px">${esc(x.unit && x.unit !== 'הדרוש' ? x.unit + ' · ' : '')}נשלח ${d.toLocaleDateString('he-IL')}</span></button>
        <button data-delsend="${x.id}" title="מחיקה" aria-label="מחיקה" style="flex:none;border:0;background:none;font-size:15px;padding:0 2px;cursor:pointer">🗑️</button>
        <select class="field" style="width:auto;height:36px;font-size:13px;padding:0 8px;flex:none" data-send="${x.id}">${Object.entries(SEND_STAGE).map(([k, l]) => `<option value="${k}" ${(x.stage || 'sent') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>`; }).join('')}</div>`
      : '<div class="muted">אין שחקנים בסטטוס הזה.</div>'}
    <button class="btn2" data-close>סגירה</button>`);
  md.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => md.remove()));
  md.querySelectorAll('[data-delsend]').forEach((b) => b.onclick = async () => {
    const x = (o.opening_sends || []).find((y) => y.id === +b.dataset.delsend); if (!x) return;
    if (!confirm(`למחוק את הסימון ש${x.player_name || 'השחקן'} נשלח לדרוש הזה?`)) return;
    const { error } = await sb.from('opening_sends').delete().eq('id', x.id);
    if (error) return alert('המחיקה נכשלה');
    md.remove(); await loadCore(); render(); toast('הסימון נמחק');
  });
  md.querySelectorAll('[data-send]').forEach((sel) => sel.onchange = async () => {
    const x = (o.opening_sends || []).find((y) => y.id === +sel.dataset.send); if (!x) return;
    const { error } = await sb.from('opening_sends').update({ stage: sel.value }).eq('id', x.id);
    if (error) return alert('השמירה נכשלה');
    /* the position he was sent for follows him when it moves forward (בשיחות / נחתם) */
    const u = x.unit && openUnits(o).includes(x.unit) ? x.unit : openUnits(o).length === 1 ? openUnits(o)[0] : null;
    if (u && STAGE_RANK[sel.value] > STAGE_RANK[unitStatus(o, u)]) {
      const ps = Object.fromEntries(openUnits(o).map((k) => [k, unitStatus(o, k)])); ps[u] = sel.value;
      await sb.from('openings').update({ pos_status: ps, status: openAggregate(ps), status_at: new Date().toISOString() }).eq('id', o.id);
    }
    x.stage = sel.value; await loadCore(); render(); toast('עודכן');
  });
}
actions.opSends = (el) => openPlayersWin(el.dataset.id);
/* mark a player of mine as sent to an opening (sent by phone / outside the app) */
function openMarkSent(id) {
  const o = S.openings.find((x) => x.id === +id); if (!o) return;
  const done = new Set((o.opening_sends || []).map((x) => x.player_id));
  const list = S.players.filter((p) => p.kind === 'mine' && p.active !== false && (!o.age_group || p.age_group === o.age_group) && !done.has(p.id))
    .sort((a, b) => openFits(o, b) - openFits(o, a) || (a.name || '').localeCompare(b.name || '', 'he'));
  const md = modal(`<div class="num" style="font-size:26px">סימון שחקן ששלחתי</div><div class="muted" style="font-size:13px">${esc(o.club)} · ${esc(o.age_group || '')}</div>
    ${list.length ? `<div class="card" style="overflow:hidden;max-height:55vh;overflow-y:auto">${list.map((p) => `<button class="row" data-pid="${p.id}" style="width:100%;text-align:right;background:none;border-left:0;border-right:0;border-top:0;gap:10px"><span style="flex:1;min-width:0"><b class="ell" style="display:block">${nameAge(p)}</b><span class="muted ell" style="font-size:12px;display:block">${esc([p.position || 'עמדה לא הוזנה', p.team_name].filter(Boolean).join(' · '))}</span></span><span style="color:var(--lime);font-size:13px">סימון ✓</span></button>`).join('')}</div>`
      : `<div class="muted" style="font-size:14px">אין עוד שחקנים שלך ב${esc(o.age_group || 'שנתון הזה')} לסמן.</div>`}
    <button class="btn2" data-close>ביטול</button>`);
  md.querySelectorAll('[data-pid]').forEach((b) => b.onclick = async () => {
    const pl = playerById(+b.dataset.pid), units = openUnits(o), has = posCodes(pl?.position);
    const unit = units.length === 1 ? units[0] : units.find((u) => posCodes(u).some((c) => has.includes(c))) || null;
    const { error } = await sb.from('opening_sends').insert({ opening_id: o.id, player_id: pl.id, player_name: pl.name, unit });
    if (error) return alert('השמירה נכשלה');
    const ps = Object.fromEntries(units.map((u) => [u, unitStatus(o, u)]));
    const hit = units.filter((u) => ps[u] === 'open' && (u === unit || (!unit && units.length === 1)));
    if (hit.length) { hit.forEach((u) => { ps[u] = 'sent'; }); await sb.from('openings').update({ pos_status: ps, status: openAggregate(ps), status_at: new Date().toISOString() }).eq('id', o.id); }
    md.remove(); await loadCore(); render(); toast(`${pl.name} סומן כנשלח`);
  });
}
/* the IFA leagues and their teams (from the weekly scouting scan), for picking a club from a list */
const leagueArea = (l) => (l.league || '').replace(/["'״׳]/g, "'").split(/\s+/)
  .filter((w) => w && !['ליגת', 'ליגה', 'לנוער', l.level, 'ה' + l.level].includes(w) && !(l.age || '').replace(/["'״׳]/g, "'").split(/\s+/).includes(w)).join(' ');
async function leagueTeams() {
  if (!S.leagueTeams) {
    try { const { data } = await sb.rpc('league_teams'); if (data?.length) S.leagueTeams = data.map((r) => ({ ...r, area: leagueArea(r) })); } catch { /* offline */ }
  }
  return S.leagueTeams || [];
}
actions.openAge = (el) => { S.ui.openAge = el.dataset.g; S.ui.openLvl = null; render(); };
actions.openLvl = (el) => { S.ui.openLvl = el.dataset.l; render(); };
/* 🎯 / 📤 on an opening: my players of that age group, the ones that fit the position first; then the usual
   profile screen, whose "שליחה" goes to the opening's contact and is written down on the opening */
actions.openSendTo = (el) => {
  const o = S.openings.find((x) => x.id === +el.dataset.id); if (!o) return;
  S.ui.sendTo = { pid: +el.dataset.pid, opening: o.id, name: o.contact_name || '', phone: o.contact_phone || '', at: Date.now() };
  document.querySelectorAll('.modal-bg').forEach((x) => x.remove());
  go(`#/share/${el.dataset.pid}`);
};
actions.openSendProfile = (el) => {
  const o = S.openings.find((x) => x.id === +el.dataset.id); if (!o) return;
  const age = S.players.filter((p) => p.kind === 'mine' && p.active !== false && (!o.age_group || p.age_group === o.age_group))
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'he'));
  const fit = age.filter((p) => openFits(o, p)), rest = age.filter((p) => !openFits(o, p));
  const sentOf = (p) => (o.opening_sends || []).find((x) => x.player_id === p.id);
  const row = (p) => { const s0 = sentOf(p); return `<button class="row" data-act="openSendTo" data-id="${o.id}" data-pid="${p.id}" style="width:100%;text-align:right;background:none;border-left:0;border-right:0;border-top:0;gap:10px"><span style="flex:1;min-width:0"><b class="ell" style="display:block">${nameAge(p)}</b><span class="muted ell" style="font-size:12px;display:block">${esc([p.position || 'עמדה לא הוזנה', p.team_name].filter(Boolean).join(' · '))}</span></span><span style="color:var(--lime);font-size:13px;flex:none">${s0 ? `✓ נשלח ${fmtDM(s0.sent_at)}` : 'שליחה ←'}</span></button>`; };
  const to = o.contact_name || o.contact_phone ? ` ל${esc(o.contact_name || o.contact_phone)}` : '';
  modal(`<div class="num" style="font-size:26px">📤 שליחת פרופיל${to}</div>
    <div class="muted" style="font-size:13px">${esc(o.club)}${openPosText(o) ? ' · ' + esc(openPosText(o)) : ''} · ${esc(o.age_group || '')}</div>
    ${age.length ? `<div style="font-weight:700;font-size:14px">🎯 מתאימים לדרוש${fit.length ? '' : ': אין'}</div>
      ${fit.length ? `<div class="card" style="overflow:hidden">${fit.map(row).join('')}</div>` : ''}
      ${rest.length ? `<details ${fit.length ? '' : 'open'}><summary class="muted" style="cursor:pointer;font-size:13.5px;padding:4px 0">עוד שחקנים שלך ב${esc(o.age_group || '')} · ${rest.length}</summary><div class="card" style="overflow:hidden;margin-top:6px">${rest.map(row).join('')}</div></details>` : ''}`
    : `<div class="muted" style="font-size:14px">אין לך שחקנים ב${esc(o.age_group || 'שנתון הזה')}.</div>`}
    <button class="btn2" data-close>ביטול</button>`);
};
actions.delOpening = async (el) => {
  const o = S.openings.find((x) => x.id === +el.dataset.id); if (!o) return;
  if (!confirm(`למחוק את הדרוש של ${o.club}${o.role ? ' (' + o.role + ')' : ''}?`)) return;
  const { error } = await sb.from('openings').delete().eq('id', o.id);
  if (error) { alert('המחיקה נכשלה'); return; }
  await loadCore(); render();
};
actions.editOpening = async (el) => {
  const o = S.openings.find((x) => x.id === +el.dataset.id) || (el.dataset.age ? { age_group: el.dataset.age, league_level: el.dataset.lvl } : {});
  const LT = await leagueTeams();
  const opt = (list, cur) => list.map((x) => `<option ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('');
  const OTHER = '__other';
  const m = modal(`<div class="num" style="font-size:28px">${o.id ? 'עריכת דרוש' : 'דרוש חדש'}</div>
    <label class="lbl">שנתון<select class="field" name="age_group">${opt(OPEN_ORDER, o.age_group || "נערים ב'")}</select></label>
    <label class="lbl">ליגה<select class="field" name="league_level"></select></label>
    <label class="lbl" id="op-area-l">אזור<select class="field" name="league_area"></select></label>
    <label class="lbl">מועדון<select class="field" id="op-club"></select><input class="field" id="op-club-t" style="margin-top:6px" placeholder="שם המועדון" value="${esc(o.club || '')}"></label>
    <div class="lbl">עמדה דרושה (אפשר לסמן כמה)${posPicker('op', o.positions?.length ? o.positions : posSelected(o.role))}</div>
    <label class="lbl">הערות הדורש<textarea class="field" name="notes" rows="3" style="height:auto;padding-top:10px" placeholder="למשל: צריך שחקן גבוה, מיידי, רגל שמאל…">${esc(o.notes || '')}</textarea></label>
    <label class="lbl">איש קשר${S.contacts.length ? `<select class="field" id="opc" style="margin-bottom:6px"><option value="">בחירה מאנשי הקשר שלי…</option><option value="new">➕ מישהו אחר (לא מאנשי הקשר)</option>${S.contacts.map((c) => `<option value="${c.id}">${esc(c.name)}${c.role ? ` (${esc(c.role)})` : ''}${c.club ? ' · ' + esc(c.club) : ''}${c.age_group ? ' · ' + esc(c.age_group) : ''}</option>`).join('')}</select>` : ''}<input class="field" name="contact_name" value="${esc(o.contact_name || '')}" placeholder="שם איש הקשר"></label>
    <label class="lbl">טלפון<input class="field" name="contact_phone" type="tel" dir="ltr" value="${esc(o.contact_phone || '')}" placeholder="05X-XXXXXXX"></label>
    <label id="op-savec" style="display:none;align-items:center;gap:8px;font-size:14px"><input type="checkbox" id="op-savec-cb" style="width:18px;height:18px"> להוסיף אותו גם לאנשי הקשר שלי</label>
    <button class="btn" data-save>שמירה</button>
    ${o.id ? '<button class="btn2" data-del style="color:#E5484D">מחיקה</button>' : ''}`);
  const $ = (q) => m.querySelector(q);
  const ageS = $('[name=age_group]'), lvlS = $('[name=league_level]'), areaS = $('[name=league_area]'), clubS = $('#op-club'), clubT = $('#op-club-t');
  let cur = { level: o.league_level, area: o.league_area, club: o.club };
  const fill = () => {
    const rows = LT.filter((r) => r.age === ageS.value);
    const lvls = [...new Set(rows.map((r) => r.level))].sort((x, y) => lvlIdx(x) - lvlIdx(y));
    const levels = lvls.length ? [...lvls, 'אחר'] : LEVELS;
    if (!levels.includes(cur.level)) cur.level = levels.includes('לאומית') ? 'לאומית' : levels[0];
    lvlS.innerHTML = opt(levels, cur.level);
    const inLvl = rows.filter((r) => r.level === cur.level);
    const areas = [...new Set(inLvl.map((r) => r.area))].sort((x, y) => x.localeCompare(y, 'he'));
    const multi = areas.length > 1;
    $('#op-area-l').style.display = multi ? '' : 'none';
    if (!areas.includes(cur.area)) cur.area = multi ? '' : (areas[0] || '');
    areaS.innerHTML = multi ? `<option value="" ${cur.area ? '' : 'selected'}>בחירת אזור…</option>` + opt(areas, cur.area) : (areas[0] ? opt(areas, cur.area) : '<option value=""></option>');
    const teams = [...new Set(inLvl.filter((r) => r.area === cur.area).map((r) => r.team))].sort((x, y) => x.localeCompare(y, 'he'));
    if (multi && !cur.area) {  /* the club list opens once the area is chosen */
      clubS.style.display = ''; clubS.disabled = true; clubS.innerHTML = '<option>קודם בוחרים אזור</option>'; clubT.style.display = 'none'; return;
    }
    clubS.disabled = false;
    if (!teams.length) {  /* no list for this choice: type the club */
      clubS.style.display = 'none'; clubT.style.display = ''; return;
    }
    const known = teams.includes(cur.club);
    clubS.style.display = '';
    clubS.innerHTML = `<option value="" ${cur.club ? '' : 'selected'}>בחירת מועדון…</option>` + opt(teams, cur.club)
      + `<option value="${OTHER}" ${cur.club && !known ? 'selected' : ''}>אחר (הקלדה)</option>`;
    clubT.style.display = cur.club && !known ? '' : 'none';
  };
  ageS.onchange = () => { cur.area = ''; cur.club = ''; clubT.value = ''; fill(); };
  lvlS.onchange = () => { cur.level = lvlS.value; cur.area = ''; cur.club = ''; clubT.value = ''; fill(); };
  areaS.onchange = () => { cur.area = areaS.value; cur.club = ''; clubT.value = ''; fill(); };
  clubS.onchange = () => {
    if (clubS.value === OTHER) { cur.club = clubT.value || ' '; clubT.style.display = ''; clubT.focus(); }
    else { cur.club = clubS.value; clubT.value = clubS.value; clubT.style.display = 'none'; }
  };
  fill();
  const pick = $('#opc');
  wirePosPickers(m);
  const cName = $('[name=contact_name]'), cPhone = $('[name=contact_phone]'), saveC = $('#op-savec');
  /* someone who is not in my contacts: offer to keep him there too */
  const known = () => { const n = cName.value.trim(), ph = (cPhone.value || '').replace(/\D/g, '');
    return S.contacts.some((c) => (n && c.name === n) || (ph.length >= 9 && (c.phone || '').replace(/\D/g, '').endsWith(ph.slice(-9)))); };
  const showSave = () => { saveC.style.display = cName.value.trim() && !known() ? 'flex' : 'none'; };
  cName.oninput = showSave; cPhone.oninput = showSave; showSave();
  if (pick) pick.onchange = () => {
    if (pick.value === 'new') { cName.value = ''; cPhone.value = ''; cName.focus(); showSave(); return; }
    const c = S.contacts.find((x) => x.id === +pick.value); if (c) { cName.value = c.name || ''; cPhone.value = c.phone || ''; if (!clubT.value.trim() && clubT.style.display !== 'none') clubT.value = c.club || ''; } showSave(); };
  $('[data-save]').onclick = async () => {
    const v = Object.fromEntries([...m.querySelectorAll('[name]')].map((i) => [i.name, i.value.trim() || null]));
    v.club = (clubS.style.display !== 'none' && !clubS.disabled && clubS.value && clubS.value !== OTHER ? clubS.value : clubT.value).trim() || null;
    v.positions = posPicked(m, 'op');
    v.role = (v.positions.length === OPEN_POS.length ? 'כל התפקידים' : v.positions.join(' / ')) || null;
    v.league_id = (LT.find((r) => r.age === v.age_group && r.level === v.league_level && r.team === v.club) || {}).league_id || null;
    if ($('#op-area-l').style.display === 'none' && !LT.some((r) => r.age === v.age_group && r.level === v.league_level)) v.league_area = null;
    if (!v.club) { alert('צריך לבחור מועדון'); return; }
    if (v.contact_phone) v.contact_phone = localPhone(v.contact_phone);
    const r = o.id ? await sb.from('openings').update(v).eq('id', o.id) : await sb.from('openings').insert(v);
    if (r.error) { alert('שמירה נכשלה'); return; }
    if (saveC.style.display !== 'none' && $('#op-savec-cb').checked && v.contact_name)
      await sb.from('network_contacts').insert({ name: v.contact_name, phone: v.contact_phone, club: v.club, age_group: v.age_group, league_auto: true });
    m.remove(); await loadCore(); render();
    if (await ensureCrest(v.club)) render();
  };
  const d = $('[data-del]');
  if (d) d.onclick = async () => { if (!confirm('למחוק את הדרוש?')) return; await sb.from('openings').delete().eq('id', o.id); m.remove(); await loadCore(); render(); };
};

route(/^\/schedule(?:\?aud=(\w+))?$/, (m) => {
  const aud = m[1] || S.ui.aud || 'mine'; S.ui.aud = aud;
  if (aud === 'my') return myScheduleView();
  if (aud === 'today') return todayScheduleView();
  const today = todayIso();
  const ps = S.players.filter((p) => p.kind === aud);
  // the round of the coming weekend: Friday–Sunday (a Sunday game belongs to the same round; midweek games are not shown here)
  const d = new Date(today + 'T12:00:00'); const dow = d.getDay();
  const fri = new Date(d); fri.setDate(d.getDate() + (dow === 0 ? -2 : dow === 6 ? -1 : 5 - dow));
  const sun = new Date(fri); sun.setDate(fri.getDate() + 2);
  const iso = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  const weekend = [];
  for (const p of ps) for (const g of teamGames(p)) if (g.game_date >= iso(fri) && g.game_date <= iso(sun)) weekend.push({ p, g });
  weekend.sort((a, b) => (a.g.game_date + (a.g.kickoff_time || '')).localeCompare(b.g.game_date + (b.g.kickoff_time || '')));
  // "no game" = no game at all in this week's round (Monday–Sunday; a Sunday game belongs with Friday/Saturday)
  const mon = new Date(fri); mon.setDate(fri.getDate() - 4);
  const noGame = ps.filter((p) => !isLoadingPlayer(p) && !teamGames(p).some((g) => g.game_date >= iso(mon) && g.game_date <= iso(sun)));
  // midweek games from today until the weekend (e.g. a Wednesday game), shown separately above the weekend round
  const midweek = [];
  for (const p of ps) for (const g of teamGames(p)) if (g.game_date >= today && g.game_date < iso(fri) && g.status !== 'final') midweek.push({ p, g });
  midweek.sort((a, b) => (a.g.game_date + (a.g.kickoff_time || '')).localeCompare(b.g.game_date + (b.g.kickoff_time || '')));
  const byMid = [];
  for (const x of midweek) { const e = byMid.find((y) => y.g.id === x.g.id || sameGame(y.g, x.g)); if (e) e.ps.push(x.p); else byMid.push({ g: x.g, ps: [x.p] }); }
  // one line per game, even when several of our players play in it (also on opposite sides)
  const byGame = [];
  for (const x of weekend) { const e = byGame.find((y) => y.g.id === x.g.id || sameGame(y.g, x.g)); if (e) e.ps.push(x.p); else byGame.push({ g: x.g, ps: [x.p] }); }
  const row = ({ g, ps: gps }) => { const p = gps[0]; const v = perspective(p, g); const fin = g.status === 'final' && g.home_score != null;
    const names = namesAge(gps, g);
    return `<button class="row" data-act="game" data-p="${p.id}" data-g="${g.id}" style="width:100%;text-align:right;background:none;border-left:0;border-right:0;border-top:0">
      ${dateCol(g)}
      <div style="flex:1;min-width:0"><div style="font-size:14px;font-weight:800;line-height:1.35;overflow-wrap:anywhere">${esc(g.home_team)} – ${esc(g.away_team)}</div>
      <div class="schpl">${names}</div>
      <div class="muted ell" style="font-size:11px">${g.competition === 'cup' ? 'גביע' : 'ליגה'}</div>
      <div class="vrow">${venueLine(g.venue)}</div></div>
      ${fin ? `<span class="pill ${v.res}" style="flex-shrink:0">${v.ours}:${v.theirs}</span>` : `<span class="addbtn ${S.myGames.has(g.id) ? 'on' : ''}" data-act="myToggle" data-g="${g.id}" role="button" aria-label="הוספה ללוח המשחקים שלי">${S.myGames.has(g.id) ? '✓' : '+'}</span>`}</button>`; };
  shell('לוח משחקים', `<div class="stack">
    ${scheduleSeg(aud)}
    ${byMid.length ? `${schedHead('📅', 'אמצע השבוע', `עד יום ${dayName(byMid[byMid.length - 1].g.game_date)} · ${fmtDate(byMid[byMid.length - 1].g.game_date)}`, byMid.length)}<div class="card" style="overflow:hidden">${byMid.map(row).join('')}</div>` : ''}
    ${(() => { if (!weekend.length) return schedHead('⚽', 'מחזור סוף השבוע', '', 0); const f = weekend[0].g.game_date, l = weekend[weekend.length - 1].g.game_date;
      return schedHead('⚽', 'מחזור סוף השבוע', f === l ? `יום ${dayName(f)} · ${fmtDate(f)}` : `יום ${dayName(f)} ${fmtDate(f)} – יום ${dayName(l)} ${fmtDate(l)}`, byGame.length); })()}
    ${byGame.length ? `<div class="card" style="overflow:hidden">${byGame.map(row).join('')}</div>` : ''}
    ${noGame.length && ps.length ? `<div style="font-size:13px;font-weight:700;color:#F5C542;background:rgba(245,197,66,.10);border:1px solid rgba(245,197,66,.35);border-radius:14px;padding:10px 12px;line-height:1.5">אין משחק במחזור השבוע: ${namesAge(noGame)}</div>` : ''}
    <div class="muted" style="font-size:12px">משחקים עתידיים נוספים מופיעים בפרופיל של כל שחקן</div>
  </div>`, { tab: 'schedule', src: true });
});

// ---------------------------------------------------------------- reading documents on the phone (free, private)
// photos of documents → OCR (Hebrew + English), Word files → text. PDFs are read on the server.
const loadScript = (src) => new Promise((ok, bad) => { if (document.querySelector(`script[src="${src}"]`)) return ok(); const el = document.createElement('script'); el.src = src; el.onload = ok; el.onerror = bad; document.head.appendChild(el); });
const isWord = (f) => /\.docx$/i.test(f.name) || f.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
async function readDocText(file, onStatus) {
  S.docReadError = null;   // why a file could not be read – shown to the agent instead of a vague "failed"
  try {
    if (isWord(file)) {
      onStatus && onStatus('קורא את קובץ ה-Word…');
      await loadScript('https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js');
      const r = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
      return (r.value || '').trim();
    }
    if (/\.(doc|pages|odt|rtf)$/i.test(file.name || '')) { S.docReadError = 'הקובץ בפורמט ישן או לא נתמך. שמור אותו כ-PDF (או צלם אותו) ונסה שוב.'; return null; }
    if (file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name || '')) {
      onStatus && onStatus('קורא את הטקסט מהתמונה… (עד דקה)');
      let bmp;
      try { bmp = await createImageBitmap(file); } catch { S.docReadError = 'לא הצלחתי לפתוח את התמונה. צלם שוב (או שמור כ-JPG) ונסה שוב.'; return null; }
      // a phone photo can be huge: at most 3000 px on the long side (enough for reading, and the phone doesn't run out of memory)
      const k = Math.min(1, 3000 / Math.max(bmp.width, bmp.height));
      const cv = document.createElement('canvas'); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
      cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
      await loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js');
      const worker = await window.Tesseract.createWorker('heb+eng');
      try { return await ocrBest(worker, cv, (a) => onStatus && onStatus(`קורא את הטקסט מהתמונה… (מסובב ${a}°)`)); }
      finally { await worker.terminate(); cv.width = cv.height = 0; }
    }
    if (isPdf(file)) return await readPdfText(file, onStatus);
    S.docReadError = 'סוג הקובץ לא נתמך. אפשר PDF, Word (docx) או תמונה.';
  } catch (e) {
    console.error('readDocText', e);
    const msg = String(e?.name || '') + ' ' + String(e?.message || '');
    S.docReadError = /Password/i.test(msg) ? 'הקובץ מוגן בסיסמה. פתח אותו, שמור עותק בלי סיסמה (או צלם אותו) ונסה שוב.'
      : /Invalid PDF|corrupt|structure/i.test(msg) ? 'הקובץ פגום ולא נפתח. נסה לשמור אותו מחדש כ-PDF או לצלם אותו.'
      : !navigator.onLine ? 'אין חיבור לאינטרנט – הקריאה צריכה חיבור. נסה שוב כשהחיבור יחזור.'
      : 'לא הצלחתי לקרוא את הקובץ. נסה שוב, או צלם את העמודים ושלח כתמונות.';
  }
  return null;
}
async function ocrBest(worker, canvas, onRotate) {
  let best = await worker.recognize(canvas);
  if ((best.data?.confidence || 0) >= 70) return (best.data.text || '').trim();
  for (const angle of [90, 270, 180]) {
    onRotate && onRotate(angle);
    const rc = document.createElement('canvas');
    const side = angle !== 180;
    rc.width = side ? canvas.height : canvas.width; rc.height = side ? canvas.width : canvas.height;
    const ctx = rc.getContext('2d');
    ctx.translate(rc.width / 2, rc.height / 2); ctx.rotate(angle * Math.PI / 180);
    ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
    const r = await worker.recognize(rc);
    rc.width = rc.height = 0;
    if ((r.data?.confidence || 0) > (best.data?.confidence || 0)) best = r;
    if ((best.data?.confidence || 0) >= 70) break;
  }
  return (best.data?.text || '').trim();
}
// a photo made smaller for sending (JPEG, at most 2000 px): keeps it under the size the server accepts
async function shrinkImage(f) {
  try {
    if (f.size < 1_500_000 && /^image\/(jpeg|png|webp)$/.test(f.type)) return f;
    const bmp = await createImageBitmap(f), k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas'); cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
    cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
    const b = await new Promise((ok) => cv.toBlob(ok, 'image/jpeg', 0.85)); cv.width = cv.height = 0;
    return b ? new File([b], (f.name || 'photo').replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : f;
  } catch { return f; }
}
const fileB64 = (f) => new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] || ''); r.onerror = () => ok(''); r.readAsDataURL(f); });
const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
// PDF: the typed text if there is one; a scanned PDF (pages are pictures) is read page by page with OCR
async function readPdfText(file, onStatus) {
  const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/';
  await loadScript(PDFJS + 'pdf.min.js');
  const lib = window.pdfjsLib;
  lib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js';
  const pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const pages = Math.min(pdf.numPages, 20);
  // the typed text of a page, line by line (by the position of the words, so a line stays a line)
  const typedPage = async (page) => {
    const tc = await page.getTextContent();
    let out = '', lastY = null;
    for (const it of tc.items) {
      const y = it.transform ? Math.round(it.transform[5]) : null;
      if (lastY != null && y != null && Math.abs(y - lastY) > 3) out += '\n';
      else if (out && !out.endsWith(' ') && !out.endsWith('\n')) out += ' ';
      out += it.str; if (it.hasEOL) out += '\n';
      lastY = y;
    }
    return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  };
  // a text layer that is gibberish (broken fonts) is not text: that page is read from its picture
  const readable = (t) => { const c = t.replace(/\s+/g, ''); if (c.length < 80) return false;
    const good = (c.match(/[\u05D0-\u05EA\u0600-\u06FFA-Za-z0-9.,:;'"()\/\-%₪]/g) || []).length; return good / c.length > 0.75; };
  const typed = [];
  for (let i = 1; i <= pages; i++) typed.push(await typedPage(await pdf.getPage(i)));
  const need = typed.map((t, i) => (readable(t) ? null : i + 1)).filter(Boolean);
  let worker = null;
  try {
    if (need.length) {
      await loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js');
      worker = await window.Tesseract.createWorker('heb+eng');
      for (const [n, i] of need.entries()) {
        onStatus && onStatus(`קורא עמוד סרוק… ${n + 1} מתוך ${need.length}`);
        const page = await pdf.getPage(i);
        const vp0 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: Math.min(2.5, 2400 / Math.max(vp0.width, vp0.height)) });   // sharp enough, not too big for the phone
        const cv = document.createElement('canvas'); cv.width = vp.width; cv.height = vp.height;
        await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
        const t = await ocrBest(worker, cv, (a) => onStatus && onStatus(`קורא עמוד סרוק… ${n + 1} מתוך ${need.length} (מסובב ${a}°)`));
        if (t.replace(/\s+/g, '').length > typed[i - 1].replace(/\s+/g, '').length / 2) typed[i - 1] = t;
        cv.width = cv.height = 0;   // free the memory on the phone
      }
    }
  } finally { if (worker) await worker.terminate(); }
  let out = typed.map((t, i) => `--- עמוד ${i + 1} ---\n${t}`).join('\n');
  if (pdf.numPages > pages) out += `\n(נקראו ${pages} העמודים הראשונים מתוך ${pdf.numPages})`;
  return out.trim();
}

// ---------------------------------------------------------------- in-app assistant (bot)
const CHAT_KEY = 'sf-chat-v1';
// the conversation lives only while the app is open: closing the app starts a fresh chat
try { localStorage.removeItem(CHAT_KEY); } catch { /* storage unavailable */ }
function chatSave() { /* not persisted on purpose */ }
S.chat = []; S.chatFiles = [];

// ---------------------------------------------------------------- automatic update
// An app opened from the home screen can stay in memory for days. When it comes back to the foreground (and every
// 15 minutes) it checks whether a new version was published, and reloads itself - unless the user is typing.
async function appVersion() {
  try {
    const r = await fetch('/app.js', { method: 'HEAD', cache: 'no-store' });
    return r.headers.get('etag') || r.headers.get('last-modified') || null;
  } catch { return null; }
}
async function watchForUpdates() {
  const first = await appVersion(); if (!first) return;
  const check = async () => {
    const now = await appVersion();
    if (!now || now === first) return;
    const typing = document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    if (typing || document.querySelector('.modal-bg, .consent-bg')) return;   // try again next time
    toast('גרסה חדשה – מתעדכן…');
    setTimeout(() => location.reload(), 700);
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
  setInterval(() => { if (document.visibilityState === 'visible') check(); }, 15 * 60 * 1000);
}

// ---------------------------------------------------------------- assistant disclaimer
// Before using the regulations assistant the user must confirm this notice once (per wording version). The confirmation is
// kept in assistant_consents (who, which version, when). Changing the wording = new version = asked again.
const CONSENT_VERSION = '2026-12-03b';
async function assistantGate() {
  if (S.consentOk === CONSENT_VERSION) return;
  if (document.querySelector('.consent-bg')) return;
  const { data: { user } } = await sb.auth.getUser();
  const { data } = await sb.from('assistant_consents').select('id').eq('user_id', user?.id).eq('version', CONSENT_VERSION).limit(1);
  if (data && data.length) { S.consentOk = CONSENT_VERSION; return; }
  const bg = document.createElement('div'); bg.className = 'consent-bg';
  bg.innerHTML = `<div class="consent" role="dialog" aria-modal="true" aria-labelledby="cTitle">
    <div id="cTitle" class="consent-title"><span class="consent-ic">❗</span>הודעה חשובה</div>
    <div class="consent-text">
      <p>עוזר התקנונים נועד לעזור לך להתמצא בתקנוני ההתאחדות ולהפנות אותך לסעיפים הרלוונטיים.</p>
      <p>התשובות הן בגדר <b>הכוונה והמלצה כללית בלבד</b>, ואינן מהוות ייעוץ משפטי או תחליף לבדיקה מול הנוסח הרשמי של התקנון או מול עורך דין. כמו כל כלי מבוסס בינה מלאכותית, העוזר עלול לטעות – לכן בכל תשובה יש קישור לסעיף עצמו.</p>
      <p>השימוש בעוזר ובתשובותיו הוא באחריות המשתמש, ומפעילי האפליקציה אינם אחראים להחלטות שיתקבלו על סמכן.</p>
    </div>
    <label class="consent-check"><input type="checkbox" id="cAgree"><span>קראתי, הפנמתי, אני מבין ומסכים</span></label>
    <button class="btn" id="cGo" disabled>המשך</button>
    <button class="btn2" id="cBack">חזרה</button>
  </div>`;
  document.body.appendChild(bg);
  const chk = bg.querySelector('#cAgree'), go_ = bg.querySelector('#cGo');
  chk.onchange = () => { go_.disabled = !chk.checked; };
  bg.querySelector('#cBack').onclick = () => { bg.remove(); history.length > 1 ? history.back() : go('#/'); };
  return new Promise((resolve) => {
    go_.onclick = async () => {
      if (!chk.checked) return;
      go_.disabled = true;
      const { error } = await sb.from('assistant_consents').insert({ version: CONSENT_VERSION, user_agent: navigator.userAgent.slice(0, 200) });
      if (error) { go_.disabled = false; return toast('השמירה נכשלה, נסה שוב'); }
      S.consentOk = CONSENT_VERSION; bg.remove(); resolve();
    };
  });
}
// the same kind of notice before the training-compensation calculator (its own wording version)
const COMP_CONSENT_VERSION = 'comp-2026-12-08';
async function compGate() {
  if (S.compConsentOk === COMP_CONSENT_VERSION) return true;
  document.querySelector('.consent-bg')?.remove();
  const { data: { user } } = await sb.auth.getUser();
  const { data } = await sb.from('assistant_consents').select('id').eq('user_id', user?.id).eq('version', COMP_CONSENT_VERSION).limit(1);
  if (data && data.length) { S.compConsentOk = COMP_CONSENT_VERSION; return true; }
  const bg = document.createElement('div'); bg.className = 'consent-bg';
  bg.innerHTML = `<div class="consent" role="dialog" aria-modal="true" aria-labelledby="ccTitle">
    <div id="ccTitle" class="consent-title"><span class="consent-ic">❗</span>הודעה חשובה – מחשבון דמי השבחה</div>
    <div class="consent-text">
      <p>המחשבון הוא <b>כלי עזר בלבד</b>, המציג הערכה של הפיצוי בגין קידום ואימון של שחקן קטין ("דמי השבחה") לפי פרק 4 והתוספת השנייה לתקנון מעמד והעברות שחקנים קטינים של ההתאחדות לכדורגל בישראל, כנוסחם באפליקציה.</p>
      <p>התוצאה מבוססת על נתונים שהוזנו על ידי המשתמש או נאספו מאתר ההתאחדות – כגון תקופות רישום, דקות משחק וקטגוריות קבוצות – שעשויים להיות חלקיים, לא מדויקים או לא עדכניים. הסכומים אינם כוללים את עדכון המדד השנתי ואת נסיבות המקרה הספציפי.</p>
      <p>החישוב <b>אינו מהווה ייעוץ משפטי, חוות דעת או התחייבות לסכום כלשהו</b>, ואין להסתמך עליו כתחליף לבדיקה מול הנוסח הרשמי של התקנון, מול ההתאחדות או מול עורך דין.</p>
      <p><b>הקביעה המחייבת</b> לעניין הזכאות לפיצוי ולגובהו היא של ההתאחדות לכדורגל בישראל ומוסדותיה בלבד, על פי הרישומים שלה.</p>
      <p>המחשבון ותוצאותיו ניתנים "כמות שהם" (AS IS). מפעילי האפליקציה לא יישאו באחריות לכל נזק, הפסד או הוצאה, ישירים או עקיפים, הנובעים מהשימוש במחשבון או מהסתמכות על תוצאותיו.</p>
    </div>
    <label class="consent-check"><input type="checkbox" id="ccAgree"><span>קראתי והבנתי, ואני מסכים שהשימוש במחשבון ובתוצאותיו הוא באחריותי בלבד</span></label>
    <button class="btn" id="ccGo" disabled>המשך</button>
    <button class="btn2" id="ccBack">חזרה</button>
  </div>`;
  document.body.appendChild(bg);
  const chk = bg.querySelector('#ccAgree'), go_ = bg.querySelector('#ccGo');
  chk.onchange = () => { go_.disabled = !chk.checked; };
  return new Promise((resolve) => {
    bg.querySelector('#ccBack').onclick = () => { bg.remove(); resolve(false); history.length > 1 ? history.back() : go('#/'); };
    go_.onclick = async () => {
      if (!chk.checked) return;
      go_.disabled = true;
      const { error } = await sb.from('assistant_consents').insert({ version: COMP_CONSENT_VERSION, user_agent: navigator.userAgent.slice(0, 200) });
      if (error) { go_.disabled = false; return toast('השמירה נכשלה, נסה שוב'); }
      S.compConsentOk = COMP_CONSENT_VERSION; bg.remove(); resolve(true);
    };
  });
}
// leaving the assistant page (back / another tab) removes a notice that is still open
window.addEventListener('hashchange', () => { if (!/^#\/(regsbot|comp)|^#\/player\/\d+\/comp/.test(location.hash)) document.querySelector('.consent-bg')?.remove(); });

route(/^\/bot$/, () => {
  const bubbles = S.chat.map((m) => `<div class="bubble ${m.role === 'user' ? 'me' : 'bot'}">${(m.voice ? `<div class="vmsg">🎤 הודעה קולית${S.voiceUrls?.has(m.voice) ? `<audio controls preload="metadata" src="${esc(m.voice)}"></audio>` : ''}</div>` : esc(m.text))}${m.atts?.length ? `<div class="att">📎 ${m.atts.map(esc).join(', ')}</div>` : ''}${m.contract ? `<div style="margin-top:8px"><button class="btn" style="height:38px;font-size:13px" data-act="botContract" data-i="${S.chat.indexOf(m)}">פתיחת טופס החוזה לאישור</button></div>` : ''}</div>`).join('');
  shell('עוזר', `<div class="chat" id="chat">
    ${S.chat.length ? '' : '<div class="bubble bot">היי סוכן יקר 👋 במה אני יכול לעזור לך היום? 😊</div>'}
    ${bubbles}
    ${S.chatBusy ? `<div class="bubble bot muted">${esc(S.chatStatus || 'חושב…')}</div>` : ''}
    ${S.chat.length ? '<button class="btn2" style="align-self:center;height:34px;font-size:12px;padding:0 14px" data-act="botClear">שיחה חדשה</button>' : ''}
  </div>
  <div class="composer">
    ${S.chatFiles.length ? `<div class="files">${S.chatFiles.map((f, i) => `<span class="chip on" data-act="botRm" data-i="${i}">📎 ${esc(f.name)} ✕</span>`).join('')}</div>` : ''}
    <div class="rowc">
      <label class="ic" aria-label="צירוף קובץ">${ICON.clip}<input type="file" id="botfile" multiple accept="image/*,video/*,.pdf,.docx" style="display:none"></label>
      <textarea id="botin" rows="1" placeholder="מה לעדכן?">${esc(S.chatDraft || '')}</textarea>
      <button class="ic mic" data-act="voiceIn" data-target="botin" aria-label="הקלטה" title="הקלטה">${ICON.mic}</button>
      <button class="ic send" data-act="botSend" aria-label="שליחה" ${S.chatBusy ? 'disabled' : ''}>${ICON.send}</button>
    </div>
  </div>`, { tab: 'bot', back: true });
  const ta = document.getElementById('botin');
  ta.oninput = () => { S.chatDraft = ta.value; ta.style.height = 'auto'; ta.style.height = Math.min(120, ta.scrollHeight) + 'px'; };
  document.getElementById('botfile').onchange = (e) => { S.chatFiles.push(...e.target.files); render(); };
  window.scrollTo(0, document.body.scrollHeight);
});
// anything the agent asked the assistant to delete is confirmed in a window first
function confirmWin(title, html, yes, run) {
  const m = modal(`<div class="num" style="font-size:26px">${title}</div>
    <div class="card" style="padding:12px 14px;font-size:14px;line-height:1.5">${html}</div>
    <button class="btn" data-yes style="background:var(--red);color:#fff">${yes}</button><button class="btn2" data-close>ביטול</button>`);
  m.querySelector('[data-yes]').onclick = async (ev) => {
    ev.target.disabled = true;
    const msg = await run().catch(() => null);
    if (!msg) { ev.target.disabled = false; return toast('הפעולה נכשלה'); }
    m.remove(); S.chat.push({ role: 'assistant', text: msg }); chatSave(); toast(msg); await loadCore(); render();
  };
  m.querySelector('[data-close]').addEventListener('click', () => { S.chat.push({ role: 'assistant', text: 'בוטל – לא שיניתי כלום.' }); render(); });
}
function confirmDelete(d) {
  const ids = d.ids || [d.id];
  confirmWin('מחיקה', `למחוק את <b>${esc(d.label)}</b>?<br><span class="muted" style="font-size:12px">אי אפשר לשחזר אחרי המחיקה.</span>`, 'כן, למחוק', async () => {
    const { data: rows } = d.bucket ? await sb.from(d.table).select('file_path').in('id', ids) : { data: null };
    const { error } = await sb.from(d.table).delete().in('id', ids);
    if (error) return null;
    const files = (rows || []).map((x) => x.file_path).filter(Boolean); if (files.length) await sb.storage.from(d.bucket).remove(files);
    if (d.table === 'contracts' && d.contract_type === 'loan') await sb.from('players').update({ loan_until: null }).eq('id', d.player_id);
    return `${ids.length > 1 ? 'נמחקו' : 'נמחק'}: ${d.label}.`;
  });
}
function confirmMove(d) {
  confirmWin('העברת חוזה', `${esc(d.label)}<br><span class="muted" style="font-size:12px">החוזה שכבר נמצא ביעד יימחק ואי אפשר לשחזר אותו.</span>`, 'כן, להעביר ולהחליף', async () => {
    const { data: old } = await sb.from('contracts').select('id,file_path').in('id', d.delete_ids);
    const del = await sb.from('contracts').delete().in('id', d.delete_ids);
    if (del.error) return null;
    const files = (old || []).map((x) => x.file_path).filter(Boolean); if (files.length) await sb.storage.from('contracts').remove(files);
    const { error } = await sb.from('contracts').update({ contract_type: d.to_type, player_id: d.to_player_id, updated_at: new Date().toISOString() }).eq('id', d.id);
    return error ? null : `הועבר: ${d.label}.`;
  });
}
actions.botRm = (el) => { S.chatFiles.splice(+el.dataset.i, 1); render(); };
actions.botClear = () => { S.chat = []; S.chatKeep = null; S.chatMedia = null; chatSave(); render(); };
actions.botContract = (el) => {
  const m = S.chat[+el.dataset.i]; const f = m.contract;
  const { player_id, contract_type, ...rest } = f;
  actions.editContract({ dataset: { p: String(player_id), t: contract_type }, prefill: rest });
};
actions.botSend = async () => {
  const text = (S.chatDraft || '').trim(); const files = S.chatFiles.slice();
  if (!text && !files.length) return;
  S.chatBusy = true; S.chatDraft = ''; S.chatFiles = [];
  S.chat.push({ role: 'user', text: text || '(קובץ מצורף)', atts: files.map((f) => f.name), ...(S.pendingVoice ? { voice: S.pendingVoice } : {}) }); chatSave(); render();
  // photos / videos for a player: the same window as on the player's page (several files, and "from a specific game?")
  const media = files.length ? files : (S.chatMedia || []);
  const found = media.length ? findPlayers(text) : [];
  if (!files.length && S.chatMedia && !found.length) S.chatMedia = null;   // no name in the answer: he moved on to something else
  else if (media.length && media.every(isMediaFile) && !/חוזה|הסכם|השאל/.test(text) && !NET.offline && navigator.onLine) {
    const say = (t) => { S.chat.push({ role: 'assistant', text: t }); S.chatBusy = false; chatSave(); if ((location.hash || '').startsWith('#/bot')) render(); };
    if (found.length !== 1) {
      S.chatMedia = media;
      return say(found.length > 1 ? `של מי הקבצים: ${found.slice(0, 4).map((x) => x.name).join(' / ')}? כתוב רק את השם – הקבצים כבר אצלי.`
        : 'של איזה שחקן הסרטונים / התמונות? כתוב רק את השם – הקבצים כבר אצלי.');
    }
    S.chatMedia = null;
    const p = found[0], v = media.filter(isVideoFile).length, ph = media.length - v;
    say(`פתחתי חלון לשמירת ${[v ? `${v} ${v === 1 ? 'סרטון' : 'סרטונים'}` : '', ph ? `${ph} ${ph === 1 ? 'תמונה' : 'תמונות'}` : ''].filter(Boolean).join(' ו־')} של ${p.name}. בחר שם אם זה ממשחק מסוים.`);
    const r = await mediaForm(p, media, text);
    return say(!r ? 'בוטל – לא נשמר כלום.' : r.saved ? `✅ נשמרו ${r.saved} קבצים בפרופיל של ${p.name}${r.game ? ` · ${r.game}` : ''}.${r.failed ? ` ${r.failed} לא עלו (גדולים מדי או בעיה בחיבור).` : ''}` : 'ההעלאה לא הצליחה. נסה שוב.');
  }
  if (NET.offline || !navigator.onLine) {
    // a question about data the app already holds: answered right here from the phone
    let local = null; if (!files.length) try { local = localAnswer(text); } catch (e) { console.error('local answer', e); }
    if (local) { S.chat.push({ role: 'assistant', text: local + freshNote() }); S.chatBusy = false; if ((location.hash || '').startsWith('#/bot')) render(); return; }
    const history = S.chat.slice(0, -1).slice(-12).map((m) => ({ role: m.role, text: m.text }));
    const qid = await IDB.qAdd({ type: 'bot', mode: 'chat', text, history, files, keep: S.chatKeep || null, t: Date.now() });
    S.chatKeep = null;
    S.chat.push({ role: 'assistant', text: '📴 אין לך חיבור לאינטרנט כרגע. שמרתי את הבקשה, והיא תטופל אוטומטית ברגע שהחיבור יחזור – התשובה תופיע כאן ובמרכז ההתראות.', queued: qid });
    S.chatBusy = false; offlineBar(); if ((location.hash || '').startsWith('#/bot')) render(); return;
  }
  try {
    // a file the assistant already has (it only asked which player): send it again with the answer, no re-upload / re-read
    const atts = !files.length && S.chatKeep ? S.chatKeep : [];
    S.chatKeep = null;
    for (const f of files) {
      const doc = f.type === 'application/pdf' || isWord(f);
      const bucket = doc ? 'contracts' : 'media';
      const path = `inbox/${Date.now()}-${f.name.replace(/[^\w.]+/g, '_')}`;
      const up = await sb.storage.from(bucket).upload(path, f, { contentType: f.type || 'application/octet-stream' });
      if (up.error) throw new Error('upload');
      const att = { path, bucket, name: f.name, type: f.type || 'application/octet-stream' };
      if (isWord(f) || isPdf(f) || f.type.startsWith('image/')) {
        const t = await readDocText(f, (msg) => { S.chatStatus = msg; if ((location.hash || '').startsWith('#/bot')) render(); });
        if (t) att.text = t.slice(0, 50000); else if (S.docReadError) att.read_error = S.docReadError;
        S.chatStatus = '';
      }
      atts.push(att);
    }
    const history = S.chat.slice(0, -1).slice(-12).map((m) => ({ role: m.role, text: m.text }));
    const { data, error } = await sb.functions.invoke('bot', { body: { history, text, attachments: atts } });
    if (error) throw error;
    if (data.keep_attachments) S.chatKeep = atts;
    const contract = (data.actions || []).find((a) => a.type === 'contract');
    S.pendingConfirm = (data.actions || []).find((a) => a.type === 'confirm_delete' || a.type === 'confirm_move') || null;
    S.chat.push({ role: 'assistant', text: data.reply || 'בוצע.', contract: contract ? contract.fields : undefined });
    if (data.changed) await loadCore();
  } catch (e) {
    console.error(e);
    S.chat.push({ role: 'assistant', text: e.message === 'upload' ? 'לא הצלחתי להעלות את הקובץ (גדול מדי?). נסה קובץ קטן יותר.' : 'משהו השתבש בחיבור. נסה שוב.' });
  }
  S.chatBusy = false; chatSave();
  if ((location.hash || '').startsWith('#/bot')) render();
  const last = S.chat[S.chat.length - 1]; if (last.contract) actions.botContract({ dataset: { i: String(S.chat.length - 1) } });
  if (S.pendingConfirm) { const d = S.pendingConfirm; S.pendingConfirm = null; d.type === 'confirm_move' ? confirmMove(d) : confirmDelete(d); }
};

// ---------------------------------------------------------------- the assistant without internet
// Questions about what the app already holds (players, games, next game, results, minutes, contracts, contacts,
// calendar) are answered on the phone from the stored data. Anything else waits for the connection.
const normHe = (t) => String(t || '').replace(/[׳`’']/g, "'").replace(/[״"]/g, '"').replace(/\s+/g, ' ').trim();
function findPlayers(text) {
  const t = ' ' + normHe(text) + ' ';
  const full = S.players.filter((p) => t.includes(' ' + normHe(p.name) + ' ') || t.includes(normHe(p.name)));
  if (full.length) return full;
  const words = t.split(/[\s,.?!:;()]+/).map((w) => w.replace(/^[והבלמש](?=[א-ת]{3,})/, '')).filter((w) => w.length >= 2);
  const raw = t.split(/[\s,.?!:;()]+/).filter((w) => w.length >= 2);
  return S.players.filter((p) => normHe(p.name).split(' ').some((part) => part.length >= 2 && (raw.includes(part) || words.includes(part))));
}
const gLine = (p, g) => {
  const v = perspective(p, g);
  const when = `יום ${dayName(g.game_date)} ${fmtDate(g.game_date)}${g.kickoff_time && g.kickoff_time.slice(0, 5) !== '00:00' ? ' בשעה ' + g.kickoff_time.slice(0, 5) : ' (שעה טרם נקבעה)'}`;
  return `${when} · ${v.home ? 'בבית' : 'בחוץ'} נגד ${v.opp}${g.venue ? ' · ' + venueText(g.venue) : ''}${g.competition === 'cup' ? ' · גביע' : ''}`;
};
const resLine = (p, g) => {
  const v = perspective(p, g); const gp = S.gp.find((x) => x.game_id === g.id && x.player_id === p.id);
  const r = v.ours == null ? 'בלי תוצאה באתר' : `${v.res === 'W' ? 'ניצחון' : v.res === 'L' ? 'הפסד' : 'תיקו'} ${v.ours}:${v.theirs}`;
  const extra = gp ? [gp.goals ? `${gp.goals === 1 ? 'שער' : gp.goals + ' שערים'}` : '', gp.yellow_cards ? '🟨' : '', gp.red_cards ? '🟥' : ''].filter(Boolean).join(' · ') : '';
  return `יום ${dayName(g.game_date)} ${fmtDate(g.game_date)} · נגד ${v.opp} (${v.home ? 'בית' : 'חוץ'}) · ${r} · ${minutesDesc(gp, gameLength(p)).replace(/<[^>]+>/g, '')}${extra ? ' · ' + extra : ''}`;
};
const byWhen = (a, b) => (a.game_date + (a.kickoff_time || '')).localeCompare(b.game_date + (b.kickoff_time || ''));
const nextGame = (p) => [...teamGames(p)].sort(byWhen).find((g) => g.game_date >= todayIso() && g.status !== 'final');
const lastGame = (p) => [...teamGames(p)].sort(byWhen).reverse().find((g) => g.status === 'final');
function statLine(p) {
  const st = stats(p);
  if (!st.games) return 'עוד לא שיחק העונה משחקים שהסתיימו.';
  const mins = st.noMinutes ? 'דקות משחק לא מתפרסמות בליגה הזו' : `${st.played} דקות מתוך ${st.possible} (${Math.round(st.pct || 0)}%)`;
  return `העונה: ${st.games} משחקי קבוצה · ${mins} · פתח ${st.starts} · נכנס כמחליף ${st.subs} · לא שותף ${st.unused} · שערים ${st.goals}${st.assists ? ` · בישולים ${st.assists}` : ''} · צהובים ${st.yellow} · אדומים ${st.red}`;
}
function gamesBetween(from, to, kind) {
  const out = [];
  for (const p of S.players.filter((x) => !kind || x.kind === kind)) for (const g of teamGames(p)) if (g.game_date >= from && g.game_date <= to) {
    const e = out.find((y) => y.g.id === g.id || sameGame(y.g, g)); if (e) e.ps.push(p); else out.push({ g, ps: [p] });
  }
  return out.sort((a, b) => (a.g.game_date + (a.g.kickoff_time || '')).localeCompare(b.g.game_date + (b.g.kickoff_time || '')));
}
const addDaysIso = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
// a request to do something (add, update, write, delete…) needs the server: it waits for the connection
const ACTION_RE = /(^|\s)(תוסיף|הוסף|להוסיף|תכתוב|כתוב|לכתוב|תעדכן|עדכן|לעדכן|תשנה|שנה|לשנות|תמחק|מחק|למחוק|תעביר|העבר|להעביר|תשלח|שלח|לשלוח|תרשום|רשום|לרשום|תקבע|קבע|לקבוע|תזכיר|תזכורת|תסמן|סמן|תעלה|תכין|הכן|צור|תיצור|תפתח|תנסח|נסח|תחשב החוזה|תחלץ)(\s|$)/;
function localAnswer(text) {
  const t = normHe(text);
  if (ACTION_RE.test(t)) return null;
  const kind = /במעקב/.test(t) ? 'tracked' : /שלי\b|השחקנים שלי/.test(t) ? 'mine' : null;
  const ps = findPlayers(t);
  const today = todayIso();
  const range = /מחרתיים/.test(t) ? [addDaysIso(today, 2), addDaysIso(today, 2), 'מחרתיים'] : /מחר/.test(t) ? [addDaysIso(today, 1), addDaysIso(today, 1), 'מחר'] : /היום|הערב/.test(t) ? [today, today, 'היום']
    : /סופ"?ש|סוף השבוע|סוף שבוע/.test(t) ? (() => { const d = new Date(today + 'T12:00:00').getDay(); const fri = addDaysIso(today, d === 6 ? -1 : d === 0 ? -2 : 5 - d); return [fri < today ? today : fri, addDaysIso(fri, 2), 'בסוף השבוע']; })()
    : /השבוע/.test(t) ? [today, addDaysIso(today, 6), 'בשבוע הקרוב'] : null;
  // contacts: "phone of …"
  if (/טלפון|מספר של|פלאפון|נייד|וואטסאפ|ליצור קשר/.test(t) && !ps.length) {
    const hits = (S.contacts || []).filter((c) => normHe(c.name).split(' ').some((w) => w.length >= 2 && t.includes(w)) || (c.club && t.includes(normHe(c.club))));
    if (hits.length) return hits.slice(0, 8).map((c) => `${c.name}${c.role ? ' · ' + c.role : ''}${c.club ? ' · ' + c.club : ''}: ${c.phone ? localPhone(c.phone) : 'לא הוזן מספר'}`).join('\n');
  }
  // calendar
  if (/יומן|סידור|סידורים|פגיש|אירוע/.test(t)) {
    const [a, b, label] = range || [today, addDaysIso(today, 6), 'בשבוע הקרוב'];
    const ev = (S.eventsAll || []).filter((e) => e.event_date >= a && e.event_date <= b);
    const gs = gamesBetween(a, b).filter(({ g }) => S.myGames.has(g.id));
    if (!ev.length && !gs.length) return `אין לך סידורים ביומן ${label}.`;
    return `ביומן ${label}:\n` + [...ev.map((e) => ({ d: e.event_date + (e.start_time || ''), s: `• יום ${dayName(e.event_date)} ${fmtDate(e.event_date)}${e.start_time ? ' ' + e.start_time.slice(0, 5) : ''} · ${e.title}${e.location ? ' · ' + e.location : ''}` })),
      ...gs.map(({ g, ps: gp }) => ({ d: g.game_date + (g.kickoff_time || ''), s: `• יום ${dayName(g.game_date)} ${fmtDate(g.game_date)}${g.kickoff_time ? ' ' + g.kickoff_time.slice(0, 5) : ''} · ⚽ ${g.home_team} – ${g.away_team} (${gp.map((x) => x.name).join(', ')})` }))]
      .sort((x, y) => x.d.localeCompare(y.d)).map((x) => x.s).join('\n');
  }
  // games in a period, no specific player
  if (range && !ps.length && /משחק|משחקים|משחקת|משחקות|לוח/.test(t)) {
    const [a, b, label] = range; const list = gamesBetween(a, b, kind);
    if (!list.length) return `אין משחקים ${label}${kind === 'tracked' ? ' לשחקנים במעקב' : kind === 'mine' ? ' לשחקנים שלך' : ''}.`;
    return `המשחקים ${label}:\n` + list.map(({ g, ps: gp }) => `• ${gp.map((x) => x.name).join(', ')} – ${gLine(gp[0], g)}${g.status === 'final' && g.home_score != null ? ` · ${resLine(gp[0], g).split(' · ')[2]}` : ''}`).join('\n');
  }
  if (!ps.length) {
    if (/הבא|הקרוב/.test(t) && /משחק/.test(t)) {
      const list = S.players.filter((p) => !kind || p.kind === kind).map((p) => ({ p, g: nextGame(p) })).filter((x) => x.g).sort((a, b) => (a.g.game_date + (a.g.kickoff_time || '')).localeCompare(b.g.game_date + (b.g.kickoff_time || '')));
      return list.length ? 'המשחקים הבאים:\n' + list.map(({ p, g }) => `• ${p.name}: ${gLine(p, g)}`).join('\n') : 'אין משחקים מתוכננים.';
    }
    return null;
  }
  // a first name shared by a few players: ask which one
  const exact = ps.filter((p) => t.includes(normHe(p.name)));
  const who = exact.length ? exact : ps;
  if (who.length > 4) return `למי התכוונת? ${who.map((p) => p.name).join(' / ')}`;
  const blocks = who.map((p) => {
    const head = `${p.name} (${p.kind === 'tracked' ? 'במעקב' : 'שחקן שלי'})`;
    const out = [];
    if (/חוזה|מסתיים|נגמר החוזה|עמלה|שכר|התחייבות|סעיף שחרור|השאלה/.test(t)) {
      const cs = (S.contractsAll || []).filter((c) => c.player_id === p.id);
      out.push(cs.length ? cs.map((c) => `חוזה ${c.contract_type === 'agent' ? 'עם הסוכן' : c.contract_type === 'loan' ? 'השאלה' : 'עם המועדון'}: ${c.start_date ? fmtDateFull(c.start_date) : '-'} עד ${c.end_date ? fmtDateFull(c.end_date) : '-'}${c.minutes_commitment_pct ? ` · התחייבות לדקות ${c.minutes_commitment_pct}%` : ''}${c.agent_fee ? ` · עמלה ${c.agent_fee}` : ''}${c.salary ? ` · שכר ${c.salary}` : ''}${c.release_clause ? ` · סעיף שחרור ${c.release_clause}` : ''}`).join('\n') : 'לא שמור לו חוזה באפליקציה.');
    }
    if (range && /משחק/.test(t)) { const [a, b, label] = range; const gs = teamGames(p).filter((g) => g.game_date >= a && g.game_date <= b).sort(byWhen); out.push(gs.length ? `משחקים ${label}:\n` + gs.map((g) => '• ' + (g.status === 'final' ? resLine(p, g) : gLine(p, g))).join('\n') : `אין לו משחק ${label}.`); }
    if (/הבא|הקרוב|מתי (הוא )?משחק|מתי יש|מתי המשחק/.test(t)) { const g = nextGame(p); out.push(g ? `המשחק הבא: ${gLine(p, g)}` : 'אין לו משחק מתוכנן כרגע.'); }
    if (/אחרון|תוצאה|איך נגמר|איך הסתיים|ניצח|הפסיד|תיקו/.test(t)) { const g = lastGame(p); out.push(g ? `המשחק האחרון: ${resLine(p, g)}` : 'עוד אין לו משחק שהסתיים העונה.'); }
    if (/דקות|אחוז|שער|גול|כבש|בישול|צהוב|אדום|כרטיס|סטטיסטיק|נתונים|הרכב|פתח|ספסל|מחליף/.test(t)) out.push(statLine(p));
    if (/משחקים של|כל המשחקים|לוח משחקים|המשחקים שלו/.test(t) && !range) { const gs = teamGames(p).filter((g) => g.game_date >= today && g.status !== 'final').sort(byWhen).slice(0, 5); out.push(gs.length ? 'המשחקים הקרובים:\n' + gs.map((g) => '• ' + gLine(p, g)).join('\n') : 'אין לו משחקים מתוכננים.'); }
    if (/קבוצה|ליגה|מאמן|חולצה|שנתון|נולד|לידה|גיל|עמדה|רגל|תפקיד|פרטים|מי זה/.test(t)) out.push([
      `קבוצה: ${p.team_name || '-'}`, `ליגה: ${p.league_name || '-'}`, `מאמן: ${p.coach_name || '-'}`, `מספר חולצה: ${p.shirt_number || '-'}`,
      `שנת לידה: ${p.birth_date ? fmtDateFull(p.birth_date) : p.birth_month_year || '-'}`, `עמדה: ${p.position || '-'}`, `רגל חזקה: ${p.strong_foot || '-'}`].join(' · '));
    if (!out.length) { const n = nextGame(p), l = lastGame(p); out.push(`${p.team_name || ''}${p.league_name ? ' · ' + p.league_name : ''}`, n ? `המשחק הבא: ${gLine(p, n)}` : 'אין משחק מתוכנן.', l ? `המשחק האחרון: ${resLine(p, l)}` : '', statLine(p)); }
    return `${head}\n${out.filter(Boolean).join('\n')}`;
  });
  return blocks.join('\n\n');
}
const freshNote = () => { let t = 0; try { t = +localStorage.getItem('sf-fresh') || 0; } catch { /* storage unavailable */ } return t ? `\n\n📴 אין חיבור – התשובה מהמידע השמור במכשיר (עודכן לאחרונה ב־${new Date(t).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}).` : '\n\n📴 אין חיבור – התשובה מהמידע השמור במכשיר.'; };

// a request to the assistant that was made without a connection: run it now, show the answer in the chat (if it is
// still open) and keep it in the alerts center with a push, so it is seen even if the chat was closed
async function runQueuedBot(it) {
  try {
    let body, title, url;
    if (it.mode === 'regs') { body = { mode: 'regs', text: it.text, history: it.history }; title = '📚 עוזר התקנונים ענה'; url = '/regsbot'; }
    else {
      const atts = it.keep ? [...it.keep] : [];
      for (const f of it.files || []) {
        const doc = f.type === 'application/pdf' || isWord(f);
        const bucket = doc ? 'contracts' : 'media';
        const path = `inbox/${Date.now()}-${f.name.replace(/[^\w.]+/g, '_')}`;
        const up = await sb.storage.from(bucket).upload(path, f, { contentType: f.type || 'application/octet-stream' });
        if (up.error) throw new Error('upload');
        const att = { path, bucket, name: f.name, type: f.type || 'application/octet-stream' };
        if (isWord(f) || isPdf(f) || (f.type || '').startsWith('image/')) { const t = await readDocText(f); if (t) att.text = t.slice(0, 50000); }
        atts.push(att);
      }
      body = { history: it.history, text: it.text, attachments: atts }; title = '🤖 העוזר טיפל בבקשה'; url = '/bot';
    }
    const { data, error } = await sb.functions.invoke('bot', { body });
    if (error) { if (NET.offline || !navigator.onLine) return false; throw error; }
    const answer = it.mode === 'regs' ? (data.answer || 'לא מצאתי תשובה בתקנונים.') : (data.reply || 'בוצע.');
    const chat = it.mode === 'regs' ? (S.regChat || []) : (S.chat || []);
    const i = chat.findIndex((m) => m.queued === it.id);
    const msg = it.mode === 'regs' ? { role: 'bot', text: answer, sources: data.sources || [] } : { role: 'assistant', text: answer };
    if (i >= 0) chat.splice(i + 1, 0, { ...msg, text: `✅ החיבור חזר. לגבי "${it.text.slice(0, 60)}${it.text.length > 60 ? '…' : ''}":\n\n${answer}` });
    await sb.from('notifications').insert({ kind: 'bot_reply', audience: 'mine', title, body: `שאלת בלי חיבור: "${it.text.slice(0, 80)}"\n${answer.slice(0, 400)}`, url, dedupe_key: `bot_reply:${it.t}:${it.id}`, scheduled_for: new Date().toISOString(), payload: {} });
    if (it.mode === 'regs') { if (location.hash.startsWith('#/regsbot')) drawRegChat(); } else if (location.hash.startsWith('#/bot')) render();
    return true;
  } catch (e) {
    console.error('queued bot', e);
    if (NET.offline || !navigator.onLine) return false;
    // the server answered with an error: tell the user once and drop the request
    const chat = it.mode === 'regs' ? (S.regChat || []) : (S.chat || []);
    const i = chat.findIndex((m) => m.queued === it.id);
    if (i >= 0) chat.splice(i + 1, 0, { role: it.mode === 'regs' ? 'bot' : 'assistant', text: 'החיבור חזר, אבל לא הצלחתי לטפל בבקשה ששמרתי. כדאי לשלוח אותה שוב.' });
    return true;
  }
}

// ---------------------------------------------------------------- transfer windows
// which window a league belongs to (same rules as window_category() in the database)
function windowCategory(league) {
  if (!league) return null;
  if (/ילדים|טרום/.test(league)) return 'yeladim';
  if (/נוער|נערים/.test(league)) {
    if (/נוער על|העל לנוער|נוער לאומית|לאומית לנוער/.test(league)) return 'noar_al';
    if (/נערים [אבג]'? ?על/.test(league)) return 'nearim_al';
    if (/ארצית|לאומית/.test(league)) return 'artzit';
    return 'mehozit';
  }
  if (/ליגת העל|לאומית/.test(league)) return 'premier';
  if (/ליגה א'/.test(league)) return 'liga_a';
  return null;
}
async function loadWindows() {
  if (S.windows) return S.windows;
  const [c, w] = await Promise.all([sb.from('window_categories').select('*').order('sort'), sb.from('transfer_windows').select('*').order('sort')]);
  return (S.windows = { cats: c.data || [], wins: w.data || [] });
}
const dayDiff = (iso) => Math.round((new Date(iso + 'T00:00:00') - new Date(todayIso() + 'T00:00:00')) / 864e5);
function windowState(w) {
  const t = todayIso();
  if (w.closes && w.closes < t) return { cls: 'D', txt: 'נסגר', past: true };
  if (!w.closes && w.close_note && (!w.opens || w.opens <= t)) return { cls: 'D', txt: 'נסגר', past: true };
  if (w.opens && w.opens > t) { const d = dayDiff(w.opens); return { cls: 'up', txt: `נפתח בעוד ${d === 1 ? 'יום' : d + ' ימים'}`, next: d }; }
  const d = w.closes ? dayDiff(w.closes) : null;
  return { cls: 'W', txt: d === 0 ? 'פתוח · היום האחרון' : d != null ? `פתוח · נסגר בעוד ${d === 1 ? 'יום' : d + ' ימים'}` : 'פתוח', open: true, next: d };
}
// a league "row": age group + level without the district (same rules as league_row() in the database)
function leagueRow(league) {
  if (!league) return null;
  if (/ילדים|טרום/.test(league)) { const m = league.match(/(ילדים|טרום) ?([אבג])'/); return m ? `${m[1]} ${m[2]}'` : league.match(/ילדים|טרום/)[0]; }
  if (/נוער|נערים/.test(league)) {
    const m = league.match(/נערים ?([אבג])'/);
    const age = /נערים/.test(league) ? `נערים${m ? ` ${m[1]}'` : ''}` : 'נוער';
    const lvl = /(^|\s)(ה)?על(\s|$)/.test(league) ? 'על' : /לאומית/.test(league) ? 'לאומית' : /ארצית/.test(league) ? 'ארצית' : 'מחוזית';
    return `${age} ${lvl}`;
  }
  if (/ליגת העל/.test(league)) return 'ליגת העל';
  if (/לאומית/.test(league)) return 'הליגה הלאומית';
  if (/ליגה א'/.test(league)) return "ליגה א'";
  return null;
}
const ALL_LEAGUES = ['ליגת העל', 'הליגה הלאומית', "ליגה א'", 'נוער על', 'נוער לאומית', 'נוער ארצית', 'נוער מחוזית',
  ...['על', 'לאומית', 'ארצית', 'מחוזית'].flatMap((l) => ['א', 'ב', 'ג'].map((a) => `נערים ${a}' ${l}`)),
  "ילדים א'", "ילדים ב'", "ילדים ג'", "טרום א'", "טרום ב'", "טרום ג'"];
// the window that matters now for a league: the open one, else the next one, else the last one
function mainWindow(wins) {
  const live = wins.map((w) => ({ w, s: windowState(w) }));
  return live.find((x) => x.s.open) || live.find((x) => !x.s.past) || live[live.length - 1];
}
const shortPill = (x) => !x ? '' : x.s.open ? `<span class="pill W">פתוח${x.s.next != null ? ` · עוד ${x.s.next === 0 ? 'היום' : x.s.next === 1 ? 'יום' : x.s.next + ' ימים'}` : ''}</span>`
  : x.s.past ? '<span class="pill D">סגור</span>' : `<span class="pill up">נפתח ${fmtDate(x.w.opens)}</span>`;
async function loadWindowsHint() {
  const { wins } = await loadWindows(); const el = document.getElementById('winNext'); if (!el) return;
  const rows = [...new Set(S.players.map((p) => leagueRow(p.league_name)).filter(Boolean))];
  const mains = rows.map((r) => ({ r, x: mainWindow(wins.filter((w) => w.category === windowCategory(r))) })).filter((o) => o.x && !o.x.s.past);
  const open = mains.find((o) => o.x.s.open);
  const nxt = mains.filter((o) => !o.x.s.open).sort((a, b) => a.x.w.opens.localeCompare(b.x.w.opens))[0];
  if (open) el.textContent = `פתוח עכשיו · ${open.r}`;
  else if (nxt) el.textContent = `נפתח ב־${fmtDateFull(nxt.x.w.opens)} · בעוד ${nxt.x.s.next} ימים`;
}
function windowLeagueRow(lg, cats, wins) {
  const code = windowCategory(lg), cat = cats.find((c) => c.code === code) || {};
  const ws = wins.filter((w) => w.category === code), main = mainWindow(ws);
  const pl = S.players.filter((p) => leagueRow(p.league_name) === lg);
  const mine = pl.filter((p) => p.kind === 'mine'), tr = pl.filter((p) => p.kind === 'tracked');
  const open = S.ui.winOpen === lg;
  const sub = [mine.length ? `${mine.length} שלי` : '', tr.length ? `${tr.length} במעקב` : ''].filter(Boolean).join(' · ');
  const chips = (list) => list.map((p) => `<a class="wchip" href="#/player/${p.id}">${esc(p.name)}</a>`).join('');
  const dates = (w) => w.opens && w.closes ? `${fmtDateFull(w.opens)} – ${fmtDateFull(w.closes)}` : w.closes ? `נסגר ${fmtDateFull(w.closes)}` : `נפתח ${fmtDateFull(w.opens)}`;
  const others = ws.filter((w) => main && w !== main.w);
  return `<div class="card wrow ${open ? 'open' : ''}">
    <button class="whead" data-act="winOpen" data-lg="${esc(lg)}">
      <span style="flex:1;min-width:0"><b>${esc(lg)}</b>${sub ? `<span class="muted">${sub}</span>` : ''}</span>
      ${shortPill(main)}<span class="wchev">‹</span></button>
    ${open ? `<div class="wbody">
      ${main ? `<div class="wmain"><div class="muted" style="font-size:12px">${esc(main.w.label)}</div><div class="num" style="font-size:24px">${dates(main.w)}</div>${main.w.close_note && !main.s.past ? `<div class="muted" style="font-size:12px">${esc(main.w.close_note)}</div>` : ''}</div>` : ''}
      ${others.map((w) => `<div class="muted" style="font-size:12px">${esc(w.label)}: ${windowState(w).past ? (w.closes ? `נסגר ב־${fmtDateFull(w.closes)}` : esc(w.close_note || 'נסגר')) : dates(w)}</div>`).join('')}
      ${cat.description ? `<div style="font-size:13px">${esc(cat.description)}</div>` : ''}
      ${mine.length ? `<div><div class="wlbl">השחקנים שלי</div>${chips(mine)}</div>` : ''}
      ${tr.length ? `<div><div class="wlbl">במעקב</div>${chips(tr)}</div>` : ''}
      ${pl.length ? `<div class="wfoot"><span>התראות על החלון של הליגה הזו</span>${bellSwitch('window_' + lg)}</div>` : '<div class="muted" style="font-size:12px">אין לך שחקנים בליגה הזו.</div>'}
    </div>` : ''}</div>`;
}
async function renderWindows() {
  const { cats, wins } = await loadWindows();
  const el = document.getElementById('wlist'); if (!el) return;
  const used = [...new Set(S.players.map((p) => leagueRow(p.league_name)).filter(Boolean))];
  const order = (r) => { const i = ALL_LEAGUES.indexOf(r); return i < 0 ? 99 : i; };
  used.sort((a, b) => order(a) - order(b));
  const rest = ALL_LEAGUES.filter((r) => !used.includes(r));
  el.innerHTML = `${used.length ? `<p class="sec" style="margin:0">הליגות של השחקנים שלך</p>${used.map((r) => windowLeagueRow(r, cats, wins)).join('')}` : ''}
    <button class="btn2" data-act="winMore">${S.ui.winMore ? 'הסתרת שאר הליגות ▴' : `שאר הליגות (${rest.length}) ▾`}</button>
    ${S.ui.winMore ? rest.map((r) => windowLeagueRow(r, cats, wins)).join('') : ''}
    ${S.alertOff && !alertOn('window') ? '<div class="card muted" style="padding:12px;font-size:13px">🔕 ההתראות על חלונות העברות כבויות בעמוד המדיניות.</div>' : ''}`;
}
actions.winOpen = (el) => { S.ui.winOpen = S.ui.winOpen === el.dataset.lg ? null : el.dataset.lg; renderWindows(); };
actions.winMore = () => { S.ui.winMore = !S.ui.winMore; renderWindows(); };
// regulations assistant: answers only from the regulations, with the regulation and section of each point
/* a regulations answer, easy on the eye: the direct answer, a card per section (📘 heading, points, "← כאן"),
   then "🔗 how the sections connect" and the bottom line, each in its own box */
function regText(t) {
  const paras = String(t || '').replace(/\r/g, '').replace(/\n(?=\s*(?:📘|🔗|🧩|בשורה התחתונה|\d+\.\s[^\n]*:\s*\n))/g, '\n\n').split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
  const lines = (p) => p.split('\n').map((l) => l.trim()).filter(Boolean);
  const line = (l) => /^📌/.test(l) ? `<div class="regsay">${esc(l).replace(/^(📌[^:]*:)/, '<b>$1</b>')}</div>` : /^←/.test(l) ? `<div class="regapp">${esc(l).replace(/^(←[^:]*:)/, '<b>$1</b>')}</div>` : /^←/.test(l) ? `<div class="regapp">${esc(l)}</div>` : /^•/.test(l) ? `<div class="regpt">${esc(l)}</div>` : /^\d+\.\s.*:\s*$/.test(l) ? `<div class="regq">${esc(l)}</div>` : `<div>${esc(l)}</div>`;
  return paras.map((p) => {
    const ls = lines(p);
    if (/^📘/.test(ls[0])) return `<div class="regsec"><div class="reghd">${esc(ls[0])}</div>${ls.slice(1).map(line).join('')}</div>`;
    if (/^🧩/.test(ls[0])) { const m = ls.join(' ').match(/^(🧩[^:]*:?)\s*(.*)$/); return `<div class="regall"><b>${esc(m[1])}</b> ${esc(m[2])}</div>`; }
    if (/^🔗/.test(ls[0])) { const m = ls.join(' ').match(/^(🔗[^:]*:?)\s*(.*)$/); return `<div class="reglink"><b>${esc(m[1])}</b> ${esc(m[2])}</div>`; }
    if (/^בשורה התחתונה/.test(ls[0])) { const m = ls.join(' ').match(/^(בשורה התחתונה:?)\s*(.*)$/); return `<div class="regbl"><span class="regbl-w">${esc(m[1])}</span> ${esc(m[2])}</div>`; }
    return `<div class="regp">${ls.map(line).join('')}</div>`;
  }).join('');
}
const regMsg = (m, prev) => m.role === 'user'
  ? `<div class="bubble me">${(m.voice ? `<div class="vmsg">🎤 הודעה קולית${S.voiceUrls?.has(m.voice) ? `<audio controls preload="metadata" src="${esc(m.voice)}"></audio>` : ''}</div>` : esc(m.text))}</div>`
  : `<div class="bubble bot">${m.wait ? '<span class="muted">מחפש בתקנונים…</span>' : `<div class="regans">${regText(m.text)}</div>${(m.q || prev) && !m.queued ? `<button class="regredo" data-act="regRedo" data-q="${esc(m.q || prev)}">🔄 תשובה מחודשת</button>` : ''}${(m.sources || []).length ? `<div class="rsrc">${m.sources.map((x) => `<a href="${esc(x.url || '#')}" target="_blank" rel="noopener">${esc(x.reg.replace('תקנון ', ''))}${x.section ? ` · ${/פסקה/.test(x.section) ? '' : 'סעיף '}${esc(x.section)}${/פסקה/.test(x.section) ? ` (עמ' ${x.page})` : ''}` : ''} ↗</a>`).join('')}</div>` : ''}`}</div>`;
function drawRegChat() {
  const el = document.getElementById('rchat'); if (!el) return;
  el.innerHTML = (S.regChat || []).map((m, i, a) => regMsg(m, a[i - 1]?.role === 'user' ? a[i - 1].text : '')).join('');
  window.scrollTo(0, document.body.scrollHeight);
}
/* 🎙️ speak instead of typing, in every assistant: tap to record, tap again to stop → the text goes into the box */
actions.voiceIn = async (el) => {
  const box = document.getElementById(el.dataset.target);
  if (S.rec) { S.rec.stop(); return; }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return alert('הטלפון לא מאפשר הקלטה באפליקציה. אפשר להשתמש במיקרופון של המקלדת.');
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { return alert('צריך לאשר גישה למיקרופון (בהגדרות הטלפון ← האפליקציה / Safari ← מיקרופון).'); }
  const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'].find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined), parts = [];
  S.rec = rec; el.classList.add('on'); el.innerHTML = ICON.stop; el.setAttribute('aria-label', 'עצירה');
  const hint = box && box.placeholder; if (box) box.placeholder = '🔴 מקליט… לחיצה על ■ לסיום';
  const cap = setTimeout(() => rec.state === 'recording' && rec.stop(), 90000);
  rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
  rec.onstop = async () => {
    clearTimeout(cap); stream.getTracks().forEach((t) => t.stop()); S.rec = null;
    el.classList.remove('on'); el.innerHTML = ICON.mic; el.setAttribute('aria-label', 'הקלטה');
    if (box) box.placeholder = 'שולח הקלטה…';
    const blob = new Blob(parts, { type: rec.mimeType || mime || 'audio/webm' });
    if (blob.size < 2000) { if (box) box.placeholder = hint; return; }
    const b64 = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.readAsDataURL(blob); });
    const { data, error } = await sb.functions.invoke('bot', { body: { mode: 'transcribe', audio: b64, mime: blob.type } });
    if (box) box.placeholder = hint;
    if (error || !data?.text) return toast(data?.error === 'busy' || error?.context?.status === 429 ? 'העוזר עמוס כרגע, נסה שוב בעוד דקה' : 'לא הצלחתי לשמוע את ההקלטה, נסה שוב');
    /* sent as a voice message: the chat shows the recording; the assistant gets its words */
    const url = URL.createObjectURL(blob); (S.voiceUrls = S.voiceUrls || new Set()).add(url);
    S.pendingVoice = url;
    if (el.dataset.target === 'rqin') { const keep = box.value; box.value = data.text; await actions.regAsk({ dataset: {} }); box.value = keep; }
    else { const keep = S.chatDraft; S.chatDraft = data.text; await actions.botSend(); if (keep) S.chatDraft = keep; }
    S.pendingVoice = null;
  };
  rec.start();
};
actions.regAsk = async (el) => {
  if (S.consentOk !== CONSENT_VERSION) return assistantGate();
  const box = document.getElementById('rqin'); const q = (box?.value || el.dataset.q || '').trim();
  if (!q || S.regBusy) return;
  S.regChat = S.regChat || []; S.regBusy = true;
  const history = S.regChat.filter((m) => !m.wait).slice(-6).map((m) => ({ role: m.role, text: m.text }));
  if (NET.offline || !navigator.onLine) {
    S.regChat.push({ role: 'user', text: q }); if (box) box.value = '';
    const qid = await IDB.qAdd({ type: 'bot', mode: 'regs', text: q, history, t: Date.now() });
    S.regChat.push({ role: 'bot', text: '📴 אין לך חיבור לאינטרנט כרגע. שמרתי את הבקשה, והיא תטופל אוטומטית ברגע שהחיבור יחזור – התשובה תופיע כאן ובמרכז ההתראות.', queued: qid }); S.regBusy = false; offlineBar(); render(); return;
  }
  S.regChat.push({ role: 'user', text: q, ...(S.pendingVoice ? { voice: S.pendingVoice } : {}) }, { role: 'bot', wait: true }); if (box) box.value = ''; render();
  const { data, error } = await sb.functions.invoke('bot', { body: { mode: 'regs', text: q, history } });
  S.regChat.pop(); S.regBusy = false;
  const busy = error || data?.error;
  S.regChat.push({ role: 'bot', q, text: busy ? (data?.error === 'busy' ? 'העוזר עמוס כרגע. נסה שוב בעוד דקה.' : 'לא הצלחתי לענות כרגע. נסה שוב.') : (data.answer || 'לא מצאתי תשובה בתקנונים.'), sources: busy ? [] : data.sources });
  drawRegChat();
};
actions.regRedo = (el) => { const box = document.getElementById('rqin'); const keep = box?.value; if (box) box.value = ''; actions.regAsk({ dataset: { q: el.dataset.q } }).then(() => { const b2 = document.getElementById('rqin'); if (b2 && keep) b2.value = keep; }); };
actions.regClear = () => { S.regChat = []; render(); };
const REG_EXAMPLES = ['שחקן בן 14 רוצה לעזוב את הקבוצה. מתי יוכל להירשם בקבוצה אחרת?', 'מתי מותר לי לחתום הסכם ייצוג עם שחקן קטין?', 'כמה פיצוי מקבלת קבוצה על אימון שחקן קטין שעובר?'];
route(/^\/regs$/, () => {
  shell('תקנונים', `<div class="stack">
    <div class="muted" style="font-size:12px">תקנוני ההתאחדות לכדורגל שנוגעים להעברות. לחיצה פותחת את הקובץ הרשמי. לשאלות על התקנונים – הכפתור למטה פותח את עוזר התקנונים.</div>
    ${regsList()}
    <div class="src-note">התקנונים הם של ההתאחדות לכדורגל בישראל, וכל הזכויות בהם שמורות לה. הנוסח המחייב הוא הנוסח הרשמי באתר ההתאחדות. האפליקציה אינה קשורה להתאחדות ואינה פועלת מטעמה.</div></div>`, { back: true, fab: { go: '#/regsbot', label: 'עוזר התקנונים', icon: ICON.book } });
});
route(/^\/regsbot$/, () => {
  const empty = !(S.regChat || []).length;
  shell('עוזר התקנונים', `<div class="chat" id="chat">
    <div class="bubble bot">היי סוכן יקר 👋 במה אני יכול לעזור לך היום? 😊</div>
    <div id="rchat" class="stack" style="gap:8px"></div>
    ${empty ? `<div style="display:flex;flex-direction:column;gap:6px">${REG_EXAMPLES.map((q) => `<button class="rex" data-act="regAsk" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>` : '<button class="btn2" style="align-self:center;height:34px;font-size:12px;padding:0 14px" data-act="regClear">שיחה חדשה</button>'}
    <div class="muted" style="font-size:11px;text-align:center">הסבר של לשון התקנון, לא ייעוץ משפטי.</div>
  </div>
  <div class="composer"><div class="rowc">
    <textarea id="rqin" rows="1" placeholder="שאלה על התקנונים…"></textarea>
    <button class="ic mic" data-act="voiceIn" data-target="rqin" aria-label="הקלטה" title="הקלטה">${ICON.mic}</button>
    <button class="ic send" data-act="regAsk" aria-label="שליחה">${ICON.send}</button>
  </div><div class="src-note" style="text-align:center;margin:6px 0 0">התשובות מבוססות על תקנוני ההתאחדות לכדורגל בישראל © · הנוסח המחייב באתר ההתאחדות</div></div>`, { tab: 'bot', back: true });
  const ta = document.getElementById('rqin');
  ta.oninput = () => { ta.style.height = 'auto'; ta.style.height = Math.min(120, ta.scrollHeight) + 'px'; };
  drawRegChat();
  assistantGate();
});
route(/^\/windows$/, async () => {
  shell('חלונות העברות', `<div class="stack"><div class="muted" style="font-size:12px">עונת 2026/27 · לחיצה על ליגה פותחת את המועדים והשחקנים</div><div id="wlist" class="stack"><div class="spinner"></div></div></div>`, { back: true, src: true });
  if (!S.alertOff) await loadAlertSwitches();
  renderWindows();
});

// ---------------------------------------------------------------- alerts
// day / week digests: the game-page link right next to each line (not a list of links under all the lines)
function digestBody(n) {
  if (!['day_eve', 'day_morning', 'weekly_summary'].includes(n.kind) || !n.body) return '';
  const gs = (n.payload?.game_ids || []).map((id) => S.games.find((g) => g.id === id)).filter(Boolean);
  if (!gs.length && n.kind !== 'weekly_summary') return '';
  const used = ((digestBody.used = digestBody.used || {})[n.id] = []);
  const tr = (x) => String(x || '').trim();
  const link = (g) => { used.push(g.id); return ` <span class="gchip" data-go="#/game/${g.id}" style="display:inline-block;padding:1px 8px;margin:0 2px;font-size:12px;vertical-align:1px">לדף המשחק ›</span>`; };
  return n.body.split('\n').map((line) => {
    if (n.kind !== 'weekly_summary') {   // "18:35 · home – away · names"
      const g = gs.find((x) => line.includes(`${tr(x.home_team)} – ${tr(x.away_team)}`));
      return esc(line) + (g ? link(g) : '');
    }
    // "סלים עדוי (80') ⚽, פואד סאלח (↓47') · 2:1 מול מכבי חיפה (בית)": one game per line, its link after it;
    // ↑ came on (green), ↓ went off (red)
    const arrows = (t) => t.replace(/↑(\d+)(?=&#39;)/g, `${ARROW_IN}$1`).replace(/↓(\d+)(?=&#39;)/g, `${ARROW_OUT}$1`);
    const m = line.match(/מול (.+?)(?: \(|:|,)/); const opp = m && tr(m[1]);
    const cands = opp ? gs.filter((x) => tr(x.home_team) === opp || tr(x.away_team) === opp) : [];
    const g = cands.find((x) => !used.includes(x.id)) || cands[0];
    // the players' names in yellow, so they stand out from the game details
    const cut = line.indexOf(' · '), noGame = cut < 0 && line.indexOf(': ');
    let html;
    if (cut > 0) {
      html = line.slice(0, cut).split(', ').map((t) => { const i = t.indexOf(' ('); return i > 0 ? `<span class="wsname">${esc(t.slice(0, i))}</span>${arrows(esc(t.slice(i)))}` : `<span class="wsname">${esc(t)}</span>`; }).join(', ')
        + arrows(esc(line.slice(cut)));
    } else if (noGame > 0) {
      html = `<span class="wsname">${esc(line.slice(0, noGame))}</span>${esc(line.slice(noGame))}`;
    } else html = arrows(esc(line));
    return html + (g ? link(g) : '');
  }).join('\n');
}
// lineup alerts: the players' names in yellow ("✅ name – status" for one player, "✅ בהרכב הפותח: a, b" for a team)
function lineupBody(n) {
  if (n.kind !== 'lineup' || !n.body) return '';
  return n.body.split('\n').map((line, i) => {
    if (i === 0 && line.includes(' נגד ')) return `<b>${esc(line)}</b>`;   // the game
    let m = line.match(/^(\S+) (.+?) – (.+)$/);
    if (m) return `${esc(m[1])} <span class="wsname">${esc(m[2])}</span> – ${esc(m[3])}`;
    m = line.match(/^(\S+ [^:]+): (.+)$/);
    if (m) return `${esc(m[1])}: ${m[2].split(', ').map((x) => `<span class="wsname">${esc(x)}</span>`).join(', ')}`;
    return esc(line);
  }).join('\n');
}

// ---- stadiums (מגרשים): the venue of a game, its address, and navigation (Waze / Google Maps / Apple Maps) ----
const venueOf = (name) => (name && S.venues ? S.venues[String(name).trim()] : null);
const venueAddr = (v) => (v ? (v.address || v.ifa_address || '') : '');
/* one line: 🏟️ name · address - tapping it opens the navigation choice */
function venueLine(name, { full = false, empty = 'מגרש טרם נקבע' } = {}) {
  if (!name) return `<span class="muted">${esc(empty)}</span>`;
  const v = venueOf(name), a = venueAddr(v), same = a && a.replace(/\s+/g, ' ').trim() === String(name).trim();
  return `<span class="vlink${full ? ' full' : ''}" data-act="venueNav" data-v="${esc(String(name).trim())}" role="button">🏟️ <u>${esc(name)}</u>${a && !same ? ` · ${esc(a)}` : ''}</span>`;
}
const venueText = (name) => { const a = venueAddr(venueOf(name)); return name ? `${name}${a && a !== name ? ', ' + a : ''}` : ''; };
actions.venueNav = (el) => {
  const name = el.dataset.v, v = venueOf(name) || {}, a = venueAddr(v);
  const has = v.lat != null && v.lng != null, q = encodeURIComponent(a || `${name} מגרש כדורגל`);
  const waze = has ? `https://waze.com/ul?ll=${v.lat},${v.lng}&navigate=yes` : `https://waze.com/ul?q=${q}&navigate=yes`;
  const gmaps = has ? `https://www.google.com/maps/search/?api=1&query=${v.lat},${v.lng}` : `https://www.google.com/maps/search/?api=1&query=${q}`;
  const apple = has ? `https://maps.apple.com/?ll=${v.lat},${v.lng}&q=${encodeURIComponent(name)}` : `https://maps.apple.com/?q=${q}`;
  const b = (href, label) => `<a class="btn2" href="${href}" target="_blank" rel="noopener" data-close style="display:flex;align-items:center;justify-content:center;text-decoration:none">${label}</a>`;
  const m = modal(`<div class="stack" style="gap:10px"><b style="font-size:17px;margin-inline-end:40px;line-height:1.35">🏟️ ${esc(name)}</b>
    ${a ? `<div style="font-size:14px">${esc(a)}</div>` : '<div class="muted" style="font-size:13px">אין עדיין כתובת למגרש הזה. הניווט יחפש לפי שם המגרש.</div>'}
    ${v.surface ? `<div class="muted" style="font-size:12.5px">משטח: ${esc(v.surface)}</div>` : ''}
    ${v.status && v.status !== 'verified' && a ? '<div class="muted" style="font-size:12px">הכתובת לפי אתר ההתאחדות (עוד לא אומתה במפות).</div>' : ''}
    ${b(waze, 'ניווט ב-Waze')}${b(gmaps, 'Google Maps')}${b(apple, 'מפות של אפל')}
    ${a ? '<button class="btn2" data-copy>העתקת הכתובת</button>' : ''}</div>`);
  const c = m.querySelector('[data-copy]');
  if (c) c.onclick = async () => { try { await navigator.clipboard.writeText(`${name}, ${a}`); toast('הכתובת הועתקה'); } catch { prompt('העתקת הכתובת', `${name}, ${a}`); } };
};
// alerts: a player's name and a game ("X נגד Y" / "X – Y") in an alert open a small window: the page in the app or on
// the IFA site. Only text between tags is touched (never inside a tag or a link already there).
function alertGames(n) {
  const t = new Date(n.scheduled_for || n.created_at).getTime(), day = 864e5;
  const ids = new Set([n.payload?.game, ...(n.payload?.game_ids || []), +((n.url || '').match(/^\/game\/(\d+)/) || [])[1]].filter(Boolean));
  return S.games.filter((g) => ids.has(g.id) || (g.game_date && Math.abs(new Date(g.game_date + 'T12:00:00+02:00').getTime() - t) < 3 * day))
    .sort((a, b) => (ids.has(b.id) ? 1 : 0) - (ids.has(a.id) ? 1 : 0));
}
function alertLinks(html, n) {
  const tr = (x) => String(x || '').trim();
  const games = alertGames(n);
  const pats = [];
  for (const g of games) {
    const h = esc(tr(g.home_team)), a = esc(tr(g.away_team));
    if (h && a) for (const x of [`${h} נגד ${a}`, `${a} נגד ${h}`, `${h} – ${a}`]) pats.push([x, `<span class="alink" data-act="alertGame" data-g="${g.id}">${x}</span>`]);
  }
  for (const p of S.players) if (p.name) pats.push([esc(p.name), `<span class="alink" data-act="alertPlayer" data-p="${p.id}">${esc(p.name)}</span>`]);
  for (const vn of Object.keys(S.venues || {})) if (vn.length > 3 && html.includes(esc(vn))) pats.push([esc(vn), `<span class="alink" data-act="venueNav" data-v="${esc(vn)}">${esc(vn)}</span>`]);
  pats.sort((x, y) => y[0].length - x[0].length);   // the longest first ("חנא חנא" before "חנא", a game before a team)
  const stack = [];   // open tags: true = a link / button (its text is left as it is)
  return html.split(/(<[^>]+>)/).map((part) => {
    if (part.startsWith('<')) {
      if (part.startsWith('</')) stack.pop();
      else if (!/^<(br|img|hr|input)\b|\/>$/.test(part)) stack.push(/^<a[\s>]|data-act=|data-go=/.test(part));
      return part;
    }
    if (stack.includes(true) || !part) return part;
    const keep = [];
    for (const [x, rep] of pats) {
      let i = 0;
      while ((i = part.indexOf(x, i)) >= 0) {
        const before = part[i - 1], after = part[i + x.length];
        const word = (c) => c && /[\u0590-\u05FFA-Za-z0-9]/.test(c);
        if (word(before) || word(after)) { i += x.length; continue; }   // not part of a longer word or name
        part = part.slice(0, i) + `\u0001${keep.length}\u0002` + part.slice(i + x.length);
        keep.push(rep); i += 3;
      }
    }
    return part.replace(/\u0001(\d+)\u0002/g, (_, k) => keep[+k]);
  }).join('');
}
actions.alertPlayer = (el) => {
  const p = S.players.find((x) => x.id === +el.dataset.p); if (!p) return;
  modal(`<div class="stack" style="gap:10px"><b style="font-size:17px">${esc(p.name)}</b>
    <button class="btn" data-go="#/player/${p.id}" data-close>דף השחקן באפליקציה</button>
    ${p.ifa_player_id ? `<a class="btn2" href="${IFA_PLAYER(p.ifa_player_id)}" target="_blank" rel="noopener" data-close style="display:flex;align-items:center;justify-content:center;text-decoration:none">דף השחקן באתר ההתאחדות ↗</a>` : ''}</div>`);
};
actions.alertGame = (el) => {
  const g = S.games.find((x) => x.id === +el.dataset.g); if (!g) return;
  modal(`<div class="stack" style="gap:10px"><b style="font-size:16px;line-height:1.4">${esc(g.home_team)} – ${esc(g.away_team)}</b>
    <button class="btn" data-go="#/game/${g.id}" data-close>דף המשחק באפליקציה</button>
    ${g.ifa_game_id ? `<a class="btn2" href="${IFA_GAME(g)}" target="_blank" rel="noopener" data-close style="display:flex;align-items:center;justify-content:center;text-decoration:none">דף המשחק באתר ההתאחדות ↗</a>`
      : g.ifa_team_id ? `<a class="btn2" href="https://www.football.org.il/team-details/?team_id=${g.ifa_team_id}&season_id=${g.season_id || 28}" target="_blank" rel="noopener" data-close style="display:flex;align-items:center;justify-content:center;text-decoration:none">דף הקבוצה באתר ההתאחדות ↗</a>
        <span class="muted" style="font-size:12.5px;text-align:center">למשחק עוד אין דף באתר ההתאחדות (הוא נפתח כשהמשחק מקבל מספר)</span>` : ''}</div>`);
};
function alertCard(n) {
  const color = { report: n.payload?.result === 'ניצחון' ? 'var(--green)' : n.payload?.result === 'הפסד' ? 'var(--red)' : 'var(--muted)', event: 'var(--lime)', coach_change: 'var(--amber)', team_change: 'var(--amber)', minutes_color: 'var(--red)', contract: 'var(--amber)', loan: 'var(--amber)', day_eve: 'var(--lime)', day_morning: 'var(--lime)', window: '#F5C542' }[n.kind] || 'var(--lime)';
  const when = new Date(n.scheduled_for || n.created_at).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const ext = n.payload?.link || (/^https?:\/\//.test(n.url || '') ? n.url : '');
  const inner = `<span class="dot" style="background:${color}"></span>
    <span style="flex:1;display:flex;flex-direction:column;gap:3px"><span style="display:flex;justify-content:space-between;font-size:12px" class="muted">${/שער/.test(n.title) && n.kind === 'event' && !/עצמי/.test(n.title)
      ? `<b style="font-size:15px;font-weight:900;color:var(--lime)">${alertLinks(esc(n.title), n)}</b>` : `<b>${alertLinks(esc(n.title), n)}</b>`}<span>${when}</span></span>
    <span style="font-size:14px;line-height:1.45;white-space:pre-line">${alertLinks(digestBody(n) || lineupBody(n) || esc(n.body || ''), n)}</span>
    ${ext ? `<span class="ext-link">🔗 לפרסום המלא באתר ←</span>` : ''}</span>`;
  const st = `width:100%;text-align:right;padding:12px 14px;display:flex;gap:10px;color:inherit;text-decoration:none;${n.read_at ? 'opacity:.75' : ''}`;
  // publications from another site open the publication itself
  if (ext) return `<a class="card" href="${esc(ext)}" target="_blank" rel="noopener" style="${st}">${inner}</a>`;
  // day / week digests list several games: one button per game opens its game screen
  const gids = ['day_eve', 'day_morning', 'weekly_summary'].includes(n.kind) ? (n.payload?.game_ids || []) : [];
  const gs = gids.map((id) => S.games.find((g) => g.id === id)).filter(Boolean);
  // games a line could not be matched to still get a button at the end
  const shown = new Set((digestBody.used || {})[n.id] || []);
  const rest = gs.filter((g) => !shown.has(g.id));
  const chips = rest.length ? `<span class="gchips">${rest.map((g) => `<span class="gchip" data-go="#/game/${g.id}">${esc(g.home_team)} – ${esc(g.away_team)} ›</span>`).join('')}</span>` : '';
  const single = n.kind === 'report' && !/^\/g\//.test(n.url || '') && n.payload?.ifa_game_id ? `/g/${n.payload.ifa_game_id}` : n.url;
  return `<div class="card" role="button" data-go="#${esc(single || '/')}" style="${st};cursor:pointer">${inner.replace(/<\/span>$/, chips + '</span>')}</div>`;
}

// routine alerts: shown under "כל ההתראות" and cleared at the end of each round (Monday–Sunday)
const POLICY = [
  ['🔔 איפה רואים אותן', 'בלחיצה על הפעמון, בעמוד "כל ההתראות". מוצגות רק ההתראות של המחזור הנוכחי (שני עד ראשון – משחק ביום ראשון שייך למחזור של שישי-שבת). כשכל משחקי המחזור מסתיימים ההתראות שלו נמחקות; ההתראות החשובות נשמרות בעמוד נפרד.'],
  ['📅 לוח משחקים לסוף השבוע', 'כל יום רביעי ב־20:00. שתי התראות נפרדות – לשחקנים שלי ולשחקנים במעקב – שלוח המשחקים של הסופ״ש הקרוב מוכן באפליקציה.', 'weekly_schedule'],
  ['🌙 משחקים מחר', 'כל ערב ב־22:00, ורק אם למחרת יש משחקים. רשימת כל המשחקים של מחר: שעה, שתי הקבוצות ואילו מהשחקנים משחקים. בנפרד לשחקנים שלי ולשחקנים במעקב.', 'day_eve'],
  ['☀️ משחקים היום', 'כל בוקר ב־08:00, ורק אם באותו יום יש משחקים. אותה רשימה – המשחקים של היום, השעות והשחקנים. בנפרד לשחקנים שלי ולשחקנים במעקב.', 'day_morning'],
  ['⏰ לפני משחק', 'חצי שעה לפני שעת הפתיחה של כל משחק: השחקנים, שתי הקבוצות, השעה, המגרש והאם כל שחקן בהרכב.', 'pregame'],
  ['📋 הרכב פורסם', 'אם בחצי השעה שלפני המשחק ההרכב עוד לא היה באתר ההתאחדות – התראה נוספת ברגע שהוא מתפרסם: בהרכב, על הספסל או לא בסגל.', 'lineup'],
  ['⚽ במהלך המשחק', 'שער, חילוף, כרטיס צהוב או אדום של אחד השחקנים – ברגע שהאירוע מופיע באתר ההתאחדות (האתר נבדק כל 10 דקות בזמן משחק).', 'event'],
  ['🏁 סיום משחק', 'שעתיים אחרי שעת הפתיחה של כל משחק: תזכורת שהמשחק הסתיים, עם השחקנים, שתי הקבוצות ושעת הפתיחה.', 'game_end'],
  ['📊 דוח משחק', 'ברגע שהתוצאה עולה לאתר ההתאחדות: תוצאה (ניצחון בירוק, הפסד באדום), הרכב, דקות ושערים של השחקן. לפעמים האתר מעלה את החילופים רק כמה שעות אחרי התוצאה – עד אז כתוב בדוח "החילופים טרם עלו לאתר", וכשהם עולים הדוח מתעדכן ונשלח שוב עם הכיתוב (עודכן).', 'report'],
  ['📈 כל הדוחות מוכנים', 'בימי שישי ושבת ב־20:00, אם באותו יום היו משחקים: כמה דוחות משחק מחכים לך, בנפרד לשחקנים שלי ולשחקנים במעקב.', 'reports_ready'],
  ['🎬 הפרופיל מוכן לשליחה', 'כשסרטון ההיילייטס של "פרופיל לשליחה" מוכן – גם אם סגרת את האפליקציה בזמן ההכנה. לחיצה על ההתראה פותחת את מסך השליחה.', 'profile_ready'],
  ['🗓️ סיכום שבועי', 'מיד אחרי שהמשחק האחרון של השבוע הסתיים וכל פרטיו באתר: לכל שחקן – תוצאה, דקות ושערים בכל משחק. אם לא היו משחקים – ביום ראשון ב־08:00. נשאר גלוי עד סוף המחזור הבא.', 'weekly_summary'],
  ['❌ שעת משחק, שינוי מועד, ביטול או דחייה', 'מיד כשאתר ההתאחדות משנה משחק של שחקן שלך. משחק שעוד אין לו שעה (בתחילת העונה כולם נקבעים לשבת בלי שעה) ונקבעת לו שעה, באותו יום או ביום אחר: "⏰ נקבעה שעת משחק". משחק שכבר הייתה לו שעה, והשעה או היום השתנו: "📅 שינוי מועד משחק". בנוסף: "נדחה" / "בוטל", או משחק שירד מהלוח.', 'game_change'],
  ['📢 הודעות על ביטולים (ג\'וניורליג)', 'פרסומים של אתר ג\'וניורליג (כדורגל נוער ומטה) על ביטול או דחיית משחקים, מזג אוויר ושינויים בלוח – תוך 10 דקות מהפרסום.', 'youth_news'],
  ['🗓️ תזכורות מהיומן', 'לכל סידור ביומן לפי מה שבוחרים בו: בזמן, רבע שעה, חצי שעה, שעה, שעתיים או יום לפני. בסידור של כל היום – ב־08:00 בבוקר.', 'agenda'],
  ['🎂 ימי הולדת', 'ב־08:00 בבוקר ביום ההולדת של שחקן או של המאמן שלו (כשתאריך הלידה המלא שמור באפליקציה).', 'birthday'],
];
// important alerts: kept forever under "התראות חשובות"
const POLICY_IMP = [
  ['⭐ איפה רואים אותן', 'בלחיצה על הפעמון, בעמוד "התראות חשובות". ההתראות האלה לא נמחקות בסוף המחזור – הן נשמרות עד שתמחק אותן.'],
  ['📄 חוזה עם המועדון מסתיים', 'ב־09:00 בבוקר, חצי שנה, 3 חודשים, חודש, שבוע ויום לפני תאריך הסיום של החוזה. המשמעות: הזמן להתחיל לטפל בהמשך – הארכה, אופציה או מעבר.', 'contract_club'],
  ['📄 הסכם השאלה מסתיים', 'ב־09:00 בבוקר, חצי שנה, 3 חודשים, חודש, שבוע ויום לפני סיום ההשאלה. המשמעות: השחקן עומד לחזור לקבוצת האם – כדאי להחליט מראש על הצעד הבא.', 'contract_loan'],
  ['📄 הסכם ייצוג (עם הסוכן) מסתיים', 'ב־09:00 בבוקר, 4 חודשים, חודשיים, חודש, שבוע ויום לפני תום התוקף. המשמעות: הזמן לחדש את הסכם הייצוג עם השחקן.', 'contract_agent'],
  ['❗ שחקן לא שותף', 'אחרי כל משחק שהסתיים שבו השחקן לא שיחק אף דקה (ישב על הספסל או לא היה בסגל). אם גם במשחקים הבאים הוא לא משחק, לא נפתחת התראה חדשה – אותה התראה מתעדכנת למספר המשחקים ברצף ("לא שותף 3 משחקים ברצף"), עוברת לראש הרשימה ונשלחת שוב. כשהשחקן חוזר לשחק והרצף נשבר – רצף חדש יקבל התראה חדשה. לא נשלחת בליגות ילדים, שבהן אין דקות באתר.', 'missed_two'],
  ['⏱️ דקות משחק לפי החוזה', 'כשאחוז הדקות של השחקן עובר מעל ההתחייבות בחוזה מול המועדון ("חזר לירוק") או יורד מתחתיה ("ירד לאדום"). המשמעות: באדום – המועדון לא עומד כרגע בהתחייבות הדקות שבחוזה.', 'minutes_color'],
  ['👔 החלפת מאמן', 'כשבאתר ההתאחדות מתחלף המאמן של הקבוצה של אחד השחקנים. המשמעות: כדאי ליצור קשר עם המאמן החדש.', 'coach_change'],
  ['🔁 החלפת קבוצה', 'כשהשחקן רשום באתר ההתאחדות בקבוצה אחרת מזו שהייתה שמורה אצלך.', 'team_change'],
  ['🔑 מפתח החיבור ל-GitHub עומד לפוג', 'חודש ושבוע לפני שפג תוקף המפתח שמפעיל את עדכוני הנתונים מאתר ההתאחדות (פג ב־28/02/2027). המשמעות: צריך ליצור מפתח חדש, אחרת העדכונים יפסיקו לרוץ.', 'token'],
  ['⇄ חלון העברות', 'ב־09:00 בבוקר ביום שהחלון נפתח, שבועיים, שבוע, 3 ימים ויום לפני שהוא נסגר, וביום האחרון. לכל ליגה ושנתון המועדים שלהם, עם רשימת השחקנים שלך באותה ליגה (בנפרד לשחקנים שלי ולשחקנים במעקב). את ההתראות של כל ליגה בנפרד אפשר להדליק או לכבות בעמוד "חלונות העברות".', 'window'],
  ['🔄 השאלה חדשה', 'כשמופיעה השאלה של השחקן בדף "השאלות / החלפות / שחרורים" של הקבוצה באתר ההתאחדות (נבדק פעם ביום). השחקן מסומן "מושאל", ונפתח לו כרטיס "הסכם השאלה" בלשונית החוזים כדי להעלות את ההסכם.', 'loan'],
];

// two pages behind the bell: this round's alerts (cleared when the round is over) and the important ones (kept)
const IMPORTANT = ['contract', 'loan', 'coach_change', 'missed_two', 'minutes_color', 'team_change', 'token', 'window', 'regs'];
// ---------------------------------------------------------------- scouting
// every player of the youth leagues (נוער – נערים ג', על / לאומית / ארצית), from the weekly scan of the IFA site
const SC_AGES = ["נוער", "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'"];
const SC_POS = ['שוער', 'בלם', 'מגן ימני', 'מגן שמאלי', 'קשר 6', 'קשר 8', 'קשר 10', 'כנף ימני', 'כנף שמאלי', 'חלוץ'];
const SC_SORT = [['goals', 'שערים'], ['pct', '% דקות'], ['min', 'דקות'], ['starts', 'בהרכב']];
async function scoutRows(age) {
  S.ui.scout = S.ui.scout || {};
  S.ui.scout.cache = S.ui.scout.cache || {};
  const c = S.ui.scout.cache[age]; if (c && Date.now() - c.at < 5 * 60e3) { Object.assign(S.ui.scout, { rows: c.rows, rowsAge: age, at: c.at }); return c.rows; }
  // the server returns at most 1000 rows per request – an age group has more players, so read it page by page
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.rpc('scout_table', { p_age: age, p_league: null }).order('player_id').order('league_id').range(from, from + 999);
    if (error || !data) break;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  // the league's own birth year = the most common one among its players with a known year; younger = playing up
  const by = {};
  for (const r of rows) if (r.birth_year) { (by[r.league_id] = by[r.league_id] || {}); by[r.league_id][r.birth_year] = (by[r.league_id][r.birth_year] || 0) + 1; }
  const main = Object.fromEntries(Object.entries(by).map(([k, v]) => [k, +Object.entries(v).sort((a, b) => b[1] - a[1])[0][0]]));
  // the players I marked with the quick mark
  const { data: fl } = await sb.from('scout_notes').select('player_id').eq('flag', true);
  const flagged = new Set((fl || []).map((x) => x.player_id));
  // how many times each player of this age group played in an older one
  const olderN = {};
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.rpc('scout_older_apps', { p_age: age }).order('player_id').range(from, from + 999);
    if (error || !data) break;
    for (const x of data) olderN[x.player_id] = x.older_apps;
    if (data.length < 1000) break;
  }
  // a player who plays in two age groups belongs to the list of his own (younger) age group, marked as playing up;
  // he is left out of the older age group's list (unless his birth year shows he is of that age)
  const ix = (a) => SC_AGES.indexOf(a), here = ix(age);
  const out = [];
  for (const r of rows) {
    const ages = (r.other_ages || '').split(', ').filter(Boolean);
    const older = ages.filter((a) => ix(a) >= 0 && ix(a) < here), younger = ages.some((a) => ix(a) > here);
    const ofThisAge = r.birth_year && main[r.league_id] && r.birth_year === main[r.league_id];
    if (younger && !ofThisAge) continue;
    const bornLater = r.birth_year && main[r.league_id] && r.birth_year > main[r.league_id];
    const olderPlayer = r.birth_year && main[r.league_id] && r.birth_year < main[r.league_id];
    r.flag = flagged.has(r.player_id);
    r.up = bornLater || (older.length > 0 && !olderPlayer);
    // times he played up: every game in this league when he is younger than it, plus his games in older age groups
    r.upN = r.up ? (bornLater ? r.apps : 0) + (olderPlayer ? 0 : olderN[r.player_id] || 0) : 0;
    r.upWhy = bornLater ? `יליד ${r.birth_year} בליגה של ${main[r.league_id]}` : r.up ? `משחק גם ב${older.join(' וב')}` : '';
    out.push(r);
  }
  S.ui.scout.cache[age] = { rows: out, at: Date.now() };
  Object.assign(S.ui.scout, { rows: out, rowsAge: age, at: Date.now() });
  return out;
}
// a short league name inside an age group: "ליגה לאומית לנוער דרום" -> "לאומית דרום", "ליגת העל לנוער" -> "על"
const scTeam = (n) => (n || '').replace(/["״]?צו פיוס["״]?/g, '').replace(/''[^']*''/g, '').replace(/\s+/g, ' ').trim();
const scInitials = (n) => (n || '?').trim().split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('');
const scLeagueShort = (n) => (n || '').replace(/ליגת|ליגה|לנוער|נוער|נערים\s*[אבג]['׳]?|ילדים\s*[אב]['׳]?|ה(?=על)/g, ' ').replace(/\s+/g, ' ').trim() || n;
// scouting home: a search box and one tile per age group – every tap opens the next screen
route(/^\/scout$/, async () => {
  const f = scoutState();
  if (!morphNext) shell('סקאוטינג', '<div class="spinner"></div>', { back: '#/' });
  const [{ data: lgs }, { count: marked }] = await Promise.all([sb.from('scout_leagues').select('league_id,age,level,last_scan'),
    sb.from('scout_notes').select('player_id', { count: 'exact', head: true })]);
  const last = (lgs || []).map((l) => l.last_scan).filter(Boolean).sort().pop();
  const per = (a) => (lgs || []).filter((l) => l.age === a).length;
  shell('סקאוטינג', `<div class="stack" style="gap:12px">
    <form class="sc-search sc-search-big" data-scsearch>🔍<input name="q" type="search" enterkeyhint="search" placeholder="חיפוש שחקן או קבוצה בכל השנתונים"></form>
    <p class="sec" style="margin:4px 0 0">בחירת שנתון</p>
    <div class="sc-agegrid">${SC_AGES.map((a, i) => `<button class="sc-agetile" data-go="#/scout/${i}"><b>${a}</b><span>${a.startsWith('ילדים') ? `${per(a)} ליגות אזוריות` : 'על · לאומית · ארצית'}</span><i>←</i></button>`).join('')}</div>
    <button class="htile" data-go="#/scout/marked"><span class="htile-ic" style="color:#FFD400;font-size:22px">★</span><span style="flex:1;min-width:0"><b>השחקנים שסימנתי</b><span class="htile-sub muted">${marked ? `${marked} שחקנים` : 'מסמנים שחקן ב־＋ ברשימה, או מדרגים אותו בכרטיס'}</span></span><span class="htile-go">←</span></button>
    <button class="htile" data-act="scAdvAll"><span class="htile-ic" style="font-size:22px">🎯</span><span style="flex:1;min-width:0"><b>חיפוש מתקדם</b><span class="htile-sub muted">לפי שנת לידה, שערים, דקות, תפקיד ועוד – בכל השנתונים</span></span><span class="htile-go">←</span></button>
    <div class="muted" style="font-size:11.5px;line-height:1.5">כל שחקני ליגות העל, הלאומית והארצית מנוער ועד נערים ג', וכל ליגות ילדים א', מאתר ההתאחדות${last ? ` · עודכן ${fmtDateFull(last.slice(0, 10))}` : ''} · מתעדכן כל יום שני.</div>
  </div>`, { back: '#/', src: true });
  document.querySelector('[data-scsearch]').onsubmit = (e) => {
    e.preventDefault(); const q = e.target.q.value.trim(); if (!q) return;
    Object.assign(f, { q, show: 40 }); go('#/scout/all');
  };
});
actions.scAdvAll = () => { const f = scoutState(); scFilterSheet(() => go('#/scout/all')); };
function scoutState() {
  return S.ui.scoutF = Object.assign({ league: '', sort: 'goals', up: false, marked: false, q: '', min: 3, show: 40, pos: '', adv: {} }, S.ui.scoutF || {});
}
// step 2: an age group -> its levels (על / לאומית / ארצית); children's leagues are regional, so straight to the regions
const SC_LEVELS = [['על', 'ליגת העל'], ['לאומית', 'ליגה לאומית'], ['ארצית', 'ליגה ארצית'], ['אזורית', 'ליגות אזוריות']];
async function scLeaguesOf(age) {
  const { data } = await sb.from('scout_leagues').select('league_id,name,level,last_scan').eq('age', age);
  return (data || []).sort((x, y) => x.name.localeCompare(y.name, 'he'));
}
const scRegion = (n) => scLeagueShort(n).replace(/^(על|לאומית|ארצית)\s*/, '') || 'כל הארץ';
route(/^\/scout\/(\d)$/, async (m) => {
  const i = +m[1], age = SC_AGES[i];
  if (!morphNext) shell(age, '<div class="spinner"></div>', { back: '#/scout' });
  const ls = await scLeaguesOf(age);
  const levels = SC_LEVELS.filter(([v]) => ls.some((l) => l.level === v));
  if (levels.length === 1) return location.replace(`#/scout/${i}/${encodeURIComponent(levels[0][0])}`);
  shell(age, `<div class="stack" style="gap:12px">
    <p class="sec" style="margin:0">בחירת ליגה</p>
    ${levels.map(([v, l]) => { const n = ls.filter((x) => x.level === v); return `<button class="sc-step" data-go="#/scout/${i}/${encodeURIComponent(v)}"><b>${l}</b><span>${n.length === 1 ? 'ליגה אחת · כל הארץ' : `${n.length} אזורים · ${n.map((x) => scRegion(x.name)).join(', ')}`}</span><i>←</i></button>`; }).join('')}
    <button class="sc-step sc-step-soft" data-go="#/scout/${i}/l/all"><b>כל הליגות בשנתון</b><span>כל השחקנים של ${age} ברשימה אחת</span><i>←</i></button>
  </div>`, { back: '#/scout' });
});
// step 3: a level -> its regions (one league = straight to the players)
route(/^\/scout\/(\d)\/([^/]+)$/, async (m) => {
  const i = +m[1], age = SC_AGES[i], level = decodeURIComponent(m[2]);
  if (level === 'all' || level === 'marked') return;
  if (!morphNext) shell(age, '<div class="spinner"></div>', { back: `#/scout/${i}` });
  const ls = (await scLeaguesOf(age)).filter((l) => l.level === level);
  if (ls.length === 1) return location.replace(`#/scout/${i}/l/${ls[0].league_id}`);
  const lname = (SC_LEVELS.find(([v]) => v === level) || [, level])[1];
  shell(`${age} · ${lname}`, `<div class="stack" style="gap:10px">
    <p class="sec" style="margin:0">בחירת אזור</p>
    <div class="sc-regions">${ls.map((l) => `<button class="sc-step" data-go="#/scout/${i}/l/${l.league_id}"><b>${esc(scRegion(l.name))}</b><span>${esc(l.name)}</span><i>←</i></button>`).join('')}</div>
    <button class="sc-step sc-step-soft" data-go="#/scout/${i}/lv/${encodeURIComponent(level)}"><b>כל האזורים</b><span>כל השחקנים של ${esc(lname)} ב${age}</span><i>←</i></button>
  </div>`, { back: AGES_BACK(i) });
});
const AGES_BACK = (i) => `#/scout/${i}`;
// step 4: the players – of one league (l/<id>), a whole level (lv/<level>), the whole age group (l/all),
// every age group (all, from the search) or the players I marked (marked)
route(/^\/scout\/(?:(\d)\/(l|lv)\/([^/]+)|(all|marked))$/, async (m) => {
  const f = scoutState(), i = m[1] != null ? +m[1] : null, age = i != null ? SC_AGES[i] : null;
  const mode = age ? `${i}/${m[2]}/${m[3]}` : m[4];
  const leagueId = m[2] === 'l' && m[3] !== 'all' ? m[3] : '', levelOnly = m[2] === 'lv' ? decodeURIComponent(m[3]) : '';
  if (f.mode !== mode) { Object.assign(f, { mode, league: leagueId, show: 40 }); if (mode !== 'all') f.q = ''; }
  f.league = leagueId;
  const back = age ? (leagueId ? `#/scout/${i}/${encodeURIComponent((S.ui.scLv || {})[leagueId] || '')}` : levelOnly ? `#/scout/${i}/${encodeURIComponent(levelOnly)}` : `#/scout/${i}`) : '#/scout';
  if (!morphNext) shell(age || (mode === 'marked' ? 'שסימנתי' : 'כל השנתונים'), '<div class="spinner"></div>', { back });
  const A = f.adv || {};
  const all0 = age ? await scoutRows(age) : (await Promise.all(SC_AGES.map(scoutRows))).flat();
  const all = levelOnly ? all0.filter((r) => r.level === levelOnly) : all0;
  const { data: lgs } = age ? await sb.from('scout_leagues').select('league_id,name,level,last_scan').eq('age', age) : { data: [] };
  const order = { 'על': 0, 'לאומית': 1, 'ארצית': 2, 'אזורית': 3 };
  const leagues = (lgs || []).sort((x, y) => order[x.level] - order[y.level] || x.name.localeCompare(y.name, 'he'));
  S.ui.scLeagues = leagues;
  S.ui.scLv = Object.fromEntries(leagues.map((l) => [String(l.league_id), l.level]));
  const lg = leagues.find((l) => String(l.league_id) === leagueId);
  const title = age ? (lg ? `${age} · ${scLeagueShort(lg.name).replace(/^על$/, 'ליגת העל')}` : levelOnly ? `${age} · ${(SC_LEVELS.find(([v]) => v === levelOnly) || [, levelOnly])[1]}` : age) : (mode === 'marked' ? 'שסימנתי' : 'כל השנתונים');
  const backFix = age && leagueId ? (leagues.filter((l) => l.level === (lg || {}).level).length > 1 ? `#/scout/${i}/${encodeURIComponent((lg || {}).level)}` : `#/scout/${i}`) : back;
  const rows = all.filter((r) => (!f.league || String(r.league_id) === f.league) && (!f.up || r.up) && (mode !== 'marked' || r.flag || r.rating || r.note || r.pos)
    && (!f.marked || r.flag || r.rating || r.note || r.pos) && (!f.pos || (r.pos && (/כל התפקידים/.test(r.pos) || posCodes(r.pos).includes(posCodes(f.pos)[0]))))
    && r.apps >= (mode === 'marked' ? 1 : f.min) && (!f.q || (r.name || '').includes(f.q) || (r.team_name || '').includes(f.q))
    && (!A.by || String(r.birth_year) === A.by) && (!A.goals || r.goals >= +A.goals) && (!A.pct || (r.minutes_pct || 0) >= +A.pct)
    && (!A.apps || r.apps >= +A.apps) && (!A.starts || r.starts >= +A.starts) && (!A.level || r.level === A.level)
    && (!A.team || (r.team_name || '').includes(A.team)) && (!A.rating || (r.rating || 0) >= +A.rating) && (!A.upn || (r.upN || 0) >= +A.upn));
  // children's leagues: the site records no goals – a goals order would be meaningless there, so minutes % is used
  const noGoals = all.length > 0 && !all.some((r) => r.goals > 0);
  const sortBy = noGoals && f.sort === 'goals' ? 'pct' : f.sort;
  const key = { pct: (r) => (r.minutes_pct || 0) * 1000 + r.goals + (r.up ? 0.5 : 0), goals: (r) => r.goals * 1e7 + (r.up ? 1e6 : 0) + r.minutes, min: (r) => r.minutes, starts: (r) => r.starts * 1e5 + r.minutes }[sortBy];
  rows.sort((a, b) => key(b) - key(a));
  const shown = rows.slice(0, f.show);
  const hi = (k) => (sortBy === k ? ' sc-hi' : '');
  const stars = (n) => (n ? `<span class="sc-stars">${'★'.repeat(n)}</span>` : '');
  const card = (r, i) => {
    const pct = r.minutes_pct != null ? Math.round(r.minutes_pct) : null;
    return `<button class="sc-row${r.up ? ' up' : ''}" data-act="scOpen" data-id="${r.player_id}" data-lg="${r.league_id}">
      <span class="sc-rank">${i + 1}</span>
      <span class="sc-main">
        <span class="sc-name">${esc(r.name || '')}${stars(r.rating)}${r.note && !r.rating ? ' <span class="sc-note">📝</span>' : ''}</span>
        ${r.up ? `<span class="sc-uptag">⬆ שנתון מעל${r.upN ? ` ×${r.upN}` : ''}</span>` : ''}
        <span class="sc-sub">${r.pos ? `<span class="sc-pos">${esc(r.pos)}</span>` : ''}${esc(scTeam(r.team_name))} · ${esc(age ? scLeagueShort(r.league) : r.league)}${r.birth_year ? ` · ${r.birth_year}` : ''}</span>
        <span class="sc-bar"><i style="width:${Math.min(100, pct || 0)}%"></i></span>
      </span>
      <span class="sc-stat${hi('pct')}"><b>${pct != null ? pct + '%' : '–'}</b><small>דקות</small></span>
      <span class="sc-stat${hi('goals')}"><b>${r.goals}</b><small>שערים</small></span>
      <span class="sc-flag${r.flag ? ' on' : ''}" data-act="scFlag" data-id="${r.player_id}" role="button" aria-label="${r.flag ? 'הסרת סימון' : 'סימון שחקן'}">${r.flag ? '🔖' : '＋'}</span>
      <span class="sc-stat${hi('starts')}${hi('min')}"><b>${f.sort === 'min' ? r.minutes : `${r.starts}/${r.team_games}`}</b><small>${f.sort === 'min' ? 'דק׳' : 'בהרכב'}</small></span>
    </button>`;
  };
  const tags = scTags(f);
  const lgName = f.league ? scLeagueShort((leagues.find((l) => String(l.league_id) === f.league) || {}).name) : 'כל הליגות';
  const sortName = (SC_SORT.find(([v]) => v === sortBy) || [])[1];
  shell(title, `<div class="stack" style="gap:8px">
    ${lg ? `<div class="muted" style="font-size:12px">${esc(lg.name)}</div>` : ''}
    <div class="sc-controls">
      <button data-act="scPickSort"><small>מיון</small><b>${sortName}</b><i>▾</i></button>
      <button class="${tags.length ? 'on' : ''}" data-act="scAdv"><small>סינון</small><b>${tags.length ? `${tags.length} פעילים` : 'הכל'}</b><i>🎯</i></button>
    </div>
    ${tags.length ? `<div class="sc-advsum">${tags.map((t) => `<span>${esc(t)}</span>`).join('')}<button data-act="scAdvClear">ניקוי ✕</button></div>` : ''}
    ${noGoals ? '<div class="muted" style="font-size:12px">בליגות הילדים ההתאחדות לא רושמת שערים, לכן הרשימה ממוינת לפי אחוז דקות.</div>' : ''}
    <div class="sc-meta"><span><b>${rows.length}</b> שחקנים</span><button data-act="scHelp"><span class="sc-legend-up"></span>בשנתון מעל <b>ⓘ</b></button></div>
    ${shown.length ? `<div class="card sc-list">${shown.map(card).join('')}</div>
      ${rows.length > shown.length ? `<button class="btn2" data-act="scMore">עוד ${Math.min(40, rows.length - shown.length)} שחקנים (${shown.length} מתוך ${rows.length})</button>` : ''}`
    : `<div class="card muted" style="padding:16px;font-size:14px;line-height:1.6">${all.length ? (mode === 'marked' ? 'עוד לא סימנת שחקנים. בכרטיס של שחקן אפשר לדרג אותו, לבחור תפקיד ולכתוב הערה.' : 'אין שחקנים שמתאימים לסינון.') : 'הנתונים עוד לא נסרקו.'}</div>`}
  </div>`, { back: backFix, src: true });
});
const scTags = (f) => [...scAdvSummary(f.adv || {}), f.q && `"${f.q}"`, f.up && '⬆ שנתון מעל', f.marked && '★ שסימנתי', f.pos && `תפקיד: ${f.pos}`, f.min !== 3 && `${f.min}+ הופעות`].filter(Boolean);
actions.scPickLeague = () => {
  const f = S.ui.scoutF, ls = S.ui.scLeagues || [];
  const m = modal(`<div class="num" style="font-size:26px">ליגה</div>
    <div class="sc-picklist">${[['', 'כל הליגות'], ...ls.map((l) => [String(l.league_id), l.name])].map(([v, l]) => `<button class="${f.league === v ? 'on' : ''}" data-v="${v}">${esc(l)}${f.league === v ? '<i>✓</i>' : ''}</button>`).join('')}</div>`);
  m.querySelectorAll('[data-v]').forEach((b) => b.onclick = () => { f.league = b.dataset.v; f.show = 40; m.remove(); render(); });
};
actions.scPickSort = () => {
  const f = S.ui.scoutF;
  const desc = { goals: 'הכי הרבה שערים; בשוויון – מי שמשחק בשנתון מעל, ואחר כך לפי דקות', pct: 'אחוז הדקות מתוך הדקות של הקבוצה', min: 'סך הדקות ששיחק', starts: 'כמה פעמים פתח בהרכב' };
  const m = modal(`<div class="num" style="font-size:26px">מיון</div>
    <div class="sc-picklist">${SC_SORT.map(([v, l]) => `<button class="${f.sort === v ? 'on' : ''}" data-v="${v}"><span><b>${l}</b><small>${desc[v]}</small></span>${f.sort === v ? '<i>✓</i>' : ''}</button>`).join('')}</div>`);
  m.querySelectorAll('[data-v]').forEach((b) => b.onclick = () => { f.sort = b.dataset.v; f.show = 40; m.remove(); render(); });
};
actions.scHelp = () => modal(`<div class="num" style="font-size:28px">מה הסימנים אומרים</div>
  <div class="sc-help">
    <div><span class="sc-legend-up"></span><p><b>שורה צהובה + "⬆ משחק בשנתון מעל"</b> – שחקן צעיר מהשנתון של הליגה שהוא משחק בה: שנת הלידה שלו מאוחרת מזו של רוב שחקני הליגה, או שהוא משחק גם בשנתון המבוגר יותר. שחקן שמשחק בשני שנתונים מופיע ברשימה של השנתון שלו. אצל שחקנים עם אותה כמות שערים הוא מופיע ראשון.</p></div>
    <div><span style="color:#FFD400;font-size:18px">★★★</span><p><b>כוכבים</b> – הדירוג שנתת לשחקן בכרטיס שלו.</p></div>
    <div><span class="sc-pos" style="font-size:12px">חלוץ</span><p><b>תגית ירוקה</b> – התפקיד שבחרת לשחקן.</p></div>
    <div><span class="sc-bar" style="width:46px;margin:8px 0 0"><i style="width:70%"></i></span><p><b>פס ירוק</b> – אחוז הדקות ששיחק מתוך הדקות של הקבוצה.</p></div>
    <div><b class="num" style="font-size:20px;color:var(--lime)">6/7</b><p><b>בהרכב</b> – כמה פעמים פתח בהרכב מתוך משחקי הקבוצה.</p></div>
    <div><span>📝</span><p>כתבת הערת סקאוטינג על השחקן.</p></div>
  </div>
  <button class="btn2" data-close>סגירה</button>`);
const scAdvSummary = (A) => [A.upn && `${A.upn}+ פעמים בשנתון מעל`, A.by && `יליד ${A.by}`, A.level && `ליגת ${A.level}`, A.goals && `${A.goals}+ שערים`, A.pct && `${A.pct}%+ דקות`,
  A.apps && `${A.apps}+ הופעות`, A.starts && `${A.starts}+ בהרכב`, A.team && `קבוצה: ${A.team}`, A.rating && `${A.rating}+ ★`].filter(Boolean);
actions.scAdvClear = () => { Object.assign(S.ui.scoutF, { adv: {}, pos: '', min: 3, show: 40, up: false, marked: false, q: '' }); render(); };
actions.scAdv = () => scFilterSheet(() => render());
function scFilterSheet(after) {
  const f = scoutState(), A = f.adv || {};
  const years = [...new Set(Object.values(S.ui.scout?.cache || {}).flatMap((c) => c.rows).map((r) => r.birth_year).filter(Boolean))].sort();
  const box = (k, label, ph, type = 'number') => `<label class="sc-box"><span>${label}</span><input name="${k}" type="${type}" inputmode="${type === 'number' ? 'numeric' : 'text'}" placeholder="${ph}" value="${esc(A[k] || '')}"></label>`;
  const sel = (k, label, opts) => `<label class="sc-box"><span>${label}</span><select name="${k}"><option value="">הכל</option>${opts.map(([v, l]) => `<option value="${v}" ${String(A[k] || '') === String(v) ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`;
  const m = modal(`<div class="num" style="font-size:28px">סינון וחיפוש</div>
    <div class="muted" style="font-size:13px;margin-top:-6px">ממלאים רק את מה שחשוב לך – שאר התיבות נשארות ריקות.</div>
    <label class="sc-box" style="grid-column:1/-1"><span>שם שחקן או קבוצה</span><input name="_q" type="search" placeholder="חלק מהשם" value="${esc(f.q || '')}"></label>
    <div class="sc-toggles">
      <label class="sc-toggle up"><input type="checkbox" name="_up" ${f.up ? 'checked' : ''}><span>⬆ רק משחקים בשנתון מעל</span></label>
      <label class="sc-toggle"><input type="checkbox" name="_marked" ${f.marked ? 'checked' : ''}><span>★ רק שסימנתי</span></label>
    </div>
    <div class="sc-boxes">
      ${sel('by', 'שנת לידה', years.map((y) => [y, y]))}
      ${sel('level', 'רמת ליגה', [['על', 'על'], ['לאומית', 'לאומית'], ['ארצית', 'ארצית'], ['אזורית', 'אזורית (ילדים)']])}
      ${box('upn', 'פעמים בשנתון מעל לפחות', 'למשל 3')}
      ${box('goals', 'שערים לפחות', 'למשל 5')}
      ${box('pct', 'אחוז דקות לפחות', 'למשל 70')}
      ${box('apps', 'הופעות לפחות', 'למשל 5')}
      ${box('starts', 'פתח בהרכב לפחות', 'למשל 4')}
      ${box('team', 'קבוצה', 'חלק משם הקבוצה', 'text')}
      ${sel('rating', 'הדירוג שלי לפחות', [[1, '★'], [2, '★★'], [3, '★★★'], [4, '★★★★'], [5, '★★★★★']])}
      <label class="sc-box"><span>תפקיד (שסימנת)</span><select name="_pos"><option value="">הכל</option>${SC_POS.map((x) => `<option ${f.pos === x ? 'selected' : ''}>${x}</option>`).join('')}</select></label>
      <label class="sc-box"><span>מינימום הופעות ברשימה</span><select name="_min">${[1, 3, 5, 8].map((n) => `<option value="${n}" ${f.min === n ? 'selected' : ''}>${n}+</option>`).join('')}</select></label>
    </div>
    <button class="btn" data-go2>חיפוש</button>
    <button class="btn2" data-clear>ניקוי כל התיבות</button>
    <button class="btn2" data-close>ביטול</button>`);
  m.querySelector('[data-clear]').onclick = () => { m.querySelectorAll('input,select').forEach((x) => { if (x.type === 'checkbox') x.checked = false; else x.value = x.name === '_min' ? '3' : ''; }); };
  m.querySelector('[data-go2]').onclick = () => {
    const v = {}; m.querySelectorAll('[name]').forEach((x) => { if (x.name.startsWith('_')) return; const val = x.type === 'checkbox' ? x.checked : x.value.trim(); if (val) v[x.name] = val; });
    f.pos = m.querySelector('[name=_pos]').value; f.min = +m.querySelector('[name=_min]').value;
    f.q = m.querySelector('[name=_q]').value.trim(); f.up = m.querySelector('[name=_up]').checked; f.marked = m.querySelector('[name=_marked]').checked;
    f.adv = v; f.show = 40;
    m.remove(); after();
  };
}
actions.scFlag = async (el) => {
  const id = +el.dataset.id, pool = Object.values(S.ui.scout?.cache || {}).flatMap((c) => c.rows);
  const on = !pool.find((x) => x.player_id === id)?.flag;
  const { error } = await sb.from('scout_notes').upsert({ player_id: id, flag: on, updated_at: new Date().toISOString() }, { onConflict: 'agent_id,player_id' });
  if (error) return toast('שגיאה');
  for (const x of pool) if (x.player_id === id) x.flag = on;
  el.classList.toggle('on', on); el.textContent = on ? '🔖' : '＋'; toast(on ? 'סומן – נמצא ב"השחקנים שסימנתי"' : 'הסימון הוסר');
};
actions.scMore = () => { S.ui.scoutF.show += 40; const y = scrollY; render(); setTimeout(() => scrollTo(0, y), 120); };
actions.scOpen = async (el) => {
  const pool = Object.values(S.ui.scout?.cache || {}).flatMap((c) => c.rows);
  const r = pool.find((x) => String(x.player_id) === el.dataset.id && String(x.league_id) === el.dataset.lg); if (!r) return;
  const others = [];
  let rating = r.rating || 0, pos = r.pos || '';
  const pct = r.minutes_pct != null ? Math.round(r.minutes_pct) : null;
  const m = modal(`<div style="display:flex;align-items:center;gap:12px">
      <div class="sc-avatar">${esc(scInitials(r.name))}</div>
      <div style="flex:1;min-width:0"><div class="num" style="font-size:30px">${esc(r.name || '')}</div>
      <div class="muted" style="font-size:13px">${esc(scTeam(r.team_name))} · ${esc(r.league)}</div></div></div>
    <div style="display:flex;gap:6px;flex-wrap:wrap"><span class="sc-pill" data-shirt hidden></span>${r.pos ? `<span class="sc-pill" style="background:var(--lime);color:var(--bg)">${esc(r.pos)}</span>` : ''}${r.birth_year ? `<span class="sc-pill">יליד ${r.birth_year}</span>` : ''}${r.up ? `<span class="sc-pill sc-pill-up">⬆ שנתון מעל · ${esc(r.upWhy)}${r.upN ? ` · ${r.upN} פעמים` : ''}</span>` : ''}</div>
    <div class="sc-grid">
      <div><b>${pct != null ? pct + '%' : '–'}</b><small>מהדקות של הקבוצה</small></div>
      <div><b>${r.goals}</b><small>שערים</small></div>
      <div><b>${r.minutes}</b><small>דקות</small></div>
      <div><b>${r.apps}/${r.team_games}</b><small>הופעות</small></div>
      <div><b>${r.starts}</b><small>פתח בהרכב</small></div>
      <div><b><span class="sc-card y"></span>${r.yellow} <span class="sc-card r"></span>${r.red}</b><small>כרטיסים</small></div>
    </div>
    <div data-others></div>
    <div class="lbl">תפקיד (אפשר לסמן כמה)${posPicker('sc', posSelected(pos))}</div>
    <div class="lbl">הדירוג שלי<div data-stars class="sc-rate">${[1, 2, 3, 4, 5].map((n) => `<span data-n="${n}" class="${n <= rating ? 'on' : ''}">★</span>`).join('')}</div></div>
    <label class="lbl">הערות סקאוטינג<textarea class="field" name="note" rows="4" style="height:auto;padding-top:10px" placeholder="עמדה, רגל, יכולות, איפה ומתי לראות אותו…">${esc(r.note || '')}</textarea></label>
    <button class="btn" data-save>שמירה</button>
    <a class="btn2" style="display:flex;align-items:center;justify-content:center;text-decoration:none" href="${IFA_PLAYER(r.player_id)}" target="_blank" rel="noopener">הפרופיל באתר ההתאחדות ↗</a>
    <button class="btn2" data-close>סגירה</button>`);
  // his games in the other leagues (also in another age group)
  Promise.all([sb.from('scout_apps').select('minutes,goals,status,scout_games(league_id)').eq('player_id', r.player_id).in('status', ['starter', 'sub_in']),
    sb.from('scout_leagues').select('league_id,name')]).then(([a, l]) => {
    const el = m.querySelector('[data-others]'); if (!el || !a.data) return;
    const nm = Object.fromEntries((l.data || []).map((x) => [x.league_id, x.name])), t = {};
    for (const x of a.data) { const k = x.scout_games?.league_id; if (!k || k === r.league_id) continue; t[k] = t[k] || { apps: 0, min: 0, goals: 0 }; t[k].apps++; t[k].min += x.minutes; t[k].goals += x.goals; }
    const list = Object.entries(t);
    if (list.length) el.outerHTML = `<div class="card" style="padding:10px 12px;font-size:13px;line-height:1.6">משחק גם ב${list.map(([k, v]) => `<b>${esc(nm[k] || '')}</b>: ${v.apps} הופעות · ${v.min} דק׳ · ${v.goals} שערים`).join('<br>')}</div>`;
  });
  // shirt number: the one he wore most this season (and the latest one when it changes)
  sb.from('scout_apps').select('shirt,game_id').eq('player_id', r.player_id).not('shirt', 'is', null).order('game_id', { ascending: false }).then(({ data }) => {
    const el = m.querySelector('[data-shirt]'); if (!el || !data?.length) return;
    const cnt = {}; for (const x of data) cnt[x.shirt] = (cnt[x.shirt] || 0) + 1;
    const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0], last = data[0].shirt;
    el.textContent = `👕 חולצה ${top}${last !== top ? ` (במשחק האחרון ${last})` : ''}`; el.hidden = false;
  });
  const paint = () => m.querySelectorAll('[data-stars] span').forEach((x) => x.classList.toggle('on', +x.dataset.n <= rating));
  m.querySelectorAll('[data-stars] span').forEach((sp) => sp.onclick = () => { rating = +sp.dataset.n === rating ? 0 : +sp.dataset.n; paint(); });
  wirePosPickers(m);
  m.querySelector('[data-save]').onclick = async () => {
    const note = m.querySelector('[name=note]').value.trim();
    pos = posValue(posPicked(m, 'sc'));
    const res = rating || note || pos || r.flag ? await sb.from('scout_notes').upsert({ player_id: r.player_id, rating: rating || null, note: note || null, pos: pos || null, flag: !!r.flag, updated_at: new Date().toISOString() })
      : await sb.from('scout_notes').delete().eq('player_id', r.player_id);
    if (res.error) return toast('שגיאה בשמירה');
    for (const x of pool) if (x.player_id === r.player_id) { x.rating = rating || null; x.note = note || null; x.pos = pos || null; }
    m.remove(); toast('נשמר'); render();
  };
};

// ---------------------------------------------------------------- youth news (juniorleague.co.il)
route(/^\/news$/, async () => {
  if (!morphNext) shell('הודעות נוער', '<div class="spinner"></div>', { back: '#/alerts' });
  const { data } = await sb.from('youth_news').select('title,link,published_at,summary,relevant').order('published_at', { ascending: false }).limit(40);
  const items = data || [];
  shell('הודעות נוער', `<div class="stack" style="gap:8px">
    <div class="muted" style="font-size:12.5px;line-height:1.5">הפרסומים האחרונים של אתר ג'וניורליג (כדורגל נוער ומטה). הודעות על ביטולים, דחיות ושינויים מסומנות באדום ונשלחות גם כהתראה.</div>
    ${items.length ? items.map((n) => `<a class="card news-item${n.relevant ? ' hot' : ''}" href="${esc(n.link || '#')}" target="_blank" rel="noopener">
      <div style="display:flex;justify-content:space-between;gap:8px"><b>${n.relevant ? '❌ ' : ''}${esc(n.title)}</b><span class="muted" style="font-size:11px;flex-shrink:0">${n.published_at ? fmtDate(n.published_at.slice(0, 10)) : ''}</span></div>
      ${n.summary ? `<div class="muted" style="font-size:12.5px;line-height:1.5;margin-top:4px">${esc(n.summary)}</div>` : ''}
      ${n.link ? '<div class="ext-link">🔗 לפרסום המלא באתר ←</div>' : ''}</a>`).join('')
    : '<div class="card muted" style="padding:14px">עוד אין הודעות.</div>'}
    <div class="muted" style="font-size:11px">מקור: juniorleague.co.il · נבדק כל 10 דקות.</div>
  </div>`, { back: '#/alerts' });
});

// ---------------------------------------------------------------- calendar
// the agent's own entries + every game picked for "הלוח שלי" (read live from the board, so it is always in sync)
const MONTHS_HE = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
const isoDay = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return isoDay(d); };
const REMIND = [['', 'בלי תזכורת'], ['0', 'בזמן האירוע'], ['15', '15 דקות לפני'], ['30', 'חצי שעה לפני'], ['60', 'שעה לפני'], ['120', 'שעתיים לפני'], ['1440', 'יום לפני']];
function boardGames(from, to) {
  const out = [];
  for (const g of S.games) {
    if (!S.myGames.has(g.id) || g.game_date < from || g.game_date > to) continue;
    if (out.some((x) => x.g.id === g.id || sameGame(x.g, g))) continue;
    const ids = S.games.filter((x) => x.id === g.id || sameGame(x, g)).map((x) => x.id);
    out.push({ g, ps: S.players.filter((p) => teamGames(p).some((x) => ids.includes(x.id))) });
  }
  return out;
}
async function agendaBetween(from, to) {
  const { data } = await sb.from('agent_events').select('*').gte('event_date', from).lte('event_date', to).order('event_date').order('start_time', { nullsFirst: true });
  return data || [];
}
const hhmm = (t) => (t ? t.slice(0, 5) : '');
route(/^\/calendar(?:\?d=([\d-]+))?$/, async (m) => {
  const sel = m[1] || S.ui.calDay || todayIso(); S.ui.calDay = sel;
  const today = todayIso();
  const first = new Date(sel.slice(0, 7) + '-01T12:00:00');
  const gridStart = addDays(isoDay(first), -first.getDay());
  const last = new Date(first); last.setMonth(last.getMonth() + 1); last.setDate(0);
  const gridEnd = addDays(isoDay(last), 6 - last.getDay());
  if (!morphNext) shell('יומן', '<div class="spinner"></div>', { tab: 'calendar' });
  const evs = await agendaBetween(gridStart, gridEnd); S.ui.calEvents = evs;
  const games = boardGames(gridStart, gridEnd);
  /* contract ends from the players' contracts: on their day, grouped by type (6 club contracts ending 30/06 = one line) */
  const { data: ctr } = await sb.from('contracts').select('id,player_id,contract_type,end_date').not('end_date', 'is', null);
  const CT = { agent: 'חוזה עם הסוכן', club: 'חוזה עם המועדון', loan: 'הסכם השאלה' };
  const CT_PL = { agent: 'חוזים עם הסוכן', club: 'חוזים עם המועדון', loan: 'הסכמי השאלה' };
  const CT_TAG = { agent: 'סוכן', club: 'מועדון', loan: 'השאלה' };
  const ctTitle = (t, n) => n > 1 ? `סיום ${CT_PL[t]} · ${n} שחקנים` : `סיום ${CT[t]}`;
  const ends = (ctr || []).filter((c) => playerById(c.player_id)?.active !== false && playerById(c.player_id));
  const endsOn = (d) => { const by = {}; ends.filter((c) => c.end_date === d).forEach((c) => { (by[c.contract_type] = by[c.contract_type] || []).push(c); }); return Object.entries(by); };
  const soon = ends.filter((c) => c.end_date >= today).sort((a, b) => a.end_date.localeCompare(b.end_date));
  const daysTo = (d) => Math.round((new Date(d + 'T12:00:00') - new Date(today + 'T12:00:00')) / 864e5);
  const left = (n) => n === 0 ? 'היום' : n === 1 ? 'מחר' : n < 60 ? `בעוד ${n} ימים` : n < 365 ? `בעוד ${Math.round(n / 30.4)} חודשים` : `בעוד ${(n / 365).toFixed(1).replace('.0', '')} שנים`;
  const cells = [];
  for (let d = gridStart; d <= gridEnd; d = addDays(d, 1)) {
    const g = games.filter((x) => x.g.game_date === d).length, e = evs.filter((x) => x.event_date === d).length, c = ends.some((x) => x.end_date === d);
    cells.push(`<button class="cday${d.slice(0, 7) !== sel.slice(0, 7) ? ' out' : ''}${d === today ? ' today' : ''}${d === sel ? ' sel' : ''}" ${g || e || c ? `data-act="calDay" data-d="${d}"` : `data-go="#/calendar?d=${d}"`}>
      <span>${+d.slice(8)}</span><span class="cdots">${g ? '<i class="g"></i>' : ''}${e ? '<i class="e"></i>' : ''}${c ? '<i class="c"></i>' : ''}</span></button>`);
  }
  const prev = new Date(first); prev.setMonth(prev.getMonth() - 1);
  const next = new Date(first); next.setMonth(next.getMonth() + 1);
  // the selected day: games and entries by time (all-day / no time first)
  const itemsFor = (sel) => [
    ...games.filter((x) => x.g.game_date === sel).map((x) => ({ t: x.g.kickoff_time && x.g.kickoff_time.slice(0, 5) !== '00:00' ? hhmm(x.g.kickoff_time) : '', html: `
      <button class="row" style="width:100%;text-align:right;background:none;border-left:0;border-right:0;border-top:0;align-items:flex-start" data-act="game" data-p="${x.ps[0] ? x.ps[0].id : ''}" data-g="${x.g.id}">
        <div class="ctime">${x.g.kickoff_time && x.g.kickoff_time.slice(0, 5) !== '00:00' ? hhmm(x.g.kickoff_time) : '<span class="muted" style="font-size:10px">שעה טרם נקבעה</span>'}</div>
        <div style="flex:1;min-width:0"><div style="font-size:14px;font-weight:800">⚽ ${esc(x.g.home_team)} – ${esc(x.g.away_team)}</div>
        <div style="font-size:12px;margin-top:2px">${namesAge(x.ps, x.g)}</div>
        <div class="muted ell" style="font-size:11px">${x.g.competition === 'cup' ? 'גביע' : 'ליגה'}</div>
        <div class="vrow">${venueLine(x.g.venue)}</div></div></button>` })),
    ...evs.filter((x) => x.event_date === sel).map((x) => { const p = x.player_id && playerById(x.player_id); return { t: hhmm(x.start_time), html: `
      <button class="row" style="width:100%;text-align:right;background:none;border-left:0;border-right:0;border-top:0;align-items:flex-start" data-act="calEdit" data-id="${x.id}">
        <div class="ctime">${x.start_time ? hhmm(x.start_time) + (x.end_time ? `<div class="muted" style="font-size:11px;font-weight:600">עד ${hhmm(x.end_time)}</div>` : '') : '<span class="muted" style="font-size:11px">כל היום</span>'}</div>
        <div style="flex:1;min-width:0"><div style="font-size:14px;font-weight:800">${esc(x.title)}</div>
        ${x.location ? `<div class="ell" style="font-size:12px;margin-top:2px">📍 ${esc(x.location)}</div>` : ''}
        ${p ? `<div class="ell" style="font-size:12px">👤 ${esc(p.name)}</div>` : ''}
        ${x.notes ? `<div class="muted" style="font-size:12px;white-space:pre-line">${esc(x.notes)}</div>` : ''}
        ${x.remind_min != null ? `<div class="muted" style="font-size:11px">🔔 ${x.start_time ? esc((REMIND.find((r) => r[0] === String(x.remind_min)) || [, x.remind_min + ' דק׳ לפני'])[1]) : 'בבוקר, 08:00'}</div>` : ''}</div></button>` }; }),
    ...endsOn(sel).map(([t, cs]) => ({ t: '', html: `
      <div class="row" style="align-items:flex-start;background:rgba(255,149,0,.07)">
        <div class="ctime"><span style="font-size:18px">📄</span></div>
        <div style="flex:1;min-width:0"><div style="font-size:14px;font-weight:800">${ctTitle(t, cs.length)}</div>
        <div class="ctr-list">${cs.map((c) => { const p = playerById(c.player_id); return `<button class="ctr-row" data-go="#/player/${p.id}/contracts"><span>${esc(p.name)}</span><span class="muted">${esc(p.team_name || '')}</span><span class="ctr-go">‹</span></button>`; }).join('')}</div>
        <div style="font-size:12.5px;margin-top:4px;line-height:1.5;color:#E8C27A">${(CT_MEAN[t] || [])[cs.length > 1 ? 1 : 0] || ''}</div>
        <div class="muted" style="font-size:11.5px;margin-top:2px">${left(daysTo(sel))} · לחיצה על שם פותחת את החוזה</div></div></div>` })),
  ].sort((a, b) => (a.t || '').localeCompare(b.t || ''));
  const items = itemsFor(sel);
  /* the month at a glance: everything that happens in the shown month, day by day */
  const mStart = sel.slice(0, 7) + '-01', mEnd = isoDay(last);
  const mGames = games.filter((x) => x.g.game_date >= mStart && x.g.game_date <= mEnd);
  const mEvs = evs.filter((x) => x.event_date >= mStart && x.event_date <= mEnd);
  const mEnds = ends.filter((c) => c.end_date >= mStart && c.end_date <= mEnd);
  /* only contract ends here; games and entries show when the day is tapped */
  const mDays = [...new Set(mEnds.map((c) => c.end_date))].sort();
  const dayLine = (d) => {
    const rows = endsOn(d).flatMap(([t, cs]) => cs.map((c) => ({ t, p: playerById(c.player_id) }))).sort((a, b) => a.p.name.localeCompare(b.p.name, 'he'));
    const row = (r) => `<button class="msum-p" data-go="#/player/${r.p.id}/contracts"><span class="msum-tag t-${r.t}">${CT_TAG[r.t]}</span><span class="msum-name">${esc(r.p.name)}</span><span class="msum-go">‹</span></button>`;
    const SHOW = 4;
    return `<div class="msum-day"><button class="msum-dh" data-act="calDay" data-d="${d}"><b>${+d.slice(8)}/${+d.slice(5, 7)}</b> · יום ${dayName(d)} <span class="muted">· ${rows.length === 1 ? 'חוזה אחד מסתיים' : rows.length + ' חוזים מסתיימים'} · ${left(daysTo(d))}</span></button>
      ${rows.slice(0, SHOW).map(row).join('')}
      ${rows.length > SHOW ? `<details><summary class="msum-more">ועוד ${rows.length - SHOW} ▾</summary>${rows.slice(SHOW).map(row).join('')}</details>` : ''}</div>`;
  };
  const isCur = sel.slice(0, 7) === today.slice(0, 7);
  const monthCard = `<div class="card msum">
      <div class="msum-h"><b>📌 אירועים מיוחדים ${isCur ? 'החודש' : 'ב' + MONTHS_HE[first.getMonth()]}</b>
        <span class="muted"></span></div>
      ${mDays.length ? mDays.map(dayLine).join('') : `<div class="muted" style="font-size:13px;padding:4px 0">אין אירועים מיוחדים בחודש הזה.${soon[0] ? ` הסיום הקרוב: ${CT[soon[0].contract_type]} של ${esc(playerById(soon[0].player_id).name)} ב־${fmtDate(soon[0].end_date)} (${left(daysTo(soon[0].end_date))}).` : ''}</div>`}
    </div>`;
  S.ui.calItemsFor = itemsFor;
  shell('יומן', `<div class="stack">
    ${monthCard}

    <div class="calnav">
      <button class="icon" data-go="#/calendar?d=${isoDay(prev).slice(0, 7)}-01" aria-label="החודש הקודם">›</button>
      <div class="num" style="font-size:26px;flex:1;text-align:center">${MONTHS_HE[first.getMonth()]} ${first.getFullYear()}</div>
      <button class="icon" data-go="#/calendar?d=${isoDay(next).slice(0, 7)}-01" aria-label="החודש הבא">‹</button>
    </div>
    <div class="cal card">
      ${['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'].map((d) => `<div class="cdow">${d}</div>`).join('')}
      ${cells.join('')}
    </div>
    <div style="display:flex;gap:14px;font-size:12px" class="muted"><span><i class="cleg g"></i> משחק מהלוח שלי</span><span><i class="cleg e"></i> סידור שלך</span>${ends.length ? '<span><i class="cleg c"></i> סיום חוזה</span>' : ''}${sel !== today ? `<button data-go="#/calendar?d=${today}" style="margin-inline-start:auto;background:none;border:0;color:var(--lime);font-weight:700;font-size:12px">חזרה להיום</button>` : ''}</div>
    <p class="sec" style="margin:0">יום ${dayName(sel)} · ${fmtDateFull(sel)}</p>
    ${items.length ? `<div class="card" style="overflow:hidden">${items.map((x) => x.html).join('')}</div>` : '<div class="card muted" style="padding:14px;font-size:14px">אין סידורים ביום הזה.</div>'}
    <button class="btn" data-act="calAdd" data-d="${sel}">＋ סידור חדש ביום הזה</button>
    <div class="muted" style="font-size:12px;line-height:1.5">משחקים שמסמנים ב"לוח משחקים ← הלוח שלי" מופיעים כאן אוטומטית, ויורדים מהיומן כשמסירים אותם מהלוח.</div>
  </div>`, { tab: 'calendar' });
});
const CT_MEAN = {
  agent: ['ההסכם שלך כסוכן עם השחקן מסתיים ביום הזה. כדי להמשיך לייצג אותו צריך לחתום איתו הסכם חדש לפני כן.',
    'ההסכמים שלך כסוכן עם השחקנים האלה מסתיימים ביום הזה. כדי להמשיך לייצג אותם צריך לחתום איתם הסכמים חדשים לפני כן.'],
  club: ['החוזה של השחקן עם המועדון מסתיים ביום הזה. זה המועד לסגור חידוש או לתכנן מעבר למועדון אחר.',
    'החוזים של השחקנים האלה עם המועדונים מסתיימים ביום הזה. זה המועד לסגור חידושים או לתכנן מעברים למועדונים אחרים.'],
  loan: ['תקופת ההשאלה מסתיימת ביום הזה, והשחקן חוזר לקבוצה המשאילה – אלא אם יוסכם אחרת.',
    'תקופות ההשאלה מסתיימות ביום הזה, וכל שחקן חוזר לקבוצה שהשאילה אותו – אלא אם יוסכם אחרת.'],
};
/* a day in the calendar with something on it: a window with everything, written so it is clear what happens */
actions.calDay = (el) => {
  const d = el.dataset.d; S.ui.calDay = d;
  if (location.hash !== `#/calendar?d=${d}`) history.replaceState(null, '', `#/calendar?d=${d}`);
  render();
  const items = S.ui.calItemsFor ? S.ui.calItemsFor(d) : [];
  if (!items.length) return;
  const md = modal(`<div class="num" style="font-size:26px">יום ${dayName(d)} · ${fmtDateFull(d)}</div>
    <div class="muted" style="font-size:13px;margin-top:-6px">${items.length === 1 ? 'אירוע אחד' : items.length + ' אירועים'} ביום הזה</div>
    <div class="card" style="overflow:hidden">${items.map((x) => x.html).join('')}</div>
    <button class="btn2" data-act="calAdd" data-d="${d}">＋ סידור חדש ביום הזה</button>
    <button class="btn" data-close>סגירה</button>`);
  md.addEventListener('click', (e) => { if (e.target.closest('[data-go],[data-act="game"],[data-act="calEdit"],[data-act="calAdd"]')) md.remove(); });
};
function calForm(ev, date) {
  const players = [...S.players].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'he') : a.kind === 'mine' ? -1 : 1));
  const allDay = ev ? !ev.start_time : false;
  const m = modal(`<div class="num" style="font-size:28px">${ev ? 'עריכת סידור' : 'סידור חדש'}</div>
    <label class="lbl">מה<input class="field" name="title" value="${esc(ev?.title || '')}" placeholder="למשל: פגישה עם מנהל מקצועי"></label>
    <label class="lbl">תאריך<input class="field" type="date" name="event_date" value="${esc(ev?.event_date || date)}"></label>
    <label style="display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600"><input type="checkbox" name="allday" ${allDay ? 'checked' : ''} style="width:18px;height:18px"> כל היום (בלי שעה)</label>
    <div data-times class="grid2" style="${allDay ? 'display:none' : ''}">
      <label class="lbl">משעה<input class="field" type="time" name="start_time" value="${esc(hhmm(ev?.start_time) || '10:00')}"></label>
      <label class="lbl">עד שעה<input class="field" type="time" name="end_time" value="${esc(hhmm(ev?.end_time))}"></label></div>
    <label class="lbl">מקום<input class="field" name="location" value="${esc(ev?.location || '')}" placeholder="לא חובה"></label>
    <label class="lbl">שחקן קשור<select class="field" name="player_id"><option value="">—</option>${players.map((p) => `<option value="${p.id}" ${ev?.player_id === p.id ? 'selected' : ''}>${esc(p.name)}${p.kind === 'tracked' ? ' (במעקב)' : ''}</option>`).join('')}</select></label>
    <label class="lbl">תזכורת<select class="field" name="remind_min">${REMIND.map(([v, l]) => `<option value="${v}" ${String(ev ? (ev.remind_min ?? '') : '60') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <div class="muted" data-allnote style="font-size:12px;margin-top:-6px;${allDay ? '' : 'display:none'}">בסידור של כל היום התזכורת נשלחת ב־08:00 בבוקר של אותו יום.</div>
    <label class="lbl">הערות<textarea class="field" name="notes" rows="3" style="height:auto;padding-top:10px">${esc(ev?.notes || '')}</textarea></label>
    <button class="btn" data-save>שמירה</button>
    ${ev ? '<button class="btn2" data-del style="color:var(--red)">מחיקה</button>' : ''}
    <button class="btn2" data-close>ביטול</button>`);
  const ad = m.querySelector('[name=allday]');
  ad.onchange = () => { m.querySelector('[data-times]').style.display = ad.checked ? 'none' : ''; m.querySelector('[data-allnote]').style.display = ad.checked ? '' : 'none'; };
  m.querySelector('[data-save]').onclick = async (e) => {
    const v = (n) => m.querySelector(`[name=${n}]`).value.trim();
    if (!v('title')) return toast('כתוב מה הסידור');
    if (!v('event_date')) return toast('בחר תאריך');
    const row = { title: v('title'), event_date: v('event_date'), start_time: ad.checked ? null : v('start_time') || null, end_time: ad.checked ? null : v('end_time') || null,
      location: v('location') || null, notes: v('notes') || null, player_id: v('player_id') ? +v('player_id') : null, remind_min: v('remind_min') === '' ? null : +v('remind_min'), updated_at: new Date().toISOString() };
    if (row.start_time && row.end_time && row.end_time <= row.start_time) return toast('שעת הסיום לפני שעת ההתחלה');
    e.target.disabled = true;
    const r = ev ? await sb.from('agent_events').update(row).eq('id', ev.id) : await sb.from('agent_events').insert(row);
    if (r.error) { e.target.disabled = false; return toast('שגיאה בשמירה'); }
    m.remove(); toast('נשמר ביומן'); S.ui.calDay = row.event_date; const to = `#/calendar?d=${row.event_date}`; if (location.hash === to) render(); else go(to);
  };
  if (ev) m.querySelector('[data-del]').onclick = async () => {
    if (!confirm('למחוק את הסידור מהיומן?')) return;
    await sb.from('agent_events').delete().eq('id', ev.id); m.remove(); toast('נמחק'); render();
  };
}
actions.calAdd = (el) => calForm(null, el.dataset.d || todayIso());
actions.calEdit = (el) => calForm((S.ui.calEvents || []).find((x) => String(x.id) === el.dataset.id), null);
async function loadCalHint() {
  const el = document.getElementById('calNext'); if (!el) return;
  const today = todayIso();
  const evs = await agendaBetween(today, addDays(today, 60));
  const games = boardGames(today, addDays(today, 60));
  const tday = evs.filter((x) => x.event_date === today).length + games.filter((x) => x.g.game_date === today).length;
  if (tday) { el.textContent = `היום: ${tday === 1 ? 'סידור אחד' : tday + ' סידורים'}`; el.style.color = 'var(--lime)'; el.classList.remove('muted'); return; }
  const nxt = [...evs.map((x) => ({ d: x.event_date, t: x.title })), ...games.map((x) => ({ d: x.g.game_date, t: `${x.g.home_team} – ${x.g.away_team}` }))].sort((a, b) => a.d.localeCompare(b.d))[0];
  if (nxt) el.textContent = `הבא: ${nxt.t} · יום ${dayName(nxt.d)} ${fmtDate(nxt.d)}`;
}

route(/^\/alerts$/, async () => {
  const t = S.ui.alertsTab || 'all';
  shell('מרכז התראות', `<div class="stack">
    <div class="seg"><button class="${t === 'all' ? 'on' : ''}" data-act="alertsTab" data-t="all">כל ההתראות</button><button class="${t === 'imp' ? 'on' : ''}" data-act="alertsTab" data-t="imp">⭐ התראות חשובות</button></div>
    <div class="muted" style="font-size:12px">${t === 'all' ? 'התראות המחזור הנוכחי (שני עד ראשון). בסוף כל מחזור הן נמחקות – החשובות נשמרות בלשונית השנייה.' : 'חוזים שמסתיימים, השאלות, החלפת מאמן או קבוצה, דקות בחוזה, שחקן שלא שותף במשחקים.'}</div>
    <button class="htile" data-go="#/news"><span class="htile-ic" style="font-size:20px">📢</span><span style="flex:1;min-width:0"><b>הודעות נוער – ביטולים ושינויים</b><span class="htile-sub muted">הפרסומים האחרונים של אתר ג'וניורליג</span></span><span class="htile-go">←</span></button>
    <div id="alist" class="stack"><div class="spinner"></div></div></div>`, { back: true });
  const imp = `(${IMPORTANT.join(',')})`;
  let q = sb.from('notifications').select('*').or(`scheduled_for.is.null,scheduled_for.lte.${new Date().toISOString()}`);
  q = t === 'imp' ? q.in('kind', IMPORTANT) : q.not('kind', 'in', imp);
  const { data } = await q.order('created_at', { ascending: false }).limit(200);
  const list = (data || []).sort((x, y) => new Date(y.scheduled_for || y.created_at) - new Date(x.scheduled_for || x.created_at));
  const al = document.getElementById('alist'); if (!al) return;
  al.innerHTML = list.map(alertCard).join('') || `<div class="card muted" style="padding:14px;font-size:14px">${t === 'imp' ? 'אין כרגע התראות חשובות.' : 'אין התראות במחזור הנוכחי.'}</div>`;
  if (S.unread) { await sb.from('notifications').update({ read_at: new Date().toISOString() }).is('read_at', null).or(`scheduled_for.is.null,scheduled_for.lte.${new Date().toISOString()}`); S.unread = 0; }
});
actions.alertsTab = (el) => { S.ui.alertsTab = el.dataset.t; render(); };

// ---------------------------------------------------------------- policies (alerts + assistant)
const BOT_POLICY = [
  ['הוספת שחקן', 'הדבקת קישור לפרופיל באתר ההתאחדות ובחירה: שחקנים שלי או במעקב. כל הנתונים, כולל עונות קודמות, נטענים אוטומטית תוך כ־20 דקות.'],
  ['עדכון פרטי שחקן', 'עמדה, רגל חזקה, תאריך לידה מלא, יום הולדת של המאמן, והעברה בין שחקנים שלי למעקב.'],
  ['בישולים ומשחקים שלא נספרים', 'הוספת בישול למשחק, וסימון משחק שלא ייספר בחישוב דקות החוזה (פציעה, נבחרת, הרחקה).'],
  ['סרטונים ותמונות', 'צירוף קובץ ושיוך לשחקן, עם המשחק ומהות הפעולה. עד כ־50MB לקובץ.'],
  ['חוזים', 'קריאת חוזה (PDF, Word או צילום) ומילוי טופס החוזה לאישורך. שום דבר לא נשמר בלי אישור.'],
  ['שאלות על חוזים', 'תאריכי סיום, אחוז דקות, עמלה, שכר וכל סעיף בחוזה ששמור במערכת.'],
  ['הערות ואנשי קשר', 'הוספת הערה (ממי ולמי) ואיש קשר עם טלפון.'],
  ['הסרת שחקן', 'רק אחרי אישור מפורש שלך בשיחה. הנתונים נשמרים.'],
  ['מה העוזר לא עושה', 'לא משנה נתונים שמגיעים מאתר ההתאחדות (משחקים, דקות, שערים, כרטיסים) – הם מתעדכנים אוטומטית.'],
];
// on/off switch for one kind of alert: a yellow bell when on, an empty bell when off
const BELL = (on) => `<svg width="20" height="20" viewBox="0 0 24 24" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`;
const alertOn = (k) => !(S.alertOff || new Set()).has(k);
const bellSwitch = (k) => `<button class="abell ${alertOn(k) ? 'on' : ''}" data-act="alertToggle" data-k="${k}" aria-pressed="${alertOn(k)}" aria-label="${alertOn(k) ? 'כיבוי ההתראה' : 'הדלקת ההתראה'}">${BELL(alertOn(k))}</button>`;
async function loadAlertSwitches() {
  const { data } = await sb.from('alert_settings').select('key,enabled');
  S.alertOff = new Set((data || []).filter((r) => !r.enabled).map((r) => r.key));
}
actions.alertToggle = async (el) => {
  const k = el.dataset.k, on = !alertOn(k);
  const { error } = await sb.rpc('set_alert_enabled', { k, on_: on });
  if (error) return toast('השינוי לא נשמר');
  on ? S.alertOff.delete(k) : S.alertOff.add(k);
  el.outerHTML = bellSwitch(k);
  toast(on ? '🔔 ההתראה הודלקה' : '🔕 ההתראה כובתה');
};
// the IFA regulations an agent needs for transfers (links to the official PDFs on the IFA site)
const IFA = 'https://www.football.org.il/files/';
const REGS = [
  ['📋 תקנון הרישום', 'נובמבר 2026', 'תקופות הרישום (חלונות ההעברות), רישום שחקן בקבוצה, השאלות ומגבלות. הבסיס של כל העברה.', IFA + 'takanon/2026/%D7%AA%D7%A7%D7%A0%D7%95%D7%9F%20%D7%94%D7%A8%D7%99%D7%A9%D7%95%D7%9D%20-%20%D7%A0%D7%95%D7%91%D7%9E%D7%91%D7%A8%202026.pdf'],
  ['🧒 תקנון מעמד והעברות שחקנים קטינים', 'אוגוסט 2026', 'העברות של שחקנים עד גיל 17: מגבלות, פיצוי ותגמול לקבוצה המעבירה, כמה שחקנים קבוצה יכולה לקלוט.', IFA + '%D7%AA%D7%A7%D7%A0%D7%95%D7%9F%20%D7%9E%D7%A2%D7%9E%D7%93%20%D7%95%D7%94%D7%A2%D7%91%D7%A8%D7%95%D7%AA%20%D7%A9%D7%9C%20%D7%A9%D7%97%D7%A7%D7%A0%D7%99%D7%9D%20%D7%A7%D7%98%D7%99%D7%A0%D7%99%D7%9D%20%20-%20%D7%90%D7%95%D7%92%D7%95%D7%A1%D7%98%202026.pdf'],
  ['🤝 תקנון סוכני כדורגל', 'יולי 2026', 'החובות והזכויות של סוכן: רישיון, הסכמי ייצוג ועמלות.', IFA + 'takanon/negisim/%D7%AA%D7%A7%D7%A0%D7%95%D7%9F%20%D7%A1%D7%95%D7%9B%D7%A0%D7%99%20%D7%9B%D7%93%D7%95%D7%A8%D7%92%D7%9C%20-%20%D7%99%D7%95%D7%9C%D7%99%202026%20(%D7%A1%D7%95%D7%A4%D7%99%20%D7%94%D7%91%D7%94%D7%A8%D7%95%D7%AA).pdf'],
  ['💰 תקנון בקרת התקציבים', 'יולי 2026', 'הסכמי שחקנים בליגת העל ובליגה הלאומית: טופס ההסכם, אישור הרשות לבקרת תקציבים, תקציבי הקבוצות ועונשים.', IFA + 'takanon/negisim/%D7%AA%D7%A7%D7%A0%D7%95%D7%9F%20%D7%91%D7%A7%D7%A8%D7%AA%20%D7%AA%D7%A7%D7%A6%D7%99%D7%91%D7%99%D7%9D%20-%20%D7%99%D7%95%D7%9C%D7%99%202026.pdf'],
  ['📑 תקנון פיקוח ובקרה ליגה א\'', 'יולי 2026', "הסכמי שחקנים ותשלומים בליגה א': חובות הקבוצות והשחקנים, תקרת שכר, בטוחות ודיווחים.", IFA + 'takanon/negisim/%D7%AA%D7%A7%D7%A0%D7%95%D7%9F%20%D7%A4%D7%99%D7%A7%D7%95%D7%97%20%D7%95%D7%91%D7%A7%D7%A8%D7%94%20%D7%9C%D7%99%D7%92%D7%94%20%D7%90%20-%20%D7%99%D7%95%D7%9C%D7%99%202026.pdf'],
  ['⚖️ תקנון המוסד ליישוב מחלוקות', 'ספטמבר 2026', 'סכסוכים בין שחקנים, קבוצות וסוכנים: המוסד לבוררות וגישור, סדרי הדין והמוסד למעמד השחקן.', IFA + 'takanon/2026/%D7%AA%D7%A7%D7%A0%D7%95%D7%9F%20%D7%94%D7%9E%D7%95%D7%A1%D7%93%20%D7%9C%D7%99%D7%99%D7%A9%D7%95%D7%91%20%D7%9E%D7%97%D7%9C%D7%95%D7%A7%D7%95%D7%AA%20-%20%D7%A1%D7%A4%D7%98%D7%9E%D7%91%D7%A8%202026.pdf'],
];
const regsList = () => `<div class="card">${REGS.map(([t, d, about, url]) => `<a class="row" href="${url}" target="_blank" rel="noopener" style="color:inherit;text-decoration:none;align-items:center;gap:12px">
  <span style="flex:1;min-width:0"><span style="display:block;font-weight:700">${t}</span><span class="muted" style="font-size:12px">עדכון ${d}</span><span style="display:block;font-size:13px;line-height:1.45;margin-top:3px">${about}</span></span>
  <span class="pill up" style="white-space:nowrap">פתיחה ↗</span></a>`).join('')}</div>
  <a class="btn2" href="https://www.football.org.il/association/aboutassociation/rules/" target="_blank" rel="noopener" style="display:flex;align-items:center;justify-content:center;text-decoration:none;color:inherit">כל התקנונים באתר ההתאחדות ↗</a>`;
const policyList = (list) => `<div class="card">${list.map(([t, d, k], i) => `<div class="row" style="align-items:flex-start;justify-content:flex-start;gap:10px"><span class="num" style="width:28px;font-size:30px;color:var(--lime);text-align:center;flex-shrink:0">${i + 1}</span><div style="flex:1;min-width:0"><div style="font-weight:700">${t}</div><div class="muted" style="font-size:13px;line-height:1.45">${d}</div></div>${k ? bellSwitch(k) : ''}</div>`).join('')}</div>`;
route(/^\/policy$/, async () => {
  if (!S.alertOff) await loadAlertSwitches();
  const t = S.ui.policyTab || 'alerts';
  shell('מדיניות', `<div class="stack">
    <div class="seg"><button class="${t === 'alerts' ? 'on' : ''}" data-act="policyTab" data-t="alerts">התראות שוטפות</button><button class="${t === 'imp' ? 'on' : ''}" data-act="policyTab" data-t="imp">⭐ התראות חשובות</button><button class="${t === 'bot' ? 'on' : ''}" data-act="policyTab" data-t="bot">עוזר</button></div>
    ${t === 'bot' ? '' : '<div class="muted" style="font-size:12px">🔔 צהוב – ההתראה פעילה. לחיצה על הפעמון מכבה או מדליקה אותה.</div>'}
    ${policyList((t === 'bot' ? BOT_POLICY : t === 'imp' ? POLICY_IMP : POLICY).filter((r) => S.me?.is_admin || r[2] !== 'token'))}
  </div>`, { tab: 'policy' });
});
actions.policyTab = (el) => { S.ui.policyTab = el.dataset.t; render(); };

// ---------------------------------------------------------------- settings & push
route(/^\/legal$/, () => {
  shell('מקורות מידע וזכויות יוצרים', `<div class="stack"><div class="card legal" style="padding:16px">
    <h3>מקורות המידע</h3>
    <p><b>נתוני משחקים, שחקנים, קבוצות וליגות</b> – מתוך האתר הרשמי של ההתאחדות לכדורגל בישראל (football.org.il). הנתונים מתעדכנים אוטומטית ועלולים להתעכב או לכלול אי-דיוקים; הנתונים הרשמיים הם אלה שבאתר ההתאחדות.</p>
    <p><b>תקנוני ההתאחדות</b> – תקנון הרישום, תקנון מעמד והעברות שחקנים קטינים, תקנון סוכני כדורגל, תקנון בקרת התקציבים, תקנון פיקוח ובקרה ליגה א' ותקנון המוסד ליישוב מחלוקות. הקישורים מובילים לקבצים הרשמיים באתר ההתאחדות, והנוסח המחייב הוא הנוסח הרשמי שם.</p>
    <p><b>תמונות שחקנים וסמלי קבוצות</b> – מוצגים לצורך זיהוי בלבד.</p>
    <h3>זכויות יוצרים וסימני מסחר</h3>
    <p>כל הזכויות בתקנונים, בנתונים ובתכנים שמקורם בהתאחדות לכדורגל בישראל שמורות להתאחדות. שמות הקבוצות, סמליהן וסימני המסחר שלהן הם של בעליהם.</p>
    <p>האפליקציה אינה קשורה להתאחדות לכדורגל בישראל או לקבוצות, אינה פועלת מטעמן ואינה מאושרת על ידן.</p>
    <h3>הסרת תוכן</h3>
    <p>בעל זכויות הסבור שתוכן כלשהו באפליקציה פוגע בזכויותיו מוזמן לפנות אלינו, והתוכן ייבדק ויוסר במידת הצורך.</p>
  </div></div>`, { back: '#/settings', tab: 'settings' });
});
// "all of today's reports are ready" opens today's game reports
route(/^\/reports(?:\?aud=(\w+))?$/, async (m) => {
  const aud = m[1] || 'mine';
  if (!morphNext) shell('דוחות היום', '<div class="spinner"></div>', { back: true, src: true });
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const { data } = await sb.from('notifications').select('*').eq('kind', 'report').eq('audience', aud).gte('created_at', start.toISOString()).order('created_at', { ascending: false });
  const el = document.querySelector('main'); if (!el || !location.hash.startsWith('#/reports')) return;
  el.innerHTML = `<div class="stack"><div class="seg"><button class="${aud === 'mine' ? 'on' : ''}" data-go="#/reports?aud=mine">שחקנים שלי</button><button class="${aud === 'tracked' ? 'on' : ''}" data-go="#/reports?aud=tracked">שחקנים במעקב</button></div>
    ${(data || []).length ? data.map(alertCard).join('') : '<div class="card muted" style="padding:14px">אין עדיין דוחות משחק היום.</div>'}</div>${SRC_NOTE}`;
});
route(/^\/settings$/, async () => {
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  const { data: subs } = await sb.from('push_subscriptions').select('id,device_label,created_at');
  const { data: last } = await sb.from('app_state').select('value').eq('key', 'last_sync').maybeSingle();
  shell('הגדרות', `<div class="stack">
    <p class="sec">התראות לטלפון</p>
    ${!standalone ? `<div class="card" style="padding:14px;font-size:14px;line-height:1.6">כדי לקבל התראות לטלפון, צריך קודם להתקין את האפליקציה במסך הבית.</div><button class="btn" data-act="showInstall">📲 איך מתקינים במסך הבית</button>`
    : `<div class="card" style="padding:14px;font-size:14px">${perm === 'granted' && subs?.length ? '✅ ההתראות פעילות במכשיר הזה.' : 'ההתראות עדיין לא הופעלו במכשיר הזה.'}</div>
       <button class="btn" data-act="enablePush">${perm === 'granted' && subs?.length ? 'חיבור מחדש של ההתראות' : 'הפעלת התראות'}</button>
       ${perm === 'granted' && subs?.length ? '<button class="btn2" data-act="testPush">🔔 שליחת התראת בדיקה</button>' : ''}`}
    <div class="muted" style="font-size:12px">מכשירים רשומים: ${subs?.length || 0}</div>
    <p class="sec">סנכרון מול ההתאחדות</p>
    <div class="card" style="padding:14px;font-size:14px">עדכון אחרון: ${last?.value?.at ? new Date(last.value.at + 'Z').toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' }) : '-'}<br><span class="muted" style="font-size:12px">הנתונים מתעדכנים אוטומטית כל 10 דקות.</span></div>
    ${S.me ? `<p class="sec">החשבון שלי</p><div class="card" style="padding:14px;font-size:14px">${esc(S.me.name || '')}<br><span class="muted" style="font-size:12.5px">${esc(S.me.email || '')}${S.me.is_admin ? ' · מנהל' : ''}</span>${S.me.access_until ? `<br><span style="font-size:12.5px;color:var(--amber)">הגישה בתוקף עד ${fmtDateFull(S.me.access_until)}</span>` : ''}</div>` : ''}
    ${S.me?.is_admin ? '<button class="btn" data-go="#/agents">👥 ניהול סוכנים</button>' : ''}
    <button class="btn2" data-act="changePassword">שינוי סיסמה</button>
    <button class="btn2" data-go="#/legal">מקורות מידע וזכויות יוצרים</button>
    <button class="btn2" data-act="logout">התנתקות</button>
  </div>`, { tab: 'settings' });
});

// ---------------------------------------------------------------- agents (admin only)
async function agentsCall(body) {
  const { data, error } = await sb.functions.invoke('agents', { body: { ...body, redirect: location.origin } });
  if (error) { let m = ''; try { m = (await error.context.json()).error; } catch { /* no body */ } throw new Error(m || 'לא הצלחתי. נסה שוב.'); }
  return data;
}
// the invitation / new-password code, sent by the admin on WhatsApp together with the app's address
function shareCodeModal(title, name, email, code, days, isNew) {
  const link = `${location.origin}/?welcome=1`;
  const text = isNew
    ? `שלום ${name}, הוזמנת לאפליקציית SF לסוכני שחקנים ⚽\n\n1. פתח את הקישור ובחר אייפון או אנדרואיד – יופיעו הוראות התקנה קצרות.\n2. אחרי ההתקנה פתח את האפליקציה מהאייקון ולחץ "כניסה ראשונה עם קוד".\n\nמייל: ${email}\nקוד: ${code}\n(הקוד תקף ${days} ימים)\n\n${link}`
    : `קוד לבחירת סיסמה חדשה באפליקציית SF לסוכני שחקנים:\nבמסך הכניסה לחץ "כניסה עם קוד", כתוב את המייל ואת הקוד, ובחר סיסמה חדשה.\n\nמייל: ${email}\nקוד: ${code}\n(תקף ${days} ימים)`;
  const m = modal(`<h3 style="margin:0 0 6px">${title}</h3>
    <div class="muted" style="font-size:13px;line-height:1.6;margin-bottom:10px">שלח ל${esc(name)} את ההודעה (עם הקישור, המייל והקוד). הקוד תקף ${days} ימים ופועל פעם אחת. ${isNew ? 'הוא מתקין את האפליקציה, ובפעם הראשונה נכנס עם המייל והקוד ובוחר סיסמה.' : 'הוא בוחר איתו סיסמה חדשה.'}</div>
    <div class="card" style="padding:14px;text-align:center;margin-bottom:10px"><div class="muted" style="font-size:12px">קוד</div><div class="num" style="font-size:40px;letter-spacing:3px;direction:ltr">${esc(code)}</div><div class="muted" style="font-size:12.5px;direction:ltr">${esc(email)}</div></div>
    <a class="btn" href="https://wa.me/?text=${encodeURIComponent(text)}" target="_blank" rel="noopener" style="display:flex;align-items:center;justify-content:center;text-decoration:none">💬 שליחה בוואטסאפ</a>
    <button class="btn2" id="cpmsg">📋 העתקת ההודעה</button>
    <button class="btn2" data-close>סגירה</button>`);
  m.querySelector('#cpmsg').onclick = async () => { try { await navigator.clipboard.writeText(text); toast('ההודעה הועתקה ✅'); } catch { toast('לא הצלחתי להעתיק'); } };
}
route(/^\/agents$/, async () => {
  if (!S.me?.is_admin) { location.hash = '#/settings'; return; }
  if (!morphNext) shell('ניהול סוכנים', '<div class="spinner"></div>', { back: true });
  let list = [];
  try { list = (await agentsCall({ action: 'list' }))?.agents || []; } catch (e) { return shell('ניהול סוכנים', `<div class="card" style="padding:14px">${esc(e.message)}</div>`, { back: true }); }
  if (!location.hash.startsWith('#/agents')) return;
  const row = (a) => `<div class="card" style="padding:12px 14px;display:flex;flex-direction:column;gap:6px;${a.disabled ? 'opacity:.6' : ''}">
    <div style="display:flex;justify-content:space-between;gap:8px;align-items:center"><b>${esc(a.name || a.email)}</b><span class="muted" style="font-size:12px">${a.is_admin ? 'מנהל' : a.disabled ? 'מושבת' : accessState(a).over ? 'הגישה הסתיימה' : 'פעיל'} · ${a.players} שחקנים</span></div>
    <span class="muted" style="font-size:12.5px;direction:ltr;text-align:right">${esc(a.email || '')}</span>
    ${a.is_admin ? '' : `<span style="font-size:12.5px;${accessState(a).warn ? 'color:var(--amber)' : ''}">${accessState(a).text}</span>`}
    ${a.is_admin ? '' : `<div style="display:flex;gap:6px;flex-wrap:wrap">
      <button class="btn2" style="flex:1;min-width:120px" data-act="agentAccess" data-u="${a.user_id}" data-n="${esc(a.name || a.email)}" data-until="${a.access_until || ''}">⏳ תקופת גישה</button>
      <button class="btn2" style="flex:1;min-width:120px" data-act="agentReset" data-u="${a.user_id}" data-n="${esc(a.name || a.email)}">🔑 קוד לסיסמה חדשה</button>
      <button class="btn2" style="flex:1;min-width:120px" data-act="${a.disabled ? 'agentEnable' : 'agentDisable'}" data-u="${a.user_id}" data-n="${esc(a.name || a.email)}">${a.disabled ? '↩️ החזרת גישה' : '⛔ השבתה'}</button></div>`}
  </div>`;
  shell('ניהול סוכנים', `<div class="stack">
    <div class="card" style="padding:14px;display:flex;flex-direction:column;gap:8px">
      <b>הזמנת סוכן חדש</b>
      <label class="lbl">שם<input class="field" id="agName" placeholder="למשל: יוסי כהן"></label>
      <label class="lbl">מייל<input class="field" id="agEmail" type="email" inputmode="email" dir="ltr" placeholder="name@example.com"></label>
      <span class="lbl">תקופת גישה</span>
      ${accessPicker('agAccess', 'month')}
      <button class="btn" data-act="agentInvite">יצירת הזמנה</button>
      <span class="muted" style="font-size:12px;line-height:1.6">כל סוכן רואה רק את השחקנים, החוזים, אנשי הקשר וההתראות שלו. הנתונים מההתאחדות (משחקים, טבלאות, סקאוטינג ותקנונים) משותפים לכולם.</span>
    </div>
    <p class="sec">הסוכנים (${list.length})</p>
    ${list.map(row).join('')}
  </div>`, { back: true });
});
// access period: no limit / a week / two weeks / a month / 3 months / up to a date. The agent can enter up to and
// including that day; the day after, he can no longer enter and gets no alerts (nothing to remember for the admin).
const ACCESS = [['none', 'ללא הגבלה'], ['week', 'שבוע'], ['2weeks', 'שבועיים'], ['month', 'חודש'], ['3months', '3 חודשים'], ['date', 'עד תאריך']];
function accessPicker(id, def, until) {
  const cur = until ? 'date' : def;
  return `<div class="acc-pick" id="${id}">${ACCESS.map(([k, l]) => `<button type="button" class="acc-opt ${k === cur ? 'on' : ''}" data-k="${k}">${l}</button>`).join('')}
    <input class="field" type="date" dir="ltr" style="${cur === 'date' ? '' : 'display:none'};grid-column:1/-1" min="${todayIso()}" value="${until || ''}"></div>`;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('.acc-opt'); if (!b) return;
  const box = b.parentElement; box.querySelectorAll('.acc-opt').forEach((x) => x.classList.toggle('on', x === b));
  box.querySelector('input').style.display = b.dataset.k === 'date' ? '' : 'none';
});
function accessUntil(id) {
  const box = document.getElementById(id); const k = box.querySelector('.acc-opt.on')?.dataset.k || 'none';
  const d = new Date(todayIso() + 'T12:00:00');
  if (k === 'none') return { until: null };
  if (k === 'date') { const v = box.querySelector('input').value; return v ? { until: v } : { error: 'בחר תאריך' }; }
  if (k === 'week') d.setDate(d.getDate() + 7); else if (k === '2weeks') d.setDate(d.getDate() + 14);
  else if (k === 'month') d.setMonth(d.getMonth() + 1); else if (k === '3months') d.setMonth(d.getMonth() + 3);
  return { until: d.toISOString().slice(0, 10) };
}
function accessState(a) {
  if (!a.access_until) return { text: 'גישה ללא הגבלת זמן', warn: false, over: false };
  const days = Math.round((new Date(a.access_until + 'T12:00:00') - new Date(todayIso() + 'T12:00:00')) / 864e5);
  if (days < 0) return { text: `⛔ הגישה הסתיימה ב־${fmtDateFull(a.access_until)}`, warn: true, over: true };
  return { text: `⏳ גישה עד ${fmtDateFull(a.access_until)} (${days === 0 ? 'היום האחרון' : days === 1 ? 'עוד יום' : `עוד ${days} ימים`})`, warn: days <= 3, over: false };
}
actions.agentAccess = (el) => {
  const m = modal(`<h3 style="margin:0 0 6px">תקופת גישה · ${esc(el.dataset.n)}</h3>
    <div class="muted" style="font-size:13px;line-height:1.6;margin-bottom:10px">הסוכן יכול להיכנס עד היום שנבחר, כולל. ביום שאחריו הכניסה נחסמת אוטומטית וההתראות שלו נעצרות. הנתונים שלו נשמרים, ואפשר להאריך בכל רגע.</div>
    ${accessPicker('acEdit', 'month', el.dataset.until)}
    <button class="btn" id="acSave" style="margin-top:10px">שמירה</button><button class="btn2" data-close>ביטול</button>`);
  m.querySelector('#acSave').onclick = async () => {
    const r = accessUntil('acEdit'); if (r.error) return toast(r.error);
    try { await agentsCall({ action: 'access', user_id: el.dataset.u, until: r.until }); m.remove(); toast(r.until ? `הגישה בתוקף עד ${fmtDateFull(r.until)} ✅` : 'הגישה ללא הגבלת זמן ✅'); render(); }
    catch (e) { toast(e.message); }
  };
};
actions.agentInvite = async (el) => {
  const name = document.getElementById('agName').value.trim(), email = document.getElementById('agEmail').value.trim();
  if (!name) return toast('כתוב את שם הסוכן');
  if (!/^\S+@\S+\.\S+$/.test(email)) return toast('כתובת המייל לא תקינה');
  const acc = accessUntil('agAccess'); if (acc.error) return toast(acc.error);
  el.disabled = true;
  try {
    const r = await agentsCall({ action: 'invite', email, name, until: acc.until });
    shareCodeModal('ההזמנה מוכנה ✅', name, email.toLowerCase(), r.code, r.days, true);
    render();
  } catch (e) { toast(e.message); } finally { el.disabled = false; }
};
actions.agentReset = async (el) => {
  try { const r = await agentsCall({ action: 'reset', user_id: el.dataset.u }); shareCodeModal('קוד לסיסמה חדשה', el.dataset.n, r.email, r.code, r.days, false); }
  catch (e) { toast(e.message); }
};
actions.agentDisable = async (el) => {
  if (!confirm(`להשבית את ${el.dataset.n}? הוא לא יוכל להיכנס לאפליקציה. הנתונים שלו נשמרים, ואפשר להחזיר לו גישה בכל רגע.`)) return;
  try { await agentsCall({ action: 'disable', user_id: el.dataset.u }); toast('הסוכן הושבת'); render(); } catch (e) { toast(e.message); }
};
actions.agentEnable = async (el) => {
  try { await agentsCall({ action: 'enable', user_id: el.dataset.u }); toast('הגישה הוחזרה ✅'); render(); } catch (e) { toast(e.message); }
};

function b64ToUint8(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}
actions.enablePush = async () => {
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return toast(IS_IOS ? 'ההרשאה לא ניתנה. אפשר לשנות בהגדרות האייפון ← התראות ← SF.' : 'ההרשאה לא ניתנה. אפשר לשנות בהגדרות הטלפון ← אפליקציות ← כרום ← התראות.');
    const { data } = await sb.from('app_state').select('value').eq('key', 'vapid_public_key').maybeSingle();
    if (!data?.value) return toast('השרת עוד מכין את ההתראות – נסה שוב בעוד 10 דקות');
    const reg = await navigator.serviceWorker.ready;
    // always start from a fresh connection: an old one can be accepted by Apple and still never show on the phone
    const old = await reg.pushManager.getSubscription();
    if (old) {
      await sb.from('push_subscriptions').delete().eq('endpoint', old.endpoint);
      await old.unsubscribe().catch(() => {});
    }
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToUint8(data.value) });
    const j = sub.toJSON();
    const { error } = await sb.from('push_subscriptions').upsert({ endpoint: j.endpoint, keys: j.keys, device_label: navigator.userAgent.includes('iPhone') ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'דפדפן' }, { onConflict: 'endpoint' });
    if (error) throw error;
    await sendTestPush();
    toast('ההתראות הופעלו ✅ התראת בדיקה תגיע תוך דקה'); render();
  } catch (e) { toast('לא הצלחתי להפעיל התראות'); console.error(e); }
};
// iOS can drop the phone's push connection silently (e.g. after an app update). On every launch: if alerts are
// allowed but the phone has no connection, make a new one; and keep the server's list in step with the phone.
async function keepPushAlive() {
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted' || !('serviceWorker' in navigator)) return;
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { data } = await sb.from('app_state').select('value').eq('key', 'vapid_public_key').maybeSingle();
      if (!data?.value) return;
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToUint8(data.value) });
    }
    const j = sub.toJSON();
    await sb.from('push_subscriptions').upsert({ endpoint: j.endpoint, keys: j.keys, device_label: navigator.userAgent.includes('iPhone') ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'דפדפן' }, { onConflict: 'endpoint' });
  } catch (e) { console.warn('push keep-alive', e); }
}
async function sendTestPush() {
  const t = new Date().toLocaleTimeString('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' });
  await sb.from('notifications').insert({ kind: 'test', audience: 'mine', title: '🔔 בדיקת התראות', body: `נשלח ב־${t}. אם זה הופיע על המסך – ההתראות לטלפון עובדות ✅`,
    url: '/settings', dedupe_key: 'push_test:' + Date.now(), scheduled_for: new Date().toISOString(), payload: {} });
}
actions.testPush = async () => { await sendTestPush(); toast('נשלחה התראת בדיקה – היא תגיע תוך דקה'); };
actions.logout = async () => {
  try { localStorage.removeItem('sf-known-user'); localStorage.removeItem('sf-me'); } catch { /* storage unavailable */ }
  try { indexedDB.deleteDatabase('sf-offline'); } catch { /* not available */ }   // nothing stays on the phone after signing out
  try {  // this phone stops getting this agent's alerts (another agent may sign in on it)
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.ready : null;
    const sub = reg && await reg.pushManager.getSubscription();
    if (sub) { await sb.from('push_subscriptions').delete().eq('endpoint', sub.endpoint); await sub.unsubscribe().catch(() => {}); }
  } catch { /* offline: the server drops the dead connection by itself */ }
  await sb.auth.signOut(); location.hash = '#/'; location.reload();
};

// ---------------------------------------------------------------- login
// ---------------------------------------------------------------- welcome: the invitation link opens here
const PHONE_IC = {
  ios: '<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="6" y="2" width="12" height="20" rx="3"/><path d="M10 4.5h4"/><circle cx="12" cy="18.6" r=".9" fill="currentColor"/></svg>',
  android: '<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="5.5" y="2" width="13" height="20" rx="2.2"/><path d="M5.5 5h13M5.5 18.5h13"/><path d="M10.5 20.3h3"/></svg>',
};
function welcomeView() {
  $app.innerHTML = `<main style="padding-top:calc(var(--safe-top) + 46px)"><div class="stack" style="gap:18px;align-items:stretch">
    <div style="display:flex;justify-content:center">${ICON.logo.replace('width="34" height="34"', 'width="104" height="104"')}</div>
    <div style="text-align:center"><div class="num" style="font-size:54px;line-height:1">Welcome</div>
      <div class="num" style="font-size:44px;line-height:1.1;color:var(--lime)">ברוך הבא</div>
      <div class="muted" style="font-size:14.5px;margin-top:8px">האפליקציה לסוכני שחקנים</div></div>
    <div style="text-align:center;font-weight:700;font-size:15px;margin-top:6px">באיזה טלפון אתה משתמש?</div>
    <div class="grid2">
      <button class="plat" data-plat="ios">${PHONE_IC.ios}<b>iPhone</b><span>אייפון</span></button>
      <button class="plat" data-plat="android">${PHONE_IC.android}<b>Android</b><span>אנדרואיד</span></button>
    </div>
    <button class="btn2" id="wlLogin" style="margin-top:6px">כבר התקנתי – כניסה</button>
  </div></main>`;
  $app.querySelectorAll('.plat').forEach((b) => { b.onclick = () => installSteps(b.dataset.plat); });
  document.getElementById('wlLogin').onclick = () => loginView();
}
function installSteps(plat) {
  const step = (n, html) => `<div style="display:flex;gap:12px;align-items:flex-start"><span class="inst-n">${n}</span><span style="flex:1;font-size:15px;line-height:1.6">${html}</span></div>`;
  const shareIc = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-3px"><path d="M12 3v12M7 8l5-5 5 5"/><rect x="4" y="11" width="16" height="10" rx="2"/></svg>';
  const inApp = IN_APP_BROWSER ? `<div class="card" style="padding:14px;font-size:14px;line-height:1.6;border:1px solid var(--amber)">⚠️ הקישור נפתח בתוך ${/WhatsApp/i.test(UA) ? 'וואטסאפ' : 'אפליקציה אחרת'}. קודם פתח אותו ב${plat === 'ios' ? '<b>ספארי</b>: לחץ על <b>⋯</b> או על סמל השיתוף ובחר "פתח בספארי"' : '<b>כרום</b>: לחץ על <b>⋮</b> ובחר "פתח בכרום"'}. ההתקנה עובדת רק משם.</div>` : '';
  const steps = plat === 'ios' ? [
    `בספארי, לחץ למטה על כפתור <b>השיתוף</b> ${shareIc} (ריבוע עם חץ למעלה).`,
    'גלול מעט ובחר <b>"הוספה למסך הבית"</b>.',
    'לחץ <b>"הוסף"</b> למעלה. במסך הבית יופיע האייקון <b>SF</b>, כמו כל אפליקציה.',
    'סגור את ספארי ו<b>פתח את האפליקציה מהאייקון SF</b>.',
    'לחץ <b>"כניסה ראשונה עם קוד"</b>, כתוב את המייל ואת הקוד מההודעה שקיבלת, ובחר סיסמה. זהו – אתה בפנים.',
  ] : [
    'בכרום, לחץ למעלה על <b>⋮</b> (שלוש הנקודות).',
    'בחר <b>"התקנת אפליקציה"</b> (או "הוספה למסך הבית") ואשר.',
    'במסך הבית יופיע האייקון <b>SF</b>, כמו כל אפליקציה.',
    '<b>פתח את האפליקציה מהאייקון SF</b>.',
    'לחץ <b>"כניסה ראשונה עם קוד"</b>, כתוב את המייל ואת הקוד מההודעה שקיבלת, ובחר סיסמה. זהו – אתה בפנים.',
  ];
  $app.innerHTML = `<main style="padding-top:calc(var(--safe-top) + 30px)"><div class="stack" style="gap:16px">
    <div style="display:flex;align-items:center;gap:12px">${ICON.logo.replace('width="34" height="34"', 'width="52" height="52"')}
      <div><div class="num" style="font-size:30px;line-height:1.05">התקנה ב${plat === 'ios' ? 'אייפון' : 'אנדרואיד'}</div><div class="muted" style="font-size:13px">דקה אחת, פעם אחת</div></div></div>
    ${inApp}
    ${plat === 'android' && deferredInstall ? '<button class="btn" id="instNow">📲 התקנה בלחיצה אחת</button>' : ''}
    ${steps.map((t, i) => step(i + 1, t)).join('')}
    <button class="btn2" id="instBack">חזרה</button>
    <button class="btn2" id="instCode">המשך בדפדפן – כניסה עם קוד</button>
  </div></main>`;
  const now = document.getElementById('instNow');
  if (now) now.onclick = async () => { deferredInstall.prompt(); const r = await deferredInstall.userChoice.catch(() => null); deferredInstall = null; if (r?.outcome === 'accepted') toast('האפליקציה הותקנה ✅ פתח אותה מהאייקון SF'); };
  document.getElementById('instBack').onclick = () => welcomeView();
  document.getElementById('instCode').onclick = () => codeView();
}
// first sign-in (or a forgotten password) with the code from the admin
function codeView() {
  $app.innerHTML = `<main style="padding-top:calc(var(--safe-top) + 50px)"><div class="stack" style="align-items:stretch">
    <div style="display:flex;justify-content:center">${ICON.logo.replace('width="34" height="34"', 'width="76" height="76"')}</div>
    <div class="num" style="font-size:40px;text-align:center">כניסה עם קוד</div>
    <div class="muted" style="text-align:center;font-size:13.5px;margin-top:-6px">המייל והקוד מופיעים בהודעה שקיבלת</div>
    <label class="lbl">מייל<input class="field" id="cEm" type="email" autocomplete="username" inputmode="email" dir="ltr"></label>
    <label class="lbl">קוד<input class="field" id="cCode" autocapitalize="characters" autocomplete="one-time-code" dir="ltr" placeholder="ABCD-1234" style="letter-spacing:2px"></label>
    <label class="lbl">בחר סיסמה (8 תווים לפחות)<input class="field" id="cPw1" type="password" autocomplete="new-password"></label>
    <label class="lbl">שוב את הסיסמה<input class="field" id="cPw2" type="password" autocomplete="new-password"></label>
    <button class="btn" id="cGo">כניסה</button>
    <button class="btn2" id="cBack">חזרה</button>
    <div id="cMsg" class="muted" style="font-size:13px;text-align:center"></div></div></main>`;
  const v = (id) => document.getElementById(id).value, msg = (t) => { document.getElementById('cMsg').textContent = t; };
  document.getElementById('cBack').onclick = () => loginView();
  document.getElementById('cGo').onclick = async (e) => {
    const email = v('cEm').trim().toLowerCase(), code = v('cCode').trim(), a = v('cPw1'), b = v('cPw2');
    if (!/^\S+@\S+\.\S+$/.test(email)) return msg('כתוב את המייל שלך');
    if (!code) return msg('כתוב את הקוד מההודעה');
    if (a.length < 8) return msg('הסיסמה צריכה להיות באורך 8 תווים לפחות');
    if (a !== b) return msg('שתי הסיסמאות לא זהות');
    e.target.disabled = true; msg('רגע…');
    try {
      const r = await fetch(`${SUPABASE_URL}/functions/v1/redeem`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY }, body: JSON.stringify({ email, code, password: a }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { e.target.disabled = false; return msg(d.error || 'לא הצלחתי. נסה שוב.'); }
      const { error } = await sb.auth.signInWithPassword({ email, password: a });
      if (error) { e.target.disabled = false; return msg('הסיסמה נשמרה. עכשיו היכנס עם המייל והסיסמה.'); }
      toast('ברוך הבא! ✅'); boot();
    } catch { e.target.disabled = false; msg('אין חיבור לאינטרנט. נסה שוב.'); }
  };
}

function loginView() {
  $app.innerHTML = `<main style="padding-top:calc(var(--safe-top) + 60px)"><div class="stack" style="align-items:stretch">
    <div style="display:flex;justify-content:center">${ICON.logo.replace('width="34" height="34"', 'width="96" height="96"')}</div>
    <div class="muted" style="text-align:center;margin-top:-4px">האפליקציה לסוכני שחקנים</div>
    <label class="lbl">מייל<input class="field" id="em" type="email" autocomplete="username" inputmode="email"></label>
    <label class="lbl">סיסמה<input class="field" id="pw" type="password" autocomplete="current-password"></label>
    <button class="btn" id="signin">כניסה</button>
    <button class="btn2" id="firstCode">🔑 כניסה ראשונה עם קוד</button>
    <button class="btn2" id="forgot">שכחתי סיסמה</button>
    <div class="muted" style="font-size:12.5px;text-align:center;line-height:1.6">חשבון חדש נפתח בהזמנה בלבד.<br>שכחת סיסמה? בקש ממי שהזמין אותך קוד חדש, ולחץ "כניסה ראשונה עם קוד".</div>
    <div id="msg" class="muted" style="font-size:13px;text-align:center"></div></div></main>`;
  const em = () => document.getElementById('em').value.trim().toLowerCase(), pw = () => document.getElementById('pw').value;
  const msg = (t) => { document.getElementById('msg').textContent = t; };
  if (LINK_ERROR) {
    msg(LINK_ERROR === 'expired' ? '⚠️ הקישור מהמייל כבר שומש או שפג תוקפו. כתוב את המייל ולחץ שוב על "שכחתי סיסמה" כדי לקבל קישור חדש (תמיד להשתמש בקישור מהמייל האחרון).' : '⚠️ הקישור מהמייל לא עבד. כתוב את המייל ולחץ שוב על "שכחתי סיסמה".');
    document.getElementById('msg').style.color = 'var(--amber)';
    history.replaceState(null, '', '/'); LINK_ERROR = '';  // shown once
  }
  document.getElementById('firstCode').onclick = () => codeView();
  document.getElementById('signin').onclick = async () => {
    const { error } = await sb.auth.signInWithPassword({ email: em(), password: pw() });
    if (error) return msg('מייל או סיסמה שגויים'); boot();
  };
  document.getElementById('forgot').onclick = async () => {
    if (!/^\S+@\S+\.\S+$/.test(em())) return msg('כתוב קודם את המייל שלך בשדה "מייל", ואז לחץ שוב על "שכחתי סיסמה".');
    const btn = document.getElementById('forgot');
    if (btn.disabled) return;
    btn.disabled = true; btn.style.opacity = '.5'; msg('שולח…');
    const { error } = await sb.auth.resetPasswordForEmail(em(), { redirectTo: `${location.origin}/?reset=1` });
    // one email is enough (the service sends at most 2 an hour): no second click for 2 minutes
    setTimeout(() => { btn.disabled = false; btn.style.opacity = ''; }, error ? 3000 : 120000);
    msg(error ? (/seconds/i.test(error.message) ? 'נשלח כבר מייל לפני רגע. חכה דקה ונסה שוב.'
      : /rate|429/i.test(error.message + error.status) ? 'שירות המיילים מאפשר עד 2 מיילים בשעה, והמגבלה כבר נוצלה. השתמש בקישור מהמייל האחרון שקיבלת (הוא תקף שעה), או נסה שוב בעוד כשעה.'
      : 'לא הצלחתי לשלוח מייל. בקש ממי שהזמין אותך קוד חדש ולחץ "כניסה ראשונה עם קוד".')
      : 'שלחנו מייל לאיפוס סיסמה. אם לא הגיע תוך כמה דקות (בדוק גם בספאם), בקש ממי שהזמין אותך קוד חדש ולחץ "כניסה ראשונה עם קוד".');
  };
}

// ---------------------------------------------------------------- installing the app on the home screen
const IS_STANDALONE = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const UA = navigator.userAgent;
const IS_IOS = /iPhone|iPad|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IN_APP_BROWSER = /FBAN|FBAV|Instagram|WhatsApp|Line\/|Snapchat|TikTok|GSA\//i.test(UA) || (IS_IOS && /CriOS|FxiOS|EdgiOS/.test(UA)) || (IS_IOS && !/Safari\//.test(UA));
let deferredInstall = null;   // Android: the browser's own "install" prompt
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; });
function installGuide(after) {
  const step = (n, html) => `<div style="display:flex;gap:12px;align-items:flex-start"><span class="inst-n">${n}</span><span style="flex:1;font-size:15px;line-height:1.6">${html}</span></div>`;
  const shareIc = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-3px"><path d="M12 3v12M7 8l5-5 5 5"/><rect x="4" y="11" width="16" height="10" rx="2"/></svg>';
  const body = IN_APP_BROWSER ? `
      <div class="card" style="padding:14px;font-size:14.5px;line-height:1.6;border:1px solid var(--amber)">⚠️ הקישור נפתח בתוך ${/WhatsApp/i.test(UA) ? 'וואטסאפ' : 'אפליקציה אחרת'}. כדי להתקין את האפליקציה צריך לפתוח אותה ב${IS_IOS ? 'ספארי' : 'כרום'}:</div>
      ${step(1, IS_IOS ? 'לחץ למטה על <b>⋯</b> או על סמל השיתוף, ובחר <b>"פתח בספארי"</b>.' : 'לחץ על <b>⋮</b> למעלה ובחר <b>"פתח בכרום"</b>.')}
      ${step(2, 'בספארי יופיע מסך הכניסה: היכנס עם <b>המייל והסיסמה</b> שבחרת.')}
      ${step(3, 'אחר כך יופיעו כאן ההוראות להתקנה במסך הבית.')}`
    : IS_IOS ? `
      ${step(1, `לחץ למטה על כפתור <b>השיתוף</b> ${shareIc} (ריבוע עם חץ למעלה).`)}
      ${step(2, 'גלול מעט ובחר <b>"הוספה למסך הבית"</b>.')}
      ${step(3, 'לחץ <b>"הוסף"</b> למעלה. במסך הבית יופיע האייקון <b>SF</b> – בדיוק כמו וואטסאפ.')}
      ${step(4, 'מעכשיו פתח רק מהאייקון. בפעם הראשונה היכנס שם עם <b>המייל והסיסמה</b> שבחרת – והאפליקציה תזכור אותך.')}
      ${step(5, 'באפליקציה: ⚙️ הגדרות ← <b>"הפעלת התראות"</b> ← <b>"אפשר"</b>, כדי לקבל התראות לטלפון.')}`
    : `
      ${deferredInstall ? '<button class="btn" id="instNow">📲 התקנת האפליקציה</button>' : ''}
      ${step(1, 'לחץ על <b>⋮</b> (שלוש הנקודות) למעלה בכרום.')}
      ${step(2, 'בחר <b>"התקנת אפליקציה"</b> או <b>"הוספה למסך הבית"</b>, ואשר.')}
      ${step(3, 'במסך הבית יופיע האייקון <b>SF</b>. מעכשיו פתח רק ממנו.')}
      ${step(4, 'באפליקציה: ⚙️ הגדרות ← <b>"הפעלת התראות"</b> ← <b>"אפשר"</b>.')}`;
  $app.innerHTML = `<main style="padding-top:calc(var(--safe-top) + 40px)"><div class="stack" style="gap:16px">
    <div style="display:flex;justify-content:center">${ICON.logo.replace('width="34" height="34"', 'width="72" height="72"')}</div>
    <div class="num" style="font-size:38px;text-align:center;line-height:1.1">התקנת האפליקציה<br>במסך הבית</div>
    <div class="muted" style="text-align:center;font-size:14px;margin-top:-6px">פעם אחת, דקה אחת – ואז היא נפתחת מהאייקון כמו כל אפליקציה</div>
    ${body}
    <button class="btn2" id="instLater">המשך בדפדפן בינתיים</button>
  </div></main>`;
  const now = document.getElementById('instNow');
  if (now) now.onclick = async () => { deferredInstall.prompt(); const r = await deferredInstall.userChoice.catch(() => null); deferredInstall = null; if (r?.outcome === 'accepted') toast('האפליקציה הותקנה ✅ פתח אותה מהאייקון'); };
  document.getElementById('instLater').onclick = () => { try { localStorage.setItem('sf-install-later', todayIso()); } catch { /* storage unavailable */ } after(); };
}
// shown in the browser (not in the installed app) – once a day, so it does not nag
const shouldGuideInstall = () => { if (IS_STANDALONE()) return false; try { return localStorage.getItem('sf-install-later') !== todayIso(); } catch { return true; } };

actions.changePassword = () => newPasswordView(true);
actions.showInstall = () => installGuide(() => { location.hash = '#/settings'; render(); });
// new password: after the "reset password" email, or from the settings (fromSettings: with a way back)
function newPasswordView(fromSettings = false) {
  $app.innerHTML = `<main style="padding-top:calc(var(--safe-top) + 60px)"><div class="stack" style="align-items:stretch">
    <div class="num" style="font-size:44px;text-align:center">סיסמה חדשה</div>
    <label class="lbl">סיסמה חדשה (8 תווים לפחות)<input class="field" id="np1" type="password" autocomplete="new-password"></label>
    <label class="lbl">שוב את הסיסמה החדשה<input class="field" id="np2" type="password" autocomplete="new-password"></label>
    <button class="btn" id="npsave">${fromSettings ? 'שמירת הסיסמה' : 'שמירה וכניסה'}</button>
    ${fromSettings ? '<button class="btn2" id="npback">ביטול</button>' : ''}
    <div id="npmsg" class="muted" style="font-size:13px;text-align:center"></div></div></main>`;
  const msg = (t) => { document.getElementById('npmsg').textContent = t; };
  document.getElementById('npsave').onclick = async () => {
    const a = document.getElementById('np1').value, b = document.getElementById('np2').value;
    if (a.length < 8) return msg('הסיסמה צריכה להיות באורך 8 תווים לפחות');
    if (a !== b) return msg('שתי הסיסמאות לא זהות');
    const { error } = await sb.auth.updateUser({ password: a });
    if (error) return msg(/different from the old|same_password/i.test(error.message + error.code) ? 'זו הסיסמה הנוכחית שלך – אפשר פשוט להיכנס איתה, או לבחור סיסמה אחרת.'
      : /weak|short|characters/i.test(error.message) ? 'הסיסמה חלשה מדי. בחר סיסמה ארוכה יותר, עם אותיות ומספרים.'
      : /session|expired|invalid|jwt/i.test(error.message) ? 'הקישור פג תוקף. חזור למסך הכניסה ובקש מייל חדש.'
      : 'לא הצלחתי לשמור את הסיסמה. נסה שוב בעוד רגע.');
    recoveryMode = false; history.replaceState(null, '', '/'); toast('הסיסמה עודכנה ✅');
    if (fromSettings) { location.hash = '#/settings'; render(); } else if (!IS_STANDALONE()) installGuide(boot); else boot();
  };
  const back = document.getElementById('npback'); if (back) back.onclick = () => render();
}

// ---------------------------------------------------------------- boot
let lastRenderPath = null;
/* ⚖️ every time someone opens the regulations assistant or a training-compensation calculation: what it is and what binds */
const LEGAL_COMMON = `<li>המידע אינו מהווה ייעוץ משפטי, חוות דעת מקצועית או תחליף להם, ואין להסתמך עליו כעל קביעה מחייבת.</li>
  <li>ייתכנו בו טעויות, השמטות או אי־דיוקים, וכן אי־התאמה לנוסח העדכני של התקנונים או לנסיבות המיוחדות של המקרה.</li>
  <li>כל החלטה או פעולה על סמך המידע – באחריות המשתמש בלבד. מומלץ לאמת כל עניין מול הנוסח הרשמי ולהיוועץ בעורך דין.</li>
  <li>למפעילי האפליקציה לא תהיה אחריות לכל נזק, הפסד או הוצאה, ישירים או עקיפים, שייגרמו עקב הסתמכות על המידע.</li>`;
const LEGAL = {
  regs: { title: 'שאלות בתקנונים', body: `<p>התשובות במסך זה מופקות באופן אוטומטי, באמצעות מערכת בינה מלאכותית, על בסיס נוסחי התקנונים של ההתאחדות לכדורגל בישראל כפי שפורסמו באתרה, ונועדו לסייע ולהכווין בלבד.</p>
    <ul>${LEGAL_COMMON}</ul>
    <p class="lgbind">הנוסח המחייב הוא נוסח התקנונים הרשמי של ההתאחדות לכדורגל בישראל, כפי שהוא בתוקף במועד הרלוונטי. הפרשנות וההכרעה המחייבות נתונות למוסדות ההתאחדות המוסמכים, לרבות ועדותיה ובתי הדין שלה, ולערכאות המוסמכות.</p>` },
  comp: { title: 'חישוב דמי השבחה', body: `<p>החישוב במסך זה הוא הערכה בלבד. הוא נערך באופן אוטומטי לפי התוספת לתקנון מעמד והעברות של שחקנים קטינים, סיווג המועדונים שפרסמה ההתאחדות ונתוני המשחקים באתרה, ועשוי שלא לשקף את כל נסיבות המקרה (למשל: הסכמים, השאלות, פטורים, הצמדה ועדכוני סכומים).</p>
    <ul>${LEGAL_COMMON}</ul>
    <p class="lgbind">הסכום המחייב הוא הסכום שייקבע לפי תקנון ההתאחדות בנוסחו הרשמי במועד הרלוונטי, ובהתאם להחלטת מוסדות ההתאחדות המוסמכים או הערכאות המוסמכות.</p>` },
};
function legalNotice(path) {
  const k = /^\/regsbot/.test(path) ? 'regs' : /^\/comp\b|^\/player\/\d+\/comp$/.test(path) ? 'comp' : null;
  if (!k || !LEGAL[k]) return;
  document.querySelectorAll('.legal-bg').forEach((x) => x.remove());
  /* no ✕ and no tap-outside: the only ways out are "I agree" (after ticking) or back */
  const bg = document.createElement('div'); bg.className = 'modal-bg legal-bg';
  bg.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
    <div class="num" style="font-size:24px">⚖️ הבהרה משפטית</div>
    <div class="muted" style="font-size:13px;margin-top:-6px">${LEGAL[k].title} · יש לקרוא ולאשר לפני השימוש</div>
    <div class="legal">${LEGAL[k].body}</div>
    <label class="legal-ok"><input type="checkbox" data-ok>
      <span>קראתי את ההבהרה המשפטית, הבנתי אותה ואני מסכים/ה לה – לרבות לכך שהמידע ${k === 'comp' ? 'והחישוב' : 'והתשובות'} אינם מחייבים, אינם מהווים ייעוץ משפטי, וההכרעה המחייבת היא לפי התקנונים הרשמיים של ההתאחדות לכדורגל בישראל ומוסדותיה המוסמכים.</span></label>
    <button class="btn" data-agree disabled>אישור והמשך</button>
    <button class="btn2" data-back>חזרה</button></div>`;
  document.body.appendChild(bg);
  const ok = bg.querySelector('[data-ok]'), agree = bg.querySelector('[data-agree]');
  ok.onchange = () => { agree.disabled = !ok.checked; };
  agree.onclick = () => { if (ok.checked) bg.remove(); };
  bg.querySelector('[data-back]').onclick = () => { bg.remove(); if (history.length > 1) history.back(); else go('#/'); };
}
async function render() {
  if (recoveryMode) return newPasswordView();
  const path = (location.hash || '#/').slice(1) || '/';
  /* the same screen drawn again (an edit, a toggle, a save): stay where you were on the page */
  /* the same screen (also with another ?option – a month, a tab): redraw in place */
  const base = (x) => (x || '').split('?')[0];
  const same = base(path) === base(lastRenderPath), y = window.scrollY, prevPath = lastRenderPath; lastRenderPath = path;
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (m) {
      morphNext = same;
      try { await fn(m); } catch (e) { console.error(e); } finally { morphNext = false; }
      if (!same) legalNotice(path);
      if (path !== prevPath && base(path) === '/schedule' && /aud=my/.test(path)) clashNotice(false);   // on entering "הלוח שלי"
      if (same && Math.abs(window.scrollY - y) > 2) window.scrollTo(0, y); return;
    }
  }
  go('#/');
}

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  watchForUpdates();
  let session = null;
  try { ({ data: { session } } = await sb.auth.getSession()); } catch { /* no connection to refresh the sign-in */ }
  if (recoveryMode && session) return newPasswordView();
  if (RECOVERY && !session) { recoveryMode = false; history.replaceState(null, '', '/'); }  // an old or used link
  // without a connection the sign-in cannot be renewed: someone who already used the app on this phone still gets in
  let known = false; try { known = localStorage.getItem('sf-known-user') === '1'; } catch { /* storage unavailable */ }
  const offlineStart = !session && known && (NET.offline || !navigator.onLine);
  if (!session && !offlineStart) return IS_STANDALONE() || recoveryMode ? loginView() : welcomeView();
  $app.innerHTML = '<div class="spinner"></div>';
  try {
    const { data: me } = await sb.rpc('is_app_user');  // the admin can see every agent's row, so ask about himself
    if (!me && !NET.offline) {
      let a = {}; try { a = (await sb.rpc('my_access')).data || {}; } catch { /* no answer */ }
      const msg = a.status === 'expired' ? `תקופת הגישה שלך לאפליקציה הסתיימה ב־${fmtDateFull(a.until)}.<br>כדי להמשיך להשתמש באפליקציה, פנה למי שהזמין אותך.`
        : a.status === 'disabled' ? 'הגישה שלך לאפליקציה הופסקה.<br>לפרטים, פנה למי שהזמין אותך.'
        : 'לחשבון הזה אין הרשאה לאפליקציה.<br>חשבון נפתח רק בהזמנה.';
      $app.innerHTML = `<main style="padding-top:calc(var(--safe-top) + 60px)"><div class="stack"><div class="card" style="padding:18px;font-size:15px;line-height:1.7;text-align:center">${msg}</div><button class="btn2" data-act="logout">התנתקות</button></div></main>`;
      return;
    }
    try { localStorage.setItem('sf-known-user', '1'); } catch { /* storage unavailable */ }
    try { const { data: mine } = await sb.rpc('me'); if (mine) { S.me = mine; localStorage.setItem('sf-me', JSON.stringify(mine)); } } catch { /* offline */ }
    if (!S.me) try { S.me = JSON.parse(localStorage.getItem('sf-me') || 'null'); } catch { /* storage unavailable */ }
    await loadCore();
    if (!NET.offline) { keepPushAlive(); flushQueue(); }
  } catch (e) { console.error(e); $app.innerHTML = `<main><div class="card" style="padding:16px;margin-top:80px">${NET.offline ? 'אין חיבור לאינטרנט, ועוד לא נשמר מידע במכשיר. פתח את האפליקציה פעם אחת עם חיבור.' : 'שגיאה בטעינת הנתונים. נסה לרענן.'}</div></main>`; return; }
  offlineBar();
  if (shouldGuideInstall()) return installGuide(() => render());
  render();
}
sb.auth.onAuthStateChange((ev) => { if (ev === 'SIGNED_OUT') loginView(); if (ev === 'PASSWORD_RECOVERY') { recoveryMode = true; newPasswordView(); } });
boot();
