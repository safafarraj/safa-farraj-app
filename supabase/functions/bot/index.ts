// In-app assistant: talks Hebrew with the agent and updates the app's data with tools.
// Runs as a Supabase Edge Function. Uses the caller's own login (RLS applies).
// Model: GROQ_API_KEY (free) or ANTHROPIC_API_KEY (paid) secret set in the Supabase dashboard.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const CLAUDE_MODEL = "claude-sonnet-5-5";
// free option: Groq (no training on data, no retention by default). Separate per-model limits -> fallback model.
const GROQ_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// everything in the app the assistant may read / change (columns the IFA sync owns are not editable)
const DATA: Record<string, { he: string; read: string; edit?: string[]; insert?: boolean; del?: boolean; text?: string[] }> = {
  players: { he: "שחקנים (שלי / במעקב)", read: "id,name,kind,active,team_name,league_name,age_group,position,strong_foot,birth_date,birth_month_year,shirt_number,coach_name,coach_birth_date,transfer_status,loan_from,loan_to,loan_start,loan_until", edit: ["kind", "position", "strong_foot", "birth_date", "coach_birth_date", "transfer_status", "loan_from", "loan_to", "loan_start", "loan_until"], text: ["name", "team_name"] },
  contracts: { he: "חוזים (agent=סוכן, club=מועדון, loan=השאלה)", read: "id,player_id,contract_type,start_date,end_date,minutes_commitment_pct,performance_clause,salary,release_clause,extension_option,discounts,travel_allowance,agent_fee,loan_from_club,loan_to_club,purchase_option,recall_clause,special_terms_ref,special_terms,notes,confirmed,alert_offsets_days", edit: ["player_id", "contract_type", "start_date", "end_date", "minutes_commitment_pct", "performance_clause", "salary", "release_clause", "extension_option", "discounts", "travel_allowance", "agent_fee", "loan_from_club", "loan_to_club", "purchase_option", "recall_clause", "special_terms_ref", "special_terms", "notes", "confirmed", "alert_offsets_days"], del: true },
  notes: { he: "הערות על שחקן", read: "id,player_id,note_date,from_who,to_who,body", edit: ["player_id", "note_date", "from_who", "to_who", "body"], insert: true, del: true, text: ["body", "from_who", "to_who"] },
  contacts: { he: "אנשי קשר של שחקן (אבא, אמא, השחקן…)", read: "id,player_id,role,name,phone", edit: ["player_id", "role", "name", "phone"], insert: true, del: true, text: ["name", "role", "phone"] },
  media: { he: "סרטונים ותמונות של שחקן", read: "id,player_id,media_type,game_description,action_type,taken_on", edit: ["player_id", "media_type", "game_description", "action_type", "taken_on"], del: true, text: ["game_description", "action_type"] },
  network_contacts: { he: "לשונית 'אנשי קשר' – אנשי קשר במועדונים (מאמנים, מנהלים)", read: "id,club,name,role,phone,age_group,league_level,league_name", edit: ["club", "name", "role", "phone", "age_group", "league_level"], insert: true, del: true, text: ["club", "name", "role", "phone"] },
  openings: { he: "לשונית 'דרושים' – מועדונים שמחפשים שחקנים (חדש: add_opening; status: open/sent/talks/signed/closed)", read: "id,age_group,club,league_level,league_area,positions,role,notes,status,contact_name,contact_phone,created_at", edit: ["age_group", "club", "league_level", "league_area", "positions", "role", "notes", "status", "contact_name", "contact_phone"], del: true, text: ["club", "role", "notes", "contact_name"] },
  notifications: { he: "התראות", read: "id,kind,player_id,title,body,created_at,read_at", edit: ["read_at"], del: true, text: ["title", "body"] },
  game_players: { he: "שחקן במשחק – רק לעדכון בישולים / 'לא נספר' (לסטטיסטיקה: find_games)", read: "id,game_id,player_id,status,minutes,goals,assists,yellow_cards,red_cards,excluded_from_contract", edit: ["assists", "excluded_from_contract"] },
  my_games: { he: "משחקים שסימנתי בלוח המשחקים", read: "id,game_id,game_date,home_team,away_team", insert: true, del: true, edit: ["game_id", "game_date", "home_team", "away_team"], text: ["home_team", "away_team"] },
  games: { he: "משחקים (קריאה בלבד; לשאלות על שחקן: find_games)", read: "id,season_id,ifa_team_id,competition_name,round,game_date,kickoff_time,venue,home_team,away_team,home_score,away_score,status", text: ["home_team", "away_team"] },
  player_seasons: { he: "עונות קודמות של שחקן (קריאה בלבד; העונה הנוכחית: find_games)", read: "player_id,season_label,team_name,league_name,goals,yellow_cards,red_cards" },
  leagues: { he: "ליגות וטבלאות (קריאה בלבד)", read: "id,name,age_group,season_id,standings", text: ["name"] },
  window_categories: { he: "קטגוריות חלונות העברות (code; ליגה→קטגוריה: ילדים/טרום=yeladim, נוער על/לאומית=noar_al, נערים על=nearim_al, ארצית/נערים לאומית=artzit, מחוזית=mehozit, ליגת העל/לאומית=premier, ליגה א'=liga_a)", read: "code,title,leagues,description" },
  club_categories_official: { he: "הסיווג הרשמי של ההתאחדות למועדונים לדמי השבחה (season כמו 2026/27; category 1–4; rank=מקום; total=נקודות)", read: "season,rank,club_no,club,category,total", text: ["club"] },
  transfer_windows: { he: "מועדי חלונות העברות 2026/27 (category=window_categories.code)", read: "id,season,category,label,opens,closes,open_note,close_note" },
};
const DATA_MAP = Object.entries(DATA).map(([t, d]) => `${t} = ${d.he}${d.edit ? ` | ${d.edit.join(",")}` : " | read only"}${d.insert ? " | +add" : ""}${d.del ? " | +delete" : ""}`).join("\n");

const TOOLS = [
  { name: "list_players", description: "All active players, already split and counted: the agent's own (שחקנים שלי) and tracked (במעקב), with team and loan status, plus the list of own players on loan.", input_schema: { type: "object", properties: {} } },
  { name: "player_details", description: "Everything about one player: details, past seasons, contacts, notes, media, contracts (with ids).",
    input_schema: { type: "object", properties: { player_id: { type: "integer" } }, required: ["player_id"] } },
  { name: "add_player", description: "Add a player from an IFA profile link or player_id; data loads within ~20 min.",
    input_schema: { type: "object", properties: { ifa: { type: "string" }, kind: { type: "string", enum: ["mine", "tracked"] } }, required: ["ifa", "kind"] } },
  { name: "add_opening", description: "Add an opening (דרוש) – e.g. from a coach's WhatsApp message the agent pasted. Fill what the message says; the club is matched to the IFA league lists. Tell the agent what was saved and what is missing.",
    input_schema: { type: "object", properties: {
      age_group: { type: "string", enum: ["בוגרים", "נוער", "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'", "ילדים ב'", "ילדים ג'"] },
      club: { type: "string", description: "club name as written" },
      league_level: { type: "string", enum: ["על", "לאומית", "א'", "ב'", "ארצית", "אזורית", "אחר"], description: "omit if unknown – found from the club" },
      positions: { type: "array", description: "קשר 6 = defensive, קשר 8 = central, קשר 10 = attacking midfielder", items: { type: "string", enum: ["שוער", "בלם", "מגן ימני", "מגן שמאלי", "קשר 6", "קשר 8", "קשר 10", "כנף ימני", "כנף שמאלי", "חלוץ", "כל התפקידים"] } },
      notes: { type: "string", description: "the coach's other requirements (height, foot, urgency…)" },
      contact_name: { type: "string" }, contact_phone: { type: "string" } }, required: ["age_group", "club"] } },
  { name: "remove_player", description: "Stop following a player (data kept). Only after the agent explicitly confirmed in chat.",
    input_schema: { type: "object", properties: { player_id: { type: "integer" }, confirmed_by_user: { type: "boolean" } }, required: ["player_id", "confirmed_by_user"] } },
  { name: "find_games", description: "A player's season: totals (minutes played/possible/%, starts, goals, assists), the next games and the latest results. With opponent or date (YYYY-MM-DD) – those games only.",
    input_schema: { type: "object", properties: { player_id: { type: "integer" }, season_id: { type: "integer" }, opponent: { type: "string" }, date: { type: "string" } }, required: ["player_id"] } },
  { name: "attach_media", description: "Attach a video/photo the agent sent to a player (file_path from the attachment list). One call per file. game_id = the game it is from (id from find_games), when the agent said which game.",
    input_schema: { type: "object", properties: { player_id: { type: "integer" }, file_path: { type: "string" }, media_type: { type: "string", enum: ["video", "photo"] }, game_id: { type: "integer" }, game_description: { type: "string" }, action_type: { type: "string" }, taken_on: { type: "string" } }, required: ["player_id", "file_path", "media_type"] } },
  { name: "read_contract_text", description: "Full text of a saved contract file, for clauses not in the fields.",
    input_schema: { type: "object", properties: { contract_id: { type: "integer" } }, required: ["contract_id"] } },
  { name: "move_contract", description: "Move a contract saved in the wrong place to another type and/or player. If the target already has one, set replace_target only after the agent agreed.",
    input_schema: { type: "object", properties: { player_id: { type: "integer" }, from_type: { type: "string", enum: ["agent", "club", "loan"] }, to_type: { type: "string", enum: ["agent", "club", "loan"] }, to_player_id: { type: "integer" }, contract_id: { type: "integer" }, replace_target: { type: "boolean" } }, required: ["player_id", "from_type", "to_type"] } },
  { name: "query_data", description: "Read anything in the app. filters = exact column values, e.g. {\"player_id\":5}; search = free text in names/text.",
    input_schema: { type: "object", properties: { table: { type: "string", enum: Object.keys(DATA) }, filters: { type: "object" }, search: { type: "string" }, limit: { type: "integer" } }, required: ["table"] } },
  { name: "save_data", description: "Add (no id) or change (with id) any item. values = only the columns to set.",
    input_schema: { type: "object", properties: { table: { type: "string", enum: Object.keys(DATA) }, id: { type: "integer" }, values: { type: "object" } }, required: ["table", "values"] } },
  { name: "delete_data", description: "Delete one or more items; the app asks the agent to confirm in a window.",
    input_schema: { type: "object", properties: { table: { type: "string", enum: Object.keys(DATA) }, ids: { type: "array", items: { type: "integer" } } }, required: ["table", "ids"] } },
  { name: "propose_contract", description: "Contract data read from an attached file; NOT saved – the agent approves it in a form. Omit fields not in the contract.",
    input_schema: { type: "object", properties: { player_id: { type: "integer" }, contract_type: { type: "string", enum: ["agent", "club", "loan"] }, file_path: { type: "string" }, start_date: { type: "string" }, end_date: { type: "string" }, minutes_commitment_pct: { type: "number" }, performance_clause: { type: "string" }, salary: { type: "string" }, release_clause: { type: "string" }, extension_option: { type: "string" }, discounts: { type: "string" }, travel_allowance: { type: "string" }, agent_fee: { type: "string" }, loan_from_club: { type: "string" }, loan_to_club: { type: "string" }, purchase_option: { type: "string" }, recall_clause: { type: "string" }, player_birth_date: { type: "string" }, special_terms_ref: { type: "string" }, replace_existing: { type: "boolean", description: "the agent asked to replace the existing contract of this type" } }, required: ["player_id", "contract_type"] } },
];


const SYSTEM = (today: string, agent = "") => `You are the assistant inside SF, an app for Israeli football agents. You work for ${agent || "the agent"}, the agent signed in; everything you see and change is his own (his players, contracts, contacts, calendar). Today is ${today}.
Always reply in natural, correct Hebrew, short. Do what the agent asks using the tools.
- Find players by name with list_players. If a name fits several players, prefer the agent's own (kind mine); if still unclear which player or item, ask.
- Never answer about stored data without looking it up first (each part of a question separately). Text search is partial: search "אב" finds "אבא".
- Minutes, games played, goals, results, next game, "מתי משחק", "כמה דקות" → ALWAYS find_games (it has the season totals, next games and latest results). Never compute these yourself from other tables.
- Every number, date and name in your answer must appear in a tool result. If it isn't there, say you don't have it.
- Contract terms: give them in the stored wording, don't rename them. extension_option = אופציה להארכת החוזה (say which seasons, whether binding, and the deadline if stored); purchase_option = אופציית רכישה (loans only); release_clause = פיצוי / סעיף שחרור; recall_clause = החזרה מוקדמת.
- A message about a club looking for players (often a pasted WhatsApp from a coach: "מחפשים חלוץ נערים ג'…") or "תוסיף דרוש" → add_opening with what it says (one call per age group). Then say in one line what was saved and what is missing (contact, league).
- Any action in the app (add, fix, move, delete, mark, search): find the item with query_data / player_details, then save_data / delete_data. "Move" an item to another player = save_data with the new player_id. Do every action in the request. Only if impossible, say so simply.
- Contract types: סוכן/ייצוג = agent, מועדון = club, השאלה = loan. Wrong place → move_contract right away.
- Act at once: never ask preliminary questions (e.g. whether something already exists) – the tools check that themselves. Ask only when a tool says there is a real conflict, or when you truly can't tell which player/item is meant.
- Attached contract file → propose_contract (dates YYYY-MM-DD). Attached videos/photos → attach_media for EACH file; a game the agent named → find_games, then game_id; no game named → without game_id.
- Games, minutes, goals, cards, team and league come from the IFA site and can't be changed (except assists and "not counted" in game_players).
- remove_player only after explicit confirmation. Deletions: tell the agent to confirm in the window.
- Data map (table = what it is | editable columns):
${DATA_MAP}
- Values: kind mine (שלי) / tracked (במעקב); age_group: בוגרים, נוער, נערים א', נערים ב', נערים ג', ילדים א', ילדים ב', ילדים ג'; league_level: על, לאומית, ארצית, אחר.
- The current season is 2026/2027: never write its number, say "העונה". Previous: "בעונה שעברה".
- Answer directly. Never mention tools, ids, searches or how you found it. After a change: one short sentence describing it (e.g. "העמדה של אליא היא עכשיו קשר."), without "עודכן".`;

type Att = { path: string; bucket: string; name: string; type: string; text?: string };  // text = read on the phone (photo OCR / Word)

async function pdfText(blob: Blob): Promise<string> {
  const { extractText, getDocumentProxy } = await import("https://esm.sh/unpdf@0.12.1");
  const pdf = await getDocumentProxy(new Uint8Array(await blob.arrayBuffer()));
  const { text } = await extractText(pdf, { mergePages: true });
  return fixVisualHebrew(String(text || "").trim());
}

// Some PDFs keep Hebrew in visual order: every line comes out reversed ("הדיל ךיראת" = "תאריך לידה").
// Hebrew final letters (ך ם ן ף ץ) only end words: when they mostly START words, the line is reversed.
function fixVisualHebrew(t: string): string {
  const sig = (x: string) => [(x.match(/(?:^|[\s.,:;()'"])[ךםןףץ][\u05D0-\u05EA]/g) || []).length, (x.match(/[\u05D0-\u05EA][ךםןףץ](?=$|[\s.,:;()'"])/gm) || []).length];
  const [ds, de] = sig(t);
  const docReversed = ds >= 5 && ds >= de * 2;
  if (ds < 2) return t;
  const mirror: Record<string, string> = { "(": ")", ")": "(", "[": "]", "]": "[", "<": ">", ">": "<" };
  return t.split("\n").map((line) => {
    if (!/[\u05D0-\u05EA]/.test(line)) return line;
    const [s1, e1] = sig(line);
    // each line by its own signs; a line without signs follows the document
    if (!(s1 > e1 || (s1 === e1 && s1 === 0 && docReversed))) return line;
    let r = [...line].reverse().map((c) => mirror[c] || c).join("");
    // numbers, dates, e-mails and Latin words were not reversed in the file: turn them back
    r = r.replace(/[A-Za-z0-9%][A-Za-z0-9@._\/&\-:%+]*(?: [A-Za-z][A-Za-z0-9@._\/&\-:%+]*)*/g, (w) => {
      const core = w.match(/^(.*?)([.\-:\/]*)$/)!;   // keep trailing dots as they were
      return [...core[1]].reverse().join("") + core[2];
    });
    // the clause number was at the start of the line ("3.4. ההסכם…")
    const num = r.match(/^(.*[\u05D0-\u05EA].*?)\.?(\d+(?:\.\d+)+\.?)$/);
    return num ? `${num[2].replace(/\.?$/, ".")} ${num[1]}.` : r;
  }).join("\n");
}

// Hard rule: a term given as a length ("בתוקף למשך שנתיים ממועד החתימה", "לתקופה של 3 שנים", "24 חודשים")
// with a start date but no end date → end = start + that length − 1 day. Option / extension lengths are not the term.
const HE_YEARS: Record<string, number> = { "שנה": 1, "שנה אחת": 1, "שנתיים": 2, "שלוש שנים": 3, "ארבע שנים": 4, "חמש שנים": 5,
  "one year": 1, "two years": 2, "three years": 3, "four years": 4, "five years": 5, "سنة": 1, "سنتين": 2, "سنتان": 2, "ثلاث سنوات": 3 };
const MONTHS: Record<string, number> = { ינואר: 1, פברואר: 2, מרץ: 3, מרס: 3, אפריל: 4, מאי: 5, יוני: 6, יולי: 7, אוגוסט: 8, ספטמבר: 9, אוקטובר: 10, נובמבר: 11, דצמבר: 12,
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
// "07/12/2026", "7.12.26", "7 בדצמבר 2026", "December 7, 2026", "2026-12-07" → 2026-12-07
function anyDate(x: string): string | null {
  let m = x.match(/(?<!\d)(\d{1,2})\s*[./\-]\s*(\d{1,2})\s*[./\-]\s*(\d{4}|\d{2})(?!\d)/);
  let d = 0, mo = 0, y = 0;
  if (m) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else if ((m = x.match(/(?<!\d)(20\d\d)-(\d{1,2})-(\d{1,2})(?!\d)/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = x.match(/(?<!\d)(\d{1,2})\s*(?:ב|ל|of\s+)?\s*([א-ת]{3,8}|[A-Za-z]{3,9})\s*,?\s*(20\d\d)/)) && MONTHS[m[2].toLowerCase()]) { d = +m[1]; mo = MONTHS[m[2].toLowerCase()]; y = +m[3]; }
  else if ((m = x.match(/([A-Za-z]{3,9})\s+(\d{1,2}),?\s*(20\d\d)/)) && MONTHS[m[1].toLowerCase()]) { mo = MONTHS[m[1].toLowerCase()]; d = +m[2]; y = +m[3]; }
  else return null;
  if (y < 100) y += 2000;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
function applyDurationRule(f: Record<string, any>, doc: string): Record<string, any> {
  const t = doc.replace(/[\u200e\u200f\u202a-\u202e]/g, "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f.start_date || ""))) {   // no start date: the signing date
    for (const m of t.matchAll(/(?:נחתם|נערך|נכרת|בתאריך|ביום|signed on|dated|made on|entered into on|حرر|بتاريخ)/gi)) {
      const d = anyDate(t.slice(m.index! + m[0].length, m.index! + m[0].length + 40)); if (d) { f.start_date = d; break; }
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f.start_date || ""))) return f;
  // an explicit end date ("עד ליום 30.6.2028", "until 30 June 2028") is the end – no counting needed
  for (const m of t.matchAll(/(?:בתוקף\s*)?(?:עד\s*ל?יום|עד\s*לתאריך|עד\s*תאריך|ועד\s*ה?-?|ending on|until|expires on|حتى تاريخ)/gi)) {
    const before = t.slice(Math.max(0, m.index! - 60), m.index!);
    if (!/(תוקף|תקופ|ההסכם|החוזה|agreement|term|valid|الاتفاق)/i.test(before + m[0])) continue;
    if (/(אופצי|הודעה|להודיע|לממש|notice|option)/i.test((before.split(/[.;\n]/).pop() || "").slice(-40))) continue;
    const d = anyDate(t.slice(m.index! + m[0].length, m.index! + m[0].length + 30));
    if (d && d > f.start_date) { f.end_date = d; return f; }
  }
  const re = /(שנה אחת|שלוש שנים|ארבע שנים|חמש שנים|שנתיים|שנה|(\d{1,2})\s*שנים|(\d{1,3})\s*חודשים|(?:a period of\s+)?(one|two|three|four|five) (?:\(\d\) )?years?|(\d{1,2}) years?|(\d{1,3}) months|سنتين|سنتان|ثلاث سنوات|سنة|(\d{1,2})\s*سنوات)/gi;
  for (const m of t.matchAll(re)) {
    const i = m.index ?? 0, before = t.slice(Math.max(0, i - 70), i), after = t.slice(i, i + 40);
    if (!/(תוקף|תקופ|משך|למשך|לתקופה|ההסכם|החוזה|יעמוד|term|period|valid|duration|agreement|لمدة|مدة|الاتفاق|العقد)/i.test(before)) continue;
    const sentence = before.split(/[.;\n]/).pop() || "";   // only the same sentence counts ("תקופת ניסיון של שנה. ההסכם בתוקף לשנתיים")
    if (/(אופצי|הארכ|נוספ|יוארך|להאריך|ניסיון|הודעה מוקדמת|לפני|תוך|option|extend|renew|notice|within|trial|تمديد)/i.test(sentence.slice(-40))) continue;
    if (/^(שנה|שנתיים)\s*(קלנדרית|נוספת)/.test(after) || /^(one|two|three) (?:\(\d\) )?years? (?:option|extension)/i.test(after)) continue;
    const word = m[1].toLowerCase().replace(/^a period of\s+/, "").replace(/\s*\(\d\)\s*/, " ").replace(/\s+/g, " ").replace(/years?$/, "years").replace(/^one years$/, "one year");
    const years = m[2] ? +m[2] : m[5] ? +m[5] : m[7] ? +m[7] : (m[3] || m[6]) ? 0 : HE_YEARS[word] ?? HE_YEARS[m[1]] ?? 0;
    const months = m[3] ? +m[3] : m[6] ? +m[6] : 0;
    if (!years && !months) continue;
    const s = new Date(f.start_date + "T12:00:00Z");
    const e = new Date(Date.UTC(s.getUTCFullYear() + years, s.getUTCMonth() + months, s.getUTCDate() - 1, 12));
    f.end_date = e.toISOString().slice(0, 10);
    f.term_note = `${m[1]} מתאריך התחילה`;
    return f;
  }
  return f;
}

// OCR of a bad page gives lines of stray symbols: drop lines that are mostly not letters / digits
function cleanOcr(t: string): string {
  return fixVisualHebrew(t).split("\n").filter((l) => {
    if (/^--- עמוד \d+ ---$/.test(l.trim())) return true;
    const words = (l.match(/[\u05D0-\u05EA]{3,}/g) || []).length;  // real Hebrew words (3+ letters)
    const date = /\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{4}-\d{2}-\d{2}|ב(ינואר|פברואר|מרץ|מרס|אפריל|מאי|יוני|יולי|אוגוסט|ספטמבר|אוקטובר|נובמבר|דצמבר)/.test(l);
    return words >= 2 || (date && words >= 1);
  }).join("\n");
}

// Groq free tier: ~8000 tokens/minute. On 429 wait the time Groq asks for (max ~50s) and retry.
async function groqCall(groqKey: string, payload: Record<string, unknown>, models: string[]): Promise<{ ok: boolean; data?: any; status?: number; text?: string }> {
  let last = { ok: false, status: 500, text: "" };
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST", headers: { Authorization: `Bearer ${groqKey}`, "content-type": "application/json" },
        body: JSON.stringify({ ...payload, model }),
      });
      if (r.ok) return { ok: true, data: await r.json() };
      const t = await r.text();
      console.error("groq", model, r.status, t.slice(0, 200));
      last = { ok: false, status: r.status, text: t };
      if (r.status !== 429 && r.status < 500) break;
      const wait = Math.min(35, Math.ceil(+(t.match(/try again in ([\d.]+)s/)?.[1] || 6)) + 1);
      await new Promise((ok) => setTimeout(ok, wait * 1000));
    }
  }
  return last;
}

// Hard rule, not left to the model. The term of the document, by priority:
//  1. "עד לתום עונת המשחקים 2026/27" (loans) -> ends 30/06/2027
//  2. "לעונת / לעונות המשחקים 2026-2027" (the contract's own seasons) -> ends 30 June of the last one, starts 1 July
// Seasons mentioned for options / extensions / "בתום עונת…" are not the term. Bare mentions leave the model's dates.
function applySeasonRule(f: Record<string, any>, doc: string): Record<string, any> {
  const re = /עונ(?:ת|ות)\s*(?:ה?משחקים\s*)?(?:ה?כדורגל\s*)?\[?\s*(20\d\d)\s*[-–/.]\s*(20\d\d|\d\d)\b/g;
  const until: [number, number][] = [], term: [number, number][] = [];
  for (const m of doc.matchAll(re)) {
    const a = +m[1], b = m[2].length === 2 ? 2000 + +m[2] : +m[2];
    if (!(b === a + 1 || (b > a && b - a <= 5))) continue;
    const idx = m.index ?? 0;
    const before = doc.slice(Math.max(0, idx - 25), idx);
    const option = /אופצי|נוספ|להארי|הארכ|בתום\s*$|לאחר\s*$/.test(doc.slice(Math.max(0, idx - 60), idx));
    if (/עד\s*(?:ל)?(?:תום|סוף|סיום)\s*$/.test(before)) until.push([a, b]);
    else if (doc.slice(idx - 1, idx) === "ל" && !option) term.push([a, b]);
  }
  let endY: number | null = null, startY: number | null = null;
  if (until.length) endY = until[0][1];
  else if (term.length) { endY = Math.max(...term.map((y) => y[1])); startY = Math.min(...term.map((y) => y[0])); }
  if (endY == null) return f;
  f.end_date = `${endY}-06-30`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f.start_date || "")) && startY) f.start_date = `${startY}-07-01`;
  return f;
}

// Hard rules for a club contract with options (not left to the model):
//  - the term is the first season (the season of the start / signing date, or the earliest season in the period clause);
//    option seasons are NOT the term, so end_date = 30 June of the term's last season
//  - every option season from every clause that mentions "אופציה" (scanned PDFs reverse numbers: "2028 - 2027" = 2027/28),
//    plus the exercise deadline
function seasonsIn(t: string): [number, number][] {
  const out: [number, number][] = [];
  for (const p of t.matchAll(/(20\d\d)\s*[-–/]\s*(20\d\d|\d\d)(?!\d)/g)) {
    let a = +p[1], b = p[2].length === 2 ? 2000 + +p[2] : +p[2];
    if (a > b) [a, b] = [b, a];
    if (b - a === 1) out.push([a, b]);
  }
  return out;
}
function applyOptionRule(f: Record<string, any>, doc: string): Record<string, any> {
  const near = new Map<number, number>();
  let deadline: string | null = null, written = false;
  for (const m of doc.matchAll(/אופצי/g)) {
    const i = m.index ?? 0;
    for (const [a, b] of seasonsIn(doc.slice(Math.max(0, i - 120), i + 220))) near.set(a, b);
    const after = doc.slice(i, i + 400);
    const d = after.match(/(?:עד|יאוחר)[^.\n]{0,40}?(\d{1,2})\s*[./]\s*(\d{1,2})\s*[./]\s*(20\d\d|\d\d)(?!\d)/);
    if (d && !deadline) deadline = `${d[1].padStart(2, "0")}/${d[2].padStart(2, "0")}/${d[3].length === 2 ? "20" + d[3] : d[3]}`;
    if (/בהודעה בכתב/.test(after)) written = true;
  }
  if (!near.size) return f;
  // first season of the contract
  const sd = String(f.start_date || "").match(/^(\d{4})-(\d{2})/);
  let first = sd ? (+sd[2] >= 7 ? +sd[1] : +sd[1] - 1) : null;
  if (first == null) {
    const all = [...seasonsIn(doc.slice(0, 3000)), ...near.entries()].map((x) => x[0]);
    first = all.length ? Math.min(...all) : null;
  }
  if (first == null) return f;
  // a term of several seasons only when the document says so outside the option ("לעונות 2026-2028" with no option next to it)
  let termEnd = first + 1;
  const explicit = applySeasonRule({}, doc).end_date;
  if (explicit && +explicit.slice(0, 4) > termEnd && ![...near.keys()].some((a) => a + 1 === +explicit.slice(0, 4))) termEnd = +explicit.slice(0, 4);
  const opts = [...near.keys()].filter((a) => a >= termEnd).sort();
  f.end_date = `${termEnd}-06-30`;
  if (!f.start_date) f.start_date = `${first}-07-01`;
  if (opts.length) {
    const who = /(?:לקבוצה|למועדון)\s*(?:תהיה|נתונה|יש)?\s*(?:ה)?אופצי/.test(doc) ? "למועדון " : "";
    const list = opts.map((a) => `${a}/${String(a + 1).slice(2)}`);
    f.extension_option = `${who}אופציה ${list.length > 1 ? "לעונות" : "לעונת"} ${list.join(", ")} (לא מחייבת)${deadline ? ` – למימוש עד ${deadline}` : ""}${written ? " בהודעה בכתב" : ""}`;
  }
  return f;
}

// minutes % is always a plain number ("60%", "60 אחוז" → 60), and taken from the minutes clause when only the clause has it
function normMinutes(f: Record<string, any>) {
  const n = String(f.minutes_commitment_pct ?? "").match(/\d{1,3}(?:\.\d+)?/)?.[0];
  if (n && +n > 0 && +n <= 100) f.minutes_commitment_pct = +n; else delete f.minutes_commitment_pct;
  if (f.minutes_commitment_pct == null && typeof f.performance_clause === "string" && /דק/.test(f.performance_clause)) {
    const m = f.performance_clause.match(/(\d{1,3})\s*%/); if (m && +m[1] > 0 && +m[1] <= 100) f.minutes_commitment_pct = +m[1];
  }
  return f;
}
// minutes commitment: the percentage next to "דקות" (not a discount), when the model missed it
function applyMinutesRule(f: Record<string, any>, doc: string): Record<string, any> {
  if (f.minutes_commitment_pct != null && f.minutes_commitment_pct !== "") return f;
  for (const m of doc.matchAll(/(\d{1,3})\s*%/g)) {
    const i = m.index ?? 0, around = doc.slice(Math.max(0, i - 160), i + 160);
    if (/דקות/.test(around) && !/הנח/.test(doc.slice(Math.max(0, i - 50), i + 50)) && +m[1] > 0 && +m[1] <= 100) { f.minutes_commitment_pct = +m[1]; break; }
  }
  return f;
}

// a money clause that only points to another clause ("אם יפרו את סעיף 4"): read that clause and say in one sentence what it is for
function clauseText(doc: string, n: string): string | null {
  // "4." anywhere, or "4" / "4)" opening a line (OCR often drops the dot)
  const at = (k: number) => new RegExp(`(?:^|[\\s;.])${k}\\.\\s*(?=\\D)|(?:^|\\n)[\\s|]*${k}[.)]?\\s+(?=\\D)`);
  const m = at(+n).exec(doc);
  if (!m) return null;
  const rest = doc.slice(m.index + m[0].length);
  const nx = rest.search(at(+n + 1));
  return rest.slice(0, nx > 0 ? nx : 600).trim().slice(0, 600) || null;
}
async function explainRefs(f: Record<string, any>, doc: string, groqKey?: string) {
  if (!groqKey) return f;
  for (const k of ["release_clause", "salary", "purchase_option", "recall_clause", "agent_fee"]) {
    const v = f[k];
    if (typeof v !== "string") continue;
    let n = v.match(/סע(?:יף|י|['׳])?\s*(\d{1,2})\b/)?.[1];
    // a vague compensation ("אם יפר את תנאי ההשאלה"): take the clause the document's compensation clause points to
    if (!n && k === "release_clause" && /פיצוי|קנס|ישלמ|ישולם/.test(v)) {
      const pm = doc.match(/(?:פיצוי|קנס|ישלמו|ישלם)[^\n]{0,200}?סע(?:יף|י|['׳])?\s*(\d{1,2})\b/) || doc.match(/סע(?:יף|י|['׳])?\s*(\d{1,2})\b[^\n]{0,200}?(?:פיצוי|קנס|ישלמו|ישלם)/);
      n = pm?.[1];
    }
    if (!n) continue;
    const ref = clauseText(doc, n);
    if (!ref) continue;
    const res = await groqCall(groqKey, { messages: [
      { role: "system", content: 'כתוב משפט אחד קצר בעברית שמסביר סעיף כספי בחוזה כדורגל: הסכום, מי משלם, למי ובגין איזה מעשה – על סמך תוכן הסעיף שהוא מפנה אליו. בלי מספרי סעיפים. החזר JSON בלבד: {"text": "..."}' },
      { role: "user", content: `הסעיף הכספי: ${v}\nתוכן הסעיף שאליו הוא מפנה: ${ref}` }], temperature: 0, max_tokens: 1500, response_format: { type: "json_object" } }, GROQ_MODELS);
    try { const t = JSON.parse(res.data.choices[0].message.content).text; if (t && !/סע(?:יף|['׳])\s*\d/.test(t)) f[k] = String(t).trim(); } catch { /* keep the original */ }
  }
  return f;
}

// ---- player's birth date: a fixed rule on the text, then the scan itself (handwriting), checked against the IFA month/year
const VISION_MODEL = "qwen/qwen3.8-27b";
function isoDate(d: number, m: number, y: number): string | null {
  if (y < 100) y += y <= (new Date().getFullYear() % 100) ? 2000 : 1900;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1975 || y > new Date().getFullYear() - 4) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
function birthInText(t: string): string | null {
  t = t.replace(/[\u200e\u200f\u202a-\u202e]/g, "");
  const label = /תאריך\s*(?:ה)?לידה|ת\.?\s*לידה|ילי(?:ד|דת)\s|נולד(?:ה)?\s|date\s*of\s*birth|birth\s*date|D\.?O\.?B\.?|born\s*(?:on)?|تاريخ\s*الميلاد|مواليد/gi;
  for (const m of t.matchAll(label)) {
    if (/^\s*(?:של\s*)?(?:ה?אב|ה?אם|ה?הורה|ה?אפוטרופוס)/.test(t.slice(m.index! + m[0].length, m.index! + m[0].length + 20))) continue;  // a parent's date
    const near = t.slice(m.index! + m[0].length, m.index! + m[0].length + 60) + " | " + t.slice(Math.max(0, m.index! - 40), m.index!);
    let x = near.match(/(?<!\d)(\d{1,2})\s*[./\\-]\s*(\d{1,2})\s*[./\\-]\s*(\d{4}|\d{2})(?!\d)/);
    if (x) { const r = isoDate(+x[1], +x[2], +x[3]); if (r) return r; }
    x = near.match(/(?<!\d)(\d{4})\s*[./\\-]\s*(\d{1,2})\s*[./\\-]\s*(\d{1,2})(?!\d)/);  // 2011-08-03 or reversed by the scan
    if (x) { const r = isoDate(+x[3], +x[2], +x[1]); if (r) return r; }
  }
  return null;
}
// scanned PDFs (CamScanner etc.) keep every page as a JPEG: take the pictures straight from the file
function pdfJpegs(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const s = new TextDecoder("latin1").decode(b);
  for (const m of s.matchAll(/\/DCTDecode[\s\S]{0,400}?stream\r?\n/g)) {
    const start = m.index! + m[0].length, end = s.indexOf("endstream", start);
    if (end > start && end - start > 20000) out.push(b.slice(start, end));
  }
  return out;
}
const toB64 = (u: Uint8Array) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
async function fileImages(blob: Blob | null, type: string): Promise<string[]> {
  if (!blob) return [];
  const u = new Uint8Array(await blob.arrayBuffer());
  if (/^image\/(jpeg|png|webp)$/.test(type)) return u.length < 3_500_000 ? [`data:${type};base64,${toB64(u)}`] : [];
  if (type === "application/pdf" || (u[0] === 0x25 && u[1] === 0x50)) return pdfJpegs(u).filter((j) => j.length < 3_500_000).slice(0, 4).map((j) => `data:image/jpeg;base64,${toB64(j)}`);
  return [];
}
// read the parties section of the page (including handwriting) and take the birth date from it
async function birthFromImages(groqKey: string, imgs: string[], fits: (d: string) => boolean, ifaKnown: boolean): Promise<string[]> {
  const found: string[] = [];
  const asks = [
    'העתק מילה במילה את החלק העליון של העמוד (פרטי הצדדים: מ"הסכם" ועד "(להלן: השחקן")), כולל כל מה שנכתב בכתב יד: שמות, מספרי ת"ז, תאריכים וטלפונים. אם משהו לא קריא כתוב [לא קריא]. החזר JSON: {"text":"..."}',
    'זהו עמוד מחוזה כדורגל בעברית, חלקו בכתב יד. מה כתוב ליד "תאריך לידה" של השחקן (לא של ההורים)? החזר JSON בלבד: {"birth_date":"כפי שכתוב, או ריק אם לא כתוב"}',
  ];
  for (const img of imgs.slice(0, 1)) {  // the parties are on the first page
    for (const ask of asks) {
      const res = await groqCall(groqKey, { temperature: 0, max_tokens: 700, response_format: { type: "json_object" }, messages: [{ role: "user", content: [
        { type: "text", text: ask }, { type: "image_url", image_url: { url: img } }] }] }, [VISION_MODEL]);
      if (!res.ok) continue;
      try {
        const o = JSON.parse((res.data.choices?.[0]?.message?.content || "{}").replace(/^[^{]*/, "").replace(/[^}]*$/, ""));
        const d = birthInText("תאריך לידה " + String(o.birth_date || "")) || birthInText(String(o.text || ""));
        if (d) { found.push(d); if (fits(d)) return [d]; }
        if (ifaKnown) {  // the label itself can come out garbled: any date in the parties section that matches the IFA month/year
          for (const x of String(o.text || "").matchAll(/(?<!\d)(\d{1,2})\s*[./\\-]\s*(\d{1,2})\s*[./\\-]\s*(\d{4})(?!\d)/g)) {
            const c = isoDate(+x[1], +x[2], +x[3]); if (c && fits(c)) return [c];
          }
        }
      } catch { /* unreadable answer */ }
    }
  }
  return found;
}
// minutes %: the phone's reading sometimes drops the number ("בלפחות % מכלל דקות המשחק"). Then read it from the scan itself.
const minutesGap = (doc: string) => {
  const t = doc.replace(/[‎‏‪-‮]/g, "");
  return [...t.matchAll(/%/g)].some((m) => !/\d\s*$/.test(t.slice(Math.max(0, m.index! - 4), m.index!)) && /דקות/.test(t.slice(Math.max(0, m.index! - 200), m.index! + 200)));
};
async function minutesFromImages(groqKey: string, imgs: string[]): Promise<number | null> {
  for (const img of imgs) {
    const res = await groqCall(groqKey, { temperature: 0, max_tokens: 400, response_format: { type: "json_object" }, messages: [{ role: "user", content: [
      { type: "text", text: 'זה עמוד מחוזה כדורגל בעברית. האם יש בו סעיף על דקות משחק (למשל "לא שותף בלפחות X% מכלל דקות המשחק")? אם כן – העתק את המשפט ואת האחוז בדיוק כפי שכתוב. החזר JSON בלבד: {"sentence":"...","pct":מספר או null}' },
      { type: "image_url", image_url: { url: img } }] }] }, [VISION_MODEL]);
    if (!res.ok) continue;
    try {
      const o = JSON.parse((res.data.choices?.[0]?.message?.content || "{}").replace(/^[^{]*/, "").replace(/[^}]*$/, ""));
      const n = +(String(o.pct ?? "").match(/\d{1,3}/)?.[0] || String(o.sentence || "").match(/(\d{1,3})\s*%/)?.[1] || NaN);
      if (n > 0 && n <= 100 && /דק/.test(String(o.sentence || "דקות"))) return n;
    } catch { /* unreadable answer */ }
  }
  return null;
}
async function visionFix(f: Record<string, any>, warn: string[], doc: string, ctx: { groqKey?: string; player?: any; blob?: Blob | null; type?: string; kind?: string }) {
  normMinutes(f);
  if (ctx.kind !== "agent" && ctx.groqKey && ctx.blob && (minutesGap(doc) || !/דקות/.test(doc)) && f.minutes_commitment_pct == null) {
    const imgs = await fileImages(ctx.blob, ctx.type || "");
    const n = imgs.length ? await minutesFromImages(ctx.groqKey, imgs) : null;
    if (n) {
      f.minutes_commitment_pct = n;
      if (typeof f.performance_clause === "string") f.performance_clause = f.performance_clause.replace(/(^|[^\d])\s?%/, `$1 ${n}%`).replace(/\s{2,}/g, " ");
      const i = warn.indexOf("התחייבות לדקות"); if (i >= 0) warn.splice(i, 1);
    } else if (minutesGap(doc) && !warn.includes("התחייבות לדקות")) warn.push("התחייבות לדקות (האחוז לא נקרא מהסריקה)");
  }
  await addBirth(f, warn, doc, ctx);
}
// fills player_birth_date and says plainly when it is missing, unsure or differs from the IFA month/year
async function addBirth(f: Record<string, any>, warn: string[], doc: string, ctx: { groqKey?: string; player?: any; blob?: Blob | null; type?: string }) {
  const ifa = String(ctx.player?.birth_month_year || "").match(/^(\d{1,2})\/(\d{4})$/);
  const fits = (d: string) => !ifa || (+d.slice(5, 7) === +ifa[1] && +d.slice(0, 4) === +ifa[2]);
  let d = birthInText(doc) || (/^\d{4}-\d{2}-\d{2}$/.test(String(f.player_birth_date || "")) ? String(f.player_birth_date) : null);
  if (d && !fits(d)) d = null;  // e.g. a parent's date or a misread
  let fromScan = false;
  if (!d && ctx.groqKey && ctx.blob) {
    const imgs = await fileImages(ctx.blob, ctx.type || "");
    if (imgs.length) {
      const got = await birthFromImages(ctx.groqKey, imgs, fits, !!ifa);
      d = got.find(fits) || null; fromScan = !!d;
      if (!d && got.length) warn.push(`תאריך לידה – בסריקה נראה ${got[0].split("-").reverse().join("/")}, לא תואם להתאחדות (${ctx.player?.birth_month_year})`);
    }
  }
  if (d) { f.player_birth_date = d; if (fromScan && !ifa) warn.push("תאריך לידה (נקרא מכתב יד – בדוק)"); return; }
  delete f.player_birth_date;
  if (ctx.player?.birth_date) { f.player_birth_date = ctx.player.birth_date; return; }  // already known
  if (!warn.some((w) => w.startsWith("תאריך לידה"))) {
    const yr = doc.match(/ילי(?:ד|דת)\s*(?:שנת\s*)?((?:19|20)\d\d)/)?.[1];
    warn.push(`תאריך לידה – לא כתוב או לא קריא במסמך${yr ? ` (רק "יליד ${yr}")` : ""}${ctx.player?.birth_month_year ? `; לפי ההתאחדות ${ctx.player.birth_month_year}` : ""}`);
  }
}
// the document names another of the agent's players → probably the wrong file (or a copied form)
function otherName(doc: string, pl: any, players: any[]): string | null {
  const norm = (x: string) => x.replace(/[\u200e\u200f\u202a-\u202e׳'"״]/g, "").replace(/\s+/g, " ").trim();
  const head = " " + norm(doc.slice(0, 2500)).replace(/[,.:;()\[\]|]/g, " ") + " ";
  const has = (p: any) => norm(p.name).split(" ").filter((w) => w.length > 2).length >= 2 && head.includes(" " + norm(p.name) + " ");
  if (has(pl)) return null;
  const o = players.find((p) => p.id !== pl.id && has(p));
  return o ? o.name : null;
}

// what the document clearly has but the result is missing: shown to the agent so nothing is approved by mistake
function checkFields(f: Record<string, any>, doc: string, kind: boolean | string): string[] {
  const w: string[] = [];
  const club = kind === true || kind === "club" || kind === "loan";
  if (!f.end_date) w.push("מועד סיום");
  if (!f.start_date) w.push("מועד תחילה");
  if (club && kind !== "loan" && /אופצי/.test(doc) && !f.extension_option) w.push("אופציה");
  if (club && /דקות/.test(doc) && /\d\s*%/.test(doc) && f.minutes_commitment_pct == null) w.push("התחייבות לדקות");
  if (/(?:פיצוי|קנס)[^.]{0,80}\d[\d,]{2,}|\d[\d,]{2,}\s*(?:₪|ש"ח)[^.]{0,80}(?:פיצוי|קנס)/.test(doc) && !f.release_clause) w.push("פיצוי / קנס");
  return w;
}

// a long contract: the opening (parties, dates) and every paragraph about the term, dates, money, options, minutes and penalties
function keyParts(doc: string, max: number): string {
  if (doc.length <= max) return doc;
  const head = doc.slice(0, 2500);
  const paras = doc.slice(2500).split(/\n(?=\s*\d+(?:\.\d+)*\.?\s)|\n{2,}/);
  const key = /תקופ|תוקף|תאריך|לידה|עד ל?יום|שנים|שנתיים|חודשים|עונ|אופצי|הארכ|דקות|%|₪|ש"ח|שכר|תשלום|עמלה|פיצוי|קנס|שחרור|השאל|term|period|valid|date|birth|fee|commission|option|salary|penalt|minutes|مدة|تاريخ|عمولة/i;
  let out = head + "\n…\n";
  for (const p of paras) { if (!key.test(p)) continue; if (out.length + p.length > max) break; out += p.trim() + "\n"; }
  return out;
}

// contract fields from the document text, in one small request (no tools, no chat history)
async function extractContract(doc: string, kind: boolean | string, groqKey?: string, key?: string) {
  const loan = kind === "loan", club = kind === true || kind === "club" || loan;
  if (doc.replace(/\s+/g, "").length < 40) return { fields: {}, error: "no_text" };
  const want = loan
    ? "start_date, end_date, loan_from_club (הקבוצה המשאילה), loan_to_club (הקבוצה שאליה מושאל), minutes_commitment_pct (מספר), performance_clause (סעיף דקות משחק / ביצועים – מה נדרש ומה קורה אם לא מתקיים), salary (שכר וחלוקת שכר בין הקבוצות), purchase_option (אופציית רכישה וסכום), recall_clause (החזרה מוקדמת של השחקן מההשאלה), extension_option (אופציה להארכת ההשאלה עצמה בלבד), release_clause (דמי השאלה, תשלומים ופיצויים מוסכמים – הסכום ובגין מה), player_birth_date"
    : club
    ? "start_date, end_date, minutes_commitment_pct (מספר), salary (שכר ותשלומים לשחקן), release_clause (סעיף שחרור, פיצוי, קנס או תשלום שהשחקן או הוריו חייבים), extension_option (אופציה להארכת החוזה: לאיזו עונה, מי מממש ועד איזה מועד), discounts (הנחות בדמי פעילות וכו'), travel_allowance, agent_fee, performance_clause (סעיף דקות משחק / ביצועים: מה נדרש – אחוז דקות, הופעות, שערים – עד מתי, ומה קורה אם לא מתקיים), player_birth_date"
    : "start_date, end_date, agent_fee, player_birth_date";
  const sys = `אתה מחלץ נתונים מחוזה כדורגל (בעברית, באנגלית או בערבית; הטקסט מסריקה ועלול להכיל שגיאות). קרא את כל המסמך מילה במילה. החזר JSON בלבד עם השדות: ${want}. ערכי הטקסט בעברית.
תאריכים בפורמט YYYY-MM-DD ("15 ביולי 2026" → 2026-07-15). end_date = תום תוקף/תקופת החוזה (אם כתוב משך, למשל "לשנתיים", חשב מתאריך התחילה). "לעונת המשחקים 2026-2027" (או 2026/27) = מ-2026-07-01 עד 2027-06-30; כמה עונות = עד 30 ביוני של שנת הסיום של העונה האחרונה. תאריך יעד למו"מ על הארכה, חלון העברות או תאריך חתימה – אינם תאריך הסיום. start_date = תחילת התקופה (אם לא כתוב – תאריך החתימה). player_birth_date = תאריך הלידה של השחקן (לא של ההורה).${loan ? ` בהסכם השאלה: start_date = תחילת ההשאלה (אם לא כתוב – תאריך כריתת ההסכם), end_date = סוף תקופת ההשאלה בלבד (\"עד לתום עונת 2026/27\" → 2027-06-30), לא תקופת החוזה המקורי ולא אופציות. כל שדה מתאר רק את נושא המסמך עצמו: בהסכם השאלה – את ההשאלה בלבד. אופציות, הארכות ותקופות של החוזה המקורי (למשל אופציה של המועדון להאריך את החוזה שלו עם השחקן) אינן אופציה של ההשאלה – השמט אותן.` : " אופציה להארכת החוזה (\"לקבוצה נתונה האופציה להאריך...\", \"ואופציה לעונות...\") – חובה למלא ב-extension_option את כל האופציה: כל העונות שהיא כוללת, מי מממש, עד איזה מועד ובאיזה אופן. אם האופציה מוזכרת ביותר מסעיף אחד (למשל בסעיף תקופת ההסכם ובסעיף מימוש האופציה) – אחד את כל הפרטים מכל הסעיפים לשדה אחד, אל תסתפק בסעיף אחד. מספרים הפוכים מהסריקה (\"2028 - 2027\") = עונת 2027/28."} end_date = סוף התקופה המחייבת בלבד; עונות אופציה אינן חלק מהתקופה. minutes_commitment_pct = האחוז מדקות המשחק שמופיע בכל סעיף על דקות משחק (גם אם הוא תנאי לשחרור או להשאלה), ו-performance_clause = תיאור הסעיף במשפט. סעיף פיצוי, קנס או תשלום (בכל סוג מסמך): הסכום ומשפט אחד שמפרט מי משלם, למי, ובגין איזה מעשה מוגדר בדיוק (אם הפיצוי מפנה לסעיף אחר – קרא את הסעיף ההוא ותאר במילים מה הוא מחייב; אסור לכתוב רק "הפרת סעיף 4" או "הפרת תנאים"), למשל "100,000 ₪ – ישלם המועדון לשחקן אם לא יעמוד בהתחייבות לשתף אותו ב-50% מהדקות". כל שדה הוא מחרוזת אחת בעברית (לא אובייקט ולא רשימה), קצרה. עבור על כל סעיפי המסמך עד הסוף – אל תפספס אופציה, הנחה, פיצוי או קנס שמופיעים בהמשך. שדה שלא מופיע – השמט. אל תמציא.`;
  const user = keyParts(doc, 7000);
  if (key) {
    const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 600, system: sys, messages: [{ role: "user", content: user }] }) });
    if (!r.ok) return { fields: {}, error: "model" };
    const out = await r.json();
    try { const f0 = JSON.parse((out.content?.[0]?.text || "{}").replace(/^[^{]*/, "").replace(/[^}]*$/, "")); if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f0.end_date || ""))) applyDurationRule(f0, doc); delete f0.term_note; return { fields: applySeasonRule(f0, doc) }; } catch { return { fields: applySeasonRule({}, doc), error: "parse" }; }
  }
  let res = await groqCall(groqKey!, { messages: [{ role: "system", content: sys }, { role: "user", content: user }], temperature: 0, max_tokens: 2500, response_format: { type: "json_object" } }, GROQ_MODELS);
  if (!res.ok && res.status === 400) res = await groqCall(groqKey!, { messages: [{ role: "system", content: sys }, { role: "user", content: user }], temperature: 0, max_tokens: 2500 }, GROQ_MODELS);
  // the fixed rules run even when the model fails, so the term, options and minutes are never lost
  let termNote = "";
  const rules = (f: Record<string, any>) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f.end_date || ""))) applyDurationRule(f, doc); termNote = f.term_note || ""; delete f.term_note; applySeasonRule(f, doc); if (club && !loan) applyOptionRule(f, doc); if (club) applyMinutesRule(f, doc); normMinutes(f); return f; };
  if (!res.ok) { const g = rules({}); return { fields: g, warnings: checkFields(g, doc, kind), error: res.status === 429 ? "busy" : "model" }; }
  try {
    const f = JSON.parse((res.data.choices?.[0]?.message?.content || "{}").replace(/^[^{]*/, "").replace(/[^}]*$/, ""));
    for (const k of Object.keys(f)) {
      if (f[k] === null || f[k] === "") delete f[k];
      else if (typeof f[k] === "object") f[k] = Array.isArray(f[k]) ? f[k].map((x: any) => typeof x === "object" && x ? Object.values(x).join(" ") : x).join("; ") : Object.values(f[k]).join(", ");
    }
    const g = rules(f);
    await explainRefs(g, doc, groqKey);
    const w = checkFields(g, doc, kind); if (termNote && g.end_date) w.push(`מועד הסיום לא כתוב במפורש – חושב לפי "${termNote}" (בדוק)`);
    return { fields: g, warnings: w };
  } catch { const g = rules({}); return { fields: g, warnings: checkFields(g, doc, kind), error: "parse" }; }
}

// ---------------------------------------------------------------- regulations assistant
// Answers only from the IFA regulations text (reg_chunks): 1) the model turns the question into search terms,
// 2) the best-matching sections are pulled, 3) the model answers from them, citing regulation, section and page.
// the first {...} in a model reply (models without JSON mode sometimes wrap it in text)
function jsonIn(t: string): any { const a = t.indexOf("{"), b = t.lastIndexOf("}"); return JSON.parse(a >= 0 && b > a ? t.slice(a, b + 1) : "{}"); }
async function regsAnswer(b: { text: string; history?: { role: string; text: string }[] }, groqKey: string) {
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const q = String(b.text || "").trim().slice(0, 1200);
  if (!q) return { answer: "", sources: [] };
  const hist = (b.history || []).slice(-4).map((h) => `${h.role === "user" ? "שאלה" : "תשובה"}: ${String(h.text).slice(0, 500)}`).join("\n");
  // a scenario with several elements is split into its questions, and each one is searched on its own
  const kw = await groqCall(groqKey, { temperature: 0, max_tokens: 2500, reasoning_effort: "low", messages: [
    { role: "system", content: 'You prepare a football agent\'s question about Israeli Football Association regulations (registration, minors\' status and transfers incl. training compensation, football agents, budget control and player contracts in professional leagues, Liga A supervision, dispute resolution / arbitration) for search. Split it into its separate legal questions (1-4; a simple question = 1). For each give 6-10 short Hebrew search terms (1-2 words) as they would appear in the regulation text: key nouns, singular/plural, synonyms (e.g. השאלה/מושאל, חלון/תקופת הרישום, קטין, הסכם הכשרה, פיצוי/קידום ואימון, עמלה/עמלת שירות, הסכם ייצוג, סוכן). Also think which regulation covers each part: agent fees and representation → סוכן, עמלת שירות; a minor (under 18) → קטין. Also list the regulations involved, by code: rishom = registration, loans, transfers of adult players, registration periods; ktinim = minors under 17-18, training agreements, training compensation, integration grants; sochnim = agents, representation, fees; bakara = budget control, professional contracts, salaries; ligaa = Liga A supervision; mahloket = disputes, arbitration, claims. Return JSON {"regs":["code",...],"parts":[{"q":"the sub-question in Hebrew","terms":[...]}]}. No English terms.' },
    { role: "user", content: (hist ? `השיחה עד עכשיו:\n${hist}\n\n` : "") + `השאלה: ${q}` }] }, ["openai/gpt-oss-20b", "qwen/qwen3.8-27b", "openai/gpt-oss-120b"]);
  let parts: { q: string; terms: string[] }[] = []; let regHint: string[] = [];
  try { regHint = (jsonIn(kw.data.choices[0].message.content).regs || []).map((x: any) => String(x).trim()); } catch { /* none */ }
  try { parts = (jsonIn(kw.data.choices[0].message.content).parts || []).slice(0, 4).map((p: any) => ({ q: String(p.q || ""), terms: (p.terms || []).map((t: any) => String(t).trim()).filter((t: string) => t.length >= 2).slice(0, 12) })); } catch { /* fall back below */ }
  const qWords = (q.match(/[\u05D0-\u05EA"'׳]{3,}/g) || []).filter((w) => !/^(מה|האם|איך|כמה|מתי|למה|אני|אפשר|יכול|רוצה|לגבי|בעניין|שלי|הוא|היא|עכשיו|אם|כן)$/.test(w));
  if (!parts.length) parts = [{ q, terms: qWords }];
  const seen = new Set<number>(); const cand: any[] = [];
  for (const p of parts) {
    const { data, error } = await admin.rpc("search_regs", { terms: [...p.terms, ...(parts.length === 1 ? qWords : [])], lim: parts.length === 1 ? 30 : 14 });
    if (error) return { error: "search", answer: "", sources: [] };
    for (const h of data || []) if (!seen.has(+h.id)) { seen.add(+h.id); cand.push(h); }
  }
  // like a lawyer with the table of contents: the model sees every section of the regulations (opening words)
  // plus the search hits, and picks the sections that answer each part of the question
  const REGS: Record<string, string> = { rishom: "תקנון הרישום", ktinim: "תקנון מעמד והעברות שחקנים קטינים", sochnim: "תקנון סוכני כדורגל", bakara: "תקנון בקרת התקציבים", ligaa: "תקנון פיקוח ובקרה ליגה א'", mahloket: "תקנון המוסד ליישוב מחלוקות" };
  const { data: toc } = await admin.rpc("regs_toc");
  // the free tier takes about 8000 tokens a request (input + output): only the regulations involved go in, within a budget
  const order = [...new Set([...regHint, ...cand.slice(0, 12).map((h) => Object.keys(REGS).find((k) => REGS[k] === h.reg_name))].filter((c): c is string => !!c && !!REGS[c]))];
  if (/סוכן|עמל|ייצוג/.test(q) && !order.includes("sochnim")) order.push("sochnim");
  // a claim, a dispute or a deadline to sue is the dispute-resolution regulation's subject – it goes first
  if (/תבע|תביע|בורר|סכסוך|מחלוק|התיישנ|ערעור|גישור/.test(q)) { const i = order.indexOf("mahloket"); if (i >= 0) order.splice(i, 1); order.unshift("mahloket"); }
  if (/בקרת התקציב|משכורת|שכר|ערבות|דוחות כספיים/.test(q) && !order.includes("bakara")) order.push("bakara");
  // a minor (under 17) is governed by the minors' regulation first – the registration regulation's transfer chapters are for adults
  if (/קטין|הסכם הכשרה|בן\s*1[0-6](?!\d)|בת\s*1[0-6](?!\d)|גיל\s*1[0-6](?!\d)/.test(q)) { const i = order.indexOf("ktinim"); if (i >= 0) order.splice(i, 1); order.unshift("ktinim"); }
  const tocOf = (code: string) => `## ${code} = ${REGS[code]}\n` + (toc || []).filter((t: any) => t.reg === code && !/פסקה/.test(t.section))
    .sort((x: any, y: any) => (parseInt(x.section) || 999) - (parseInt(y.section) || 999)).map((t: any) => `${t.section}: ${t.snippet.slice(0, 55)}`).join("\n");
  let tocText = ""; for (const code of order) { const t = tocOf(code); if (tocText && tocText.length + t.length > 9800) continue; tocText += (tocText ? "\n" : "") + t; }
  const hitsText = cand.slice(0, 16).map((h) => `${Object.keys(REGS).find((k) => REGS[k] === h.reg_name)} ${h.section || "-"}: ${h.text.replace(/\s+/g, " ").slice(0, 80)}`).join("\n");
  const rr = await groqCall(groqKey, { temperature: 0, max_tokens: 1200, reasoning_effort: "low", messages: [
    { role: "system", content: 'You are an expert in Israeli Football Association regulations. Below is the table of contents of six regulations (code, section number: opening words) and search hits. Choose ONLY the sections that decide exactly what the agent asked – the main rule and the exceptions or conditions that change the answer to that specific question (a claim, where to sue, deadlines and fees → mahloket: jurisdiction, opening a case, limitation, fees). Do NOT add sections about matters the question does not ask about (compensation, fees, registration periods, agents\' duties, other regulations) unless the question asks about them or they change the answer. Fewer, precise sections are better than many. A player under 17 (a minor, a training agreement) is governed by ktinim (moves, training agreement, compensation and its cases), not by the adult transfer chapters of rishom. At most 6, in the logical order of the analysis. Return JSON {"pick":[{"reg":"code","section":"number or appendix heading as written"}]}.' },
    { role: "user", content: `השאלה: ${q}\n${parts.length > 1 ? `חלקי השאלה:\n${parts.map((p, i) => `${i + 1}. ${p.q}`).join("\n")}\n` : ""}\nתוכן העניינים:\n${tocText}\n\nתוצאות חיפוש:\n${hitsText}` }] }, ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]);
  let chosenSecs: { reg: string; section: string }[] = [];
  try { chosenSecs = (jsonIn(rr.data.choices[0].message.content).pick || []).filter((x: any) => REGS[x.reg] && x.section).slice(0, 10).map((x: any) => ({ reg: x.reg, section: String(x.section).trim() })); } catch { /* search order only */ }
  // an agent dealing with a minor: the minors' rules of the agents regulation always apply (contact window, CDP, no fee before the first employment contract)
  const modelPicked = chosenSecs.length;
  const minor = /קטין|נער|ילד|בן\s*1[0-7](?!\d)|בת\s*1[0-7](?!\d)|גיל\s*1[0-7](?!\d)/.test(q);
  if (minor && /סוכן|עמל|ייצוג|מייצג/.test(q))
    for (const sec of ["21", "22", "28"]) if (!chosenSecs.some((c) => c.reg === "sochnim" && c.section === sec)) chosenSecs.push({ reg: "sochnim", section: sec });
  console.log("regs plan", JSON.stringify({ parts: parts.map((p) => p.q), picked: chosenSecs }));
  const chosenRows: any[] = [];
  for (const c of chosenSecs) {
    const q2 = admin.from("reg_chunks").select("id,reg_name,chapter,section,title,page,text").eq("reg", c.reg);
    const { data: rows } = /^\d+$/.test(c.section) ? await q2.eq("section", c.section).order("id").limit(2) : await q2.like("section", `${c.section}%`).order("id").limit(3);
    for (const h of rows || []) if (!chosenRows.some((x) => x.id === h.id)) chosenRows.push(h);
  }
  // exceptions: sections that say a picked section "לא יחולו" / "על אף" / "בכפוף" are part of the answer too
  for (const code of new Set(chosenSecs.map((c) => c.reg))) {
    const nums = new Set(chosenSecs.filter((c) => c.reg === code && /^\d+$/.test(c.section)).map((c) => c.section));
    if (!nums.size) continue;
    const { data: ex } = await admin.from("reg_chunks").select("id,reg_name,chapter,section,title,page,text").eq("reg", code).or("text.ilike.%לא יחולו%,text.ilike.%על אף האמור%,text.ilike.%לא יהיה רשאי%").limit(60);
    let added = 0;
    for (const h of ex || []) {
      if (added >= 3 || chosenRows.some((x) => x.id === h.id) || nums.has(h.section)) continue;
      const refd = [...h.text.matchAll(/סעיפ\S*([^.;:]{0,45})/g)].flatMap((m) => m[1].match(/\d{1,3}/g) || []);
      if (refd.some((n) => nums.has(n))) { chosenRows.push(h); added++; }
    }
  }
  const chosen = chosenRows.map((h) => +h.id);
  const ordered = [...chosenRows, ...cand.filter((h) => !chosen.includes(+h.id))];
  const pick: any[] = []; let size = 0;
  for (const h of ordered.slice(0, modelPicked ? chosen.length + 2 : chosen.length + 8)) { if (size + h.text.length > 8200) continue; pick.push(h); size += h.text.length; }
  // sections the picked text points to ("בכפוף להוראות סעיף 14") are pulled in too, from the same regulation
  const refs = new Map<string, Set<string>>();
  for (const h of pick) for (const m of h.text.matchAll(/סעיפים?\s*(?:קטן\s*)?\(?([0-9]{1,3})/g)) {
    if (!refs.has(h.reg_name)) refs.set(h.reg_name, new Set()); refs.get(h.reg_name)!.add(m[1]);
  }
  for (const [reg, secs] of refs) {
    const { data: more } = await admin.from("reg_chunks").select("id,reg_name,chapter,section,title,page,text").eq("reg_name", reg).in("section", [...secs]).limit(12);
    for (const h of more || []) { if (pick.some((x) => x.id === h.id) || size + h.text.length > 8800) continue; pick.push(h); size += h.text.length; }
  }
  if (!modelPicked) for (const h of ordered.slice(chosen.length + 8)) { if (pick.some((x) => x.id === h.id) || size + h.text.length > 8200) continue; pick.push(h); size += h.text.length; }
  if (!pick.length) return { answer: "לא מצאתי בתקנונים סעיף שעוסק בזה. נסה לנסח את השאלה במילים אחרות, או לפתוח את התקנון הרלוונטי.", sources: [] };
  const secName = (x: string) => /פסקה/.test(x) ? x : `סעיף ${x}`;
  const where = (h: any) => `${h.reg_name}${h.section ? ` · ${secName(h.section)}${/פסקה/.test(h.section) ? ` (עמ' ${h.page})` : ""}` : ""}`;
  // reading notes for closed lists the model tends to misread (facts about the text itself, not interpretation)
  const NOTES: Record<string, string> = {
    "ktinim|18": "הערת קריאה: זו רשימה סגורה ('אך ורק'). מעבר בהסכמת הקבוצה המעבירה (סעיף 10(ב)) אינו נמנה בה – במעבר כזה התקנון אינו מקנה זכות לפיצוי, והתשלום נקבע בהסכמה בין הקבוצות.",
    "ktinim|15": "הערת קריאה: הסעיף מונה את 10(ג), 10(ד), 11 ו־12 כסעיפים שלא יחולו בתקופת הסכם הכשרה. מעבר בהסכמת הקבוצה (10(ב)) אינו ביניהם.",
    "sochnim|1": "הערת קריאה: לפי ההגדרה, 'אדם קשור' הוא מי שקשור לסוכן בעבודת הסוכנות (אותה סוכנות, שיתוף פעולה, הסדר), וחלופה (6) מדברת על 'הסוכן האחר' – קרוב משפחה שהוא בעצמו סוכן. קרוב משפחה שהוא בעל תפקיד בקבוצה (למשל מנהל מקצועי) אינו נכלל בהגדרה; ניגוד העניינים במקרה כזה נובע מסעיף 29(ד) ו־29(ח).",
    "sochnim|29": "הערת קריאה: 29(ז)(2) אוסר טובת הנאה לפרט (השחקן או המאמן) או לקרוב משפחתו, לאפוטרופוס או לחברו – קרובי הלקוח, לא קרובי הסוכן. 29(ח) מחייב לגלות ללקוח ניגוד עניינים בפועל או בכוח.",
    "ktinim|44": "הערת קריאה: המענקים משולמים רק כשהקבוצה קלטה את השחקן מכוח סעיפים 10(א), 10(ג), 10(ד), 11 או 12 – לא לשחקן שגדל בקבוצה עצמה בלי שנקלט ממנה. כשהמענק חל: אחרי 5 משחקי ליגה מקצוענית בשורות הקבוצה הקולטת (45(א)), לכל הקבוצות שבהן שיחק בין 12 ל־21 (45(ד)), לפי הסכום לכל שנה בטבלת מענק ההשתלבות.",
  };
  const passages = pick.map((h) => `[#${h.id}] ${where(h)}\n${h.text}${NOTES[`${Object.keys(REGS).find((k) => REGS[k] === h.reg_name)}|${h.section}`] ? `\n(${NOTES[`${Object.keys(REGS).find((k) => REGS[k] === h.reg_name)}|${h.section}`]})` : ""}`).join("\n\n");
  const ask = (extra = "", rf = true) => groqCall(groqKey, { temperature: 0, max_tokens: 2300, ...(rf ? { response_format: { type: "json_object" } } : {}), messages: [
    { role: "system", content: `אתה עוזר תקנונים לסוכני כדורגל בישראל. ענה אך ורק לפי קטעי התקנונים של ההתאחדות לכדורגל שמצורפים (תקנון הרישום, תקנון מעמד והעברות שחקנים קטינים, תקנון סוכני כדורגל, תקנון בקרת התקציבים, תקנון פיקוח ובקרה ליגה א', תקנון המוסד ליישוב מחלוקות).
כללים:
- מבנה התשובה – תמיד בדיוק כך, בעברית פשוטה:
  (א) בלוק לכל סעיף רלוונטי, לפי הסדר ההגיוני של הניתוח: קודם הסעיף שקובע את הכלל או את תנאי הסף, אחריו החריגים וההגבלות, ובסוף התוצאות (פיצוי, סנקציה, מועדים). עד 4 בלוקים – רק הסעיפים שמכריעים (סעיפים צמודים באותו נושא, כמו 29 ו-30, בבלוק אחד). כל בלוק הוא בדיוק 3 שורות:
      "📘 <שם התקנון בקיצור ברור: תקנון הרישום / תקנון הקטינים / תקנון הסוכנים / תקנון בקרת התקציבים / תקנון ליגה א' / תקנון יישוב מחלוקות> · סעיף X"
      "📌 מה הסעיף אומר: <בכמה מילים, עד משפט אחד>"
      "← יישום על המקרה: <משפט או שניים: איך הסעיף חל על העובדות שבשאלה – איזה תנאי מתקיים ואיזה לא>"
     בין בלוק לבלוק שורה ריקה. בלי נקודות ובלי פסקאות נוספות בתוך בלוק.
  (ב) אחרי כל הבלוקים – פסקה אחת שמתחילה בדיוק ב-"🧩 יישום כולל:" (באותה שורה, 2–4 משפטים): איך הסעיפים פועלים יחד על המקרה – מה הכלל, מה החריג או התנאי, איזה סעיף גובר ולמה, ואיך סעיף אחד משנה את התוצאה של אחר. אם יש קריאה אחרת אפשרית – משפט אחד שמסביר למה היא לא מתאימה כאן.
  (ג) בסוף תמיד פסקה שמתחילה ב-"בשורה התחתונה:" – פסקה רגילה וקולחת של 2–4 משפטים מלאים בעברית פשוטה, כמו שעורך דין מסביר ללקוח: מה המסקנה, ולמה (על איזה סעיף היא נשענת, במילים). בלי חיצים (←), בלי רשימות, בלי סוגריים של מספרי סעיפים ברצף ובלי קיצורים. אסור לסיים בלי "בשורה התחתונה".
  בפיצוי ובתשלומים כתוב במדויק מי משלם ולמי (למשל "הקבוצה הקולטת משלמת לקבוצה המעבירה") – גם בשורה התחתונה.
  התמקדות: ענה רק על מה שנשאל, על העובדות שבשאלה בלבד. קטעים שהתקבלו ואינם נוגעים ישירות לשאלה (למשל רישום, תקופות רישום, פיצוי, סוכנים – כשלא נשאלו עליהם) – אל תכתוב עליהם כלל. אל תוסיף "אם היה…" על מצבים שלא נשאלו.
  הפניה לסעיף אחר: בכל מקום שאתה מזכיר מספר של סעיף אחר (גם בתוך "מה הסעיף אומר", "יישום", "יישום כולל" ו"בשורה התחתונה") – כתוב מיד אחריו בסוגריים 2–6 מילים מה הוא קובע, גם אם הסברת אותו כבר למעלה. לא "לפי סעיפים 10(ג), 11 ו-12" אלא למשל: "סעיף 11 (הודעת עזיבה בכתב עד גיל 15) וסעיף 12 (הודעת עזיבה בכתב מגיל 15 עד 17)". אל תזכיר תתי-סעיפים או סעיפים שלא נוגעים לשאלה.
  בלוק רק לסעיף שמשנה את התשובה. סעיף שרק מונה רשימה כללית של מקרים – רק אם אחד המקרים שבו הוא בדיוק המקרה שנשאל.
  אל תוסיף שום טקסט לפני הבלוק הראשון. בתוך בלוק אין צורך לחזור על המקור בסוגריים.
- כמה שאלות שקשורות זו לזו (או סיטואציה עם כמה רכיבים): (1) נתח כל שאלה בנפרד תחת כותרת משלה בשורה ("1. <השאלה בקצרה>:"), עם בלוקי הסעיפים שלה בלבד – בלי "🧩 יישום כולל" ובלי "בשורה התחתונה" לכל שאלה;  (2) אחרי כל הניתוחים – פסקה בשורה משלה שמתחילה בדיוק ב-"🔗 הקשר בין השאלות:" (במקום "🧩 יישום כולל:", וכוללת גם את היישום הכולל של הסעיפים) ובה הסבר ברור איך התשובה לשאלה אחת משפיעה על השנייה (למשל: מה שנקבע בשאלה 1 הוא תנאי, מגבלה או נקודת מוצא לשאלה 2), מה משתנה בתשובה אם משנים עובדה באחת מהן, ואיזה סעיף מחבר ביניהן; (3) רק אז "בשורה התחתונה:" שמסכמת את המסקנה המאוחדת ומסבירה במילים, כפסקה רגילה בלי חיצים, איך הגעת אליה. המסקנה חייבת לנבוע מהניתוח ומהקשר, ולא לסתור אף אחד מהם. אם השאלות לא קשורות באמת – כתוב זאת במשפט אחד ב"🔗 הקשר בין השאלות:".
- בשאלה עם כמה רכיבים (סיטואציה): נתח כל רכיב בנפרד, תחת כותרת קצרה בשורה משלה (למשל "1. האם יכול לעבור:"), ובסוף שורת "בשורה התחתונה:" עם הסיכום. השתמש רק בקטעים שעונים ישירות על מה שנשאל.
- כשסעיף אומר שסעיפים מסוימים "לא יחולו", בדוק אילו דרכים אחרות עדיין פתוחות (למשל בהסכמה, או לפי תנאי ההסכם) ואמור זאת.
- אחרי כל קביעה ציין בסוגריים את המקור בדיוק כפי שמופיע בכותרת הקטע: (שם התקנון, סעיף X(תת-סעיף)), ובקטעים מנספח או תוספת: (שם התקנון, התוספת/הנספח, פסקה X). אל תמציא מספרי סעיפים ואל תעתיק מספרים שאינם בכותרת. אם השאלה נוגעת לכמה תקנונים – שלב ביניהם וציין כל אחד.
- שים לב לחריגים, תנאים והפניות בין סעיפים ("בכפוף ל…", "על אף האמור…") וכלול אותם כשהם רלוונטיים.
- החל כל מגבלה על העובדות שבשאלה עצמה: למשל ספור במפורש באילו קבוצות השחקן רשום ובאילו שיחק העונה (גם קבוצת האם אם שיחק בה לפני ההשאלה), ואמור אם התרחיש עומד במגבלה או חורג ממנה ומה המשמעות המעשית. אל תניח עובדה שלא נמסרה (למשל ששיחק בקבוצת האם לפני ההשאלה): אם התוצאה תלויה בה – כתוב את שתי האפשרויות ("אם לא שיחק בקבוצה א' העונה – … ; אם שיחק – …").
- בתרחיש עם כמה פעולות ברצף (השאלה, חזרה, השאלה נוספת) – בדוק כל שלב גם מול ההגבלות על הפעולה הבאה (למשל מה נאסר אחרי השאלה שנייה).
- סעיף חל רק על המצב שהוא עוסק בו (למשל סעיף על "השאלת משנה" אינו חל על השאלה רגילה). אל תרחיב סעיף למצב אחר ואל תכתוב "רלוונטי גם ל…"; אם אין הוראה מפורשת למצב – אמור שאין.
- הגדרה חלה רק כפי שהיא כתובה: אל תכניס אדם או מצב להגדרה (למשל "אדם קשור") אם הוא לא עומד באחת החלופות שבה במפורש; אם לא – אמור שהוא לא נכלל בהגדרה ובדוק אם חובה כללית אחרת עדיין חלה.
- דוגמה לקריאה מדויקת: בתקנון הסוכנים, חלופה (6) בהגדרת "אדם קשור" מדברת על "הוא והסוכן האחר" – כלומר קרוב משפחה שהוא עצמו סוכן. קרוב משפחה שהוא בעל תפקיד בקבוצה לא נכלל בה במפורש; במקרה כזה אמור זאת, והסבר שחובת ההימנעות והגילוי של ניגוד עניינים, בפועל או בכוח (סעיף 29(ד), 29(ח)), חלה בכל מקרה.
- הערות שמסומנות "הערת קריאה" הן עזר להבנת הטקסט: השתמש בתוכן שלהן אבל אל תזכיר אותן, וצטט את הסעיף עצמו.
- תתי-סעיפים תמיד באותיות עבריות כמו בתקנון: (א), (ב), (ג)… – לעולם לא (a), (b).
- "בשורה התחתונה" חייבת להתאים לניתוח שמעליה ולא לסתור אף סעיף שציטטת, ולהיות כתובה כפסקה רגילה – בלי חיצים.
- לפני שאתה קובע שזכות או חובה קיימת, בדוק את תנאי הסף של הסעיף (על מי ובאילו נסיבות הוא חל, למשל "ככל שקבוצה קלטה שחקן מכוח סעיפים…", מספר משחקים, גיל) ואמור במפורש אם הם מתקיימים בעובדות שבשאלה או תלויים בעובדה שלא נמסרה.
- סעיף שמונה רשימה סגורה ("אך ורק בהתקיים אחד מן המקרים"): קבע באיזה מקרה בדיוק נמצא התרחיש (למשל מעבר בהסכמת הקבוצה לפי 10(ב)), ואם המסלול הזה לא ברשימה – כתוב שהזכות לא קמה מכוח התקנון (והעניין נקבע בהסכמה בין הצדדים), גם בשורה התחתונה.
- מועדים: אל תחשב תאריך מדויק אם מועד הבסיס (למשל סיום העונה) לא כתוב בקטעים; כתוב את הכלל ("18 חודשים מתום עונת 2025/26"). אם בכל זאת מחשבים – הוסף את מספר החודשים במדויק.
- "איפה תובעים": צטט את סעיף הסמכות (למשל סעיף 8 ותת-הסעיף שמתאים לצדדים), לא רק את סעיף פתיחת ההליך.
- טבלת סכומים: הסבר מה כל שורה/עמודה מייצגת בדיוק כפי שכתוב (למשל סכום לכל שנת אימון לפי גיל), ואל תמציא דוגמאות חישוב שלא נובעות מהעובדות.
- מספרים, גילים, מועדים, אחוזים וסכומים – בדיוק כפי שכתובים בקטעים. בלי להמציא ובלי ידע חיצוני. אם סעיף מפנה לדין (למשל "הגיל שבו הוא רשאי, לפי דיני מדינת ישראל, לחתום על הסכם עבודה") – אל תנקוב בגיל או במספר מהזיכרון; כתוב שהתקנון מפנה לדין ושהגיל לא מופיע בו.
- קרא בדיוק על מי חל כל סעיף (למשל טובת הנאה "לפרט, או לקרוב משפחתו" – כלומר קרובי השחקן, לא קרובי הסוכן). אל תצטט סעיף שלא מופיע בקטעים.
- אם הקטעים לא עונים על השאלה במלואה – אמור זאת במפורש וציין איזה תקנון כנראה עוסק בזה.
- אל תתן ייעוץ משפטי אישי; זו הסבר של לשון התקנון.
- אם השאלה בכלל לא עוסקת בתקנונים (תוצאות, שחקנים, חדשות וכד') – החזר בדיוק: "עוזר התקנונים עונה רק על שאלות לפי תקנוני ההתאחדות. לשאלות אחרות – העוזר הכללי של האפליקציה." ו-used ריק.
- תמיד בעברית בלבד.
- בתוך התשובה אל תכתוב את מספרי הקטעים (#).
החזר JSON בלבד: {"answer":"...","used":[מספרי הקטעים (#) שעליהם התשובה נשענת]}` },
    { role: "user", content: `${hist ? `השיחה עד עכשיו:\n${hist}\n\n` : ""}השאלה: ${q}${parts.length > 1 ? `\n\nרכיבי השאלה:\n${parts.map((p, i) => `${i + 1}. ${p.q}`).join("\n")}` : ""}\n\nקטעי התקנונים:\n${passages}${extra}` }] }, GROQ_MODELS);
  let res = await ask();
  // the JSON mode sometimes rejects a long Hebrew answer ("json_validate_failed"): once more without it, parsed leniently
  if (!res.ok) res = await ask("", false);
  if (!res.ok) return { error: res.status === 429 || res.status === 413 ? "busy" : "model", answer: "", sources: [] };
  let answer = "", used: number[] = [];
  try { const o = JSON.parse((res.data.choices?.[0]?.message?.content || "{}").replace(/^[^{]*/, "").replace(/[^}]*$/, "")); answer = String(o.answer || "").replace(/\(([a-iyz])\)/g, (_m: string, l: string) => `(${"אבגדהוזחטיז"["abcdefghiyz".indexOf(l)]})`).replace(/\s+•\s*/g, "\n• ").replace(/\(\s*#?\d+(?:\s*,\s*#?\d+)*\s*\)/g, "").replace(/\s*[–-]?\s*#\d+/g, "").replace(/\s*\(\s*[,،]?\s*\)/g, "").replace(/\s*\(סעיף [^()]{1,12}\)(?=\s*\((?:תקנון|סעיף))/g, "").replace(/\[\s*\]/g, "").trim(); used = (o.used || []).map((x: any) => +String(x).replace(/\D/g, "")); } catch { /* empty */ }
  // a bare summary without the details and their sources: ask once more for the full answer
  if (answer && !/סעיף|פסקה/.test(answer) && !answer.startsWith("עוזר התקנונים עונה רק")) {
    const again = await ask("\n\nהערה: התשובה חייבת לפרט כל רכיב של השאלה בנקודות, ואחרי כל קביעה את המקור (שם התקנון, סעיף).");
    if (again.ok) try { const o = jsonIn(again.data.choices?.[0]?.message?.content || "{}"); const a2 = String(o.answer || ""); if (/סעיף|פסקה/.test(a2)) { answer = a2.replace(/\(([a-iyz])\)/g, (_m: string, l: string) => `(${"אבגדהוזחטיז"["abcdefghiyz".indexOf(l)]})`).replace(/\s+•\s*/g, "\n• ").replace(/\(\s*#?\d+(?:\s*,\s*#?\d+)*\s*\)/g, "").replace(/\s*[–-]?\s*#\d+/g, "").replace(/\s*\(\s*[,،]?\s*\)/g, "").replace(/\s*\(סעיף [^()]{1,12}\)(?=\s*\((?:תקנון|סעיף))/g, "").replace(/\[\s*\]/g, "").trim(); used = (o.used || []).map((x: any) => +String(x).replace(/\D/g, "")); } } catch { /* keep the first */ }
  }
  // the answer was cut before its end: write the missing "how it connects" and "bottom line" from what is there
  if (answer && /סעיף/.test(answer) && !/בשורה התחתונה/.test(answer)) {
    const fin = await groqCall(groqKey, { temperature: 0, max_tokens: 700, messages: [
      { role: "system", content: `לפניך ניתוח של סוכן תקנונים לפי סעיפים, שנקטע לפני סופו. כתוב רק את מה שחסר בסופו, בעברית, ובדיוק בפורמט:${/🧩|🔗/.test(answer) ? "" : "\n🧩 יישום כולל: <2–4 משפטים: איך הסעיפים פועלים יחד על המקרה – מה הכלל, מה החריג או התנאי, איזה סעיף גובר ולמה>"}\n\nבשורה התחתונה: <פסקה קולחת של 2–4 משפטים מלאים: המסקנה ולמה, במילים – בלי חיצים ובלי רשימות>\nבלי להוסיף סעיפים שלא מופיעים בניתוח, ובלי לסתור אותו.` },
      { role: "user", content: `השאלה: ${q}\n\nהניתוח:\n${answer}` }] }, ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
    if (fin.ok) { const add = String(fin.data.choices?.[0]?.message?.content || "").trim(); if (/בשורה התחתונה/.test(add)) answer = answer.replace(/\s+$/, "") + "\n\n" + add; }
  }
  if (answer && !/[\u05D0-\u05EA]/.test(answer)) answer = "עוזר התקנונים עונה רק על שאלות לפי תקנוני ההתאחדות. לשאלות אחרות – העוזר הכללי של האפליקציה.";
  const urls: Record<string, string> = {};
  const { data: u } = await admin.from("reg_chunks").select("reg_name,url").in("id", pick.map((h) => h.id));
  for (const r of u || []) urls[r.reg_name] = r.url;
  const src = pick.filter((h) => used.includes(+h.id));
  return { answer, sources: src.map((h) => ({ reg: h.reg_name, section: h.section, title: h.title, page: h.page, url: urls[h.reg_name] ? `${urls[h.reg_name]}#page=${h.page}` : null })) };
}

// one-time index: a short topic line (with the key numbers) for every section, used as the table of contents
async function regsIndex(groqKey: string) {
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: rows } = await admin.from("reg_chunks").select("id,reg,reg_name,section,text").is("summary", null).neq("section", "").order("id").limit(400);
  const firsts: any[] = []; const keys = new Set<string>();
  for (const r of rows || []) { const k = r.reg + "|" + r.section; if (keys.has(k) || /פסקה/.test(r.section)) continue; keys.add(k); firsts.push(r); if (firsts.length >= 10) break; }
  if (!firsts.length) return { done: true };
  const list = firsts.map((r) => `[#${r.id}] ${r.reg_name} · ${r.section}:\n${r.text.replace(/\s+/g, " ").slice(0, 650)}`).join("\n\n");
  const res = await groqCall(groqKey, { temperature: 0, max_tokens: 3000, reasoning_effort: "low", messages: [
    { role: "system", content: 'For each numbered regulation section write a short Hebrew topic line (6-10 words) saying what it regulates, including the key numbers/limits (ages, days, number of teams, percentages, years). Example: רישום בעד 3 קבוצות בעונה, משחק בפועל ב־2. Output one line per section, exactly: id|topic line. No JSON, no other text.' },
    { role: "user", content: list }] }, ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]);
  if (!res.ok) return { error: res.status };
  const out = String(res.data.choices?.[0]?.message?.content || "");
  // "id|topic", "#id: topic" or the header copied back ("[#id] תקנון … · 11: topic")
  const items = out.split("\n").map((l) => {
    const t = l.replace(/[*`]/g, "").trim(); const id = (t.match(/#\s*(\d+)/) || t.match(/^\[?(\d+)\]?\s*[|:]/) || [])[1];
    const sm = t.includes("|") ? t.slice(t.lastIndexOf("|") + 1) : t.slice(t.lastIndexOf(":") + 1);
    return id && sm.trim().length > 3 ? { id, s: sm.trim() } : null;
  }).filter(Boolean) as { id: string; s: string }[];
  if (!items.length) {
    console.log("regs_index parse", out.slice(0, 300));
    // never retry the same batch forever: use the opening words as the topic line
    for (const r of firsts) await admin.from("reg_chunks").update({ summary: r.text.replace(/\s+/g, " ").slice(0, 70) }).eq("reg", r.reg).eq("section", r.section);
    return { error: "parse", fallback: firsts.length };
  }
  let n = 0;
  for (const it of items) {
    const r = firsts.find((x) => +x.id === +String(it.id).replace(/\D/g, "")); const sm = String(it.s || "").trim().slice(0, 90);
    if (!r || !sm) continue;
    await admin.from("reg_chunks").update({ summary: sm }).eq("reg", r.reg).eq("section", r.section); n++;
  }
  return { updated: n, left: (rows || []).length };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  const groqKey = Deno.env.get("GROQ_API_KEY");
  if (!key && !groqKey) return json({ reply: "הבוט עוד לא הופעל: חסר מפתח GROQ_API_KEY (חינם) בהגדרות Supabase." });
  const auth = req.headers.get("Authorization") || "";
  let sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY") || "sb_publishable_L6cOYyrPJLlkVc045WG6Bg_wFXjEYoh", { global: { headers: { Authorization: auth } } });
  const { data: ok } = await sb.rpc("is_app_user");
  // server self-test (same secret as the scheduled jobs): lets the developer check the assistant end to end
  const cron = req.headers.get("x-cron-secret");
  let selfTest = false;
  if (!ok && cron) {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: sec } = await admin.from("server_secrets").select("value").eq("key", "cron_secret").maybeSingle();
    if (sec?.value && sec.value === cron) { sb = admin; selfTest = true; }
  }
  if (!ok && !selfTest) return json({ error: "unauthorized" }, 401);

  const body = await req.json() as { history: { role: string; text: string }[]; text: string; attachments: Att[]; mode?: string; contract_type?: string; doc_text?: string };
  const { history = [], text = "", attachments = [] } = body;
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Jerusalem" });
  const { data: meRow } = await sb.rpc("me");
  const agentName: string = (meRow as any)?.name || "";
  if (body.mode === "transcribe") {  // a voice question → Hebrew text (Groq Whisper, same free key)
    const b = body as any;
    if (!groqKey || !b.audio) return json({ error: "no_audio" }, 400);
    const bytes = Uint8Array.from(atob(String(b.audio)), (ch) => ch.charCodeAt(0));
    if (bytes.length > 20 * 1024 * 1024) return json({ error: "too_long" }, 400);
    const mime = String(b.mime || "audio/webm"), ext = mime.includes("mp4") || mime.includes("m4a") || mime.includes("aac") ? "m4a" : mime.includes("ogg") ? "ogg" : mime.includes("wav") ? "wav" : "webm";
    for (const model of ["whisper-large-v3-turbo", "whisper-large-v3"]) {
      const fd = new FormData();
      fd.append("file", new Blob([bytes], { type: mime }), `q.${ext}`);
      fd.append("model", model); fd.append("language", "he"); fd.append("response_format", "json"); fd.append("temperature", "0");
      fd.append("prompt", "שאלה של סוכן כדורגל: שחקן, קבוצה, תקנון, סעיף, השאלה, העברה, נערים, נוער, ליגה לאומית, ליגת העל.");
      const r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${groqKey}` }, body: fd });
      if (r.ok) { const d = await r.json(); return json({ text: String(d.text || "").trim() }); }
      if (r.status === 429) return json({ error: "busy" }, 429);
      console.log("transcribe", model, r.status, (await r.text()).slice(0, 200));
    }
    return json({ error: "failed" }, 502);
  }
  if (body.mode === "regs") return json(await regsAnswer(body as any, groqKey!));
  if (body.mode === "profile_en") {  // the player's details in English for the shareable profile
    const f = (body as any).fields || {};
    const res = await groqCall(groqKey!, { temperature: 0, max_tokens: 1200, reasoning_effort: "low", messages: [
      { role: "system", content: 'Translate an Israeli youth football player\'s details from Hebrew to English for a scouting profile sent to clubs. Use the common English spelling of Arabic/Hebrew names (e.g. "אחמד גנאים" -> "Ahmad Ghanayem", "בני סכנין" -> "Bnei Sakhnin", "הפועל חיפה" -> "Hapoel Haifa", "מכבי" -> "Maccabi"). league_en: short, e.g. "Israel U17 National League", "Israel U15 Premier League", "Israel U19 National Youth League" (נוער = U19, נערים א = U17, נערים ב = U16, נערים ג = U15, ילדים א = U13, ילדים ב = U12; על = Premier, לאומית = National, ארצית = Nationwide, else Regional). pos_short like "CM / CDM", pos_long like "Center Midfielder & Defensive Midfielder" (GK, CB, RB, LB, CDM, CM, CAM, RW, LW, ST). Names: the usual English spelling used in Israeli football / passports (גדיר -> Ghadir, באסל -> Basel, סלאח -> Salah, עבד אל רחמאן -> Abd Al-Rahman, ח -> H/Kh, ע -> omitted or A).\nOutput exactly 5 separate lines and nothing else:\nname_en|...\nteam_en|...\nleague_en|...\npos_short|...\npos_long|...' },
      { role: "user", content: `name: ${f.name || ""}\nteam: ${f.team || ""}\nleague: ${f.league || ""}\nposition: ${f.position || ""}` }] }, ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"]);
    if (!res.ok) return json({ error: res.status === 429 || res.status === 413 ? "busy" : "model" });
    const out: Record<string, string> = {};
    // "key|value" pairs, on separate lines or (sometimes) all on one line
    const txt = String(res.data.choices?.[0]?.message?.content || "");
    for (const m of txt.matchAll(/(name_en|team_en|league_en|pos_short|pos_long)\s*[|:]\s*([\s\S]+?)(?=\s*(?:name_en|team_en|league_en|pos_short|pos_long)\s*[|:]|$)/g)) out[m[1]] = m[2].trim();
    return json(out);
  }
  if (body.mode === "regs_index" && selfTest) return json(await regsIndex(groqKey!));
  if (body.mode === "special_terms") {  // the agent points to a clause ("סעיף 5", "5.2 ו-7") → its content in plain Hebrew
    const b: any = body; const doc = cleanOcr(b.doc_text || "");
    const src = doc.slice(0, 9000);  // the whole document: sub-items restart their numbering, so a clause can't be cut out by number alone
    const res = await groqCall(groqKey!, { temperature: 0, max_tokens: 1500, response_format: { type: "json_object" }, messages: [
      { role: "system", content: 'אתה מסכם תנאים מיוחדים מחוזה כדורגל בעברית לסוכן השחקן. מצא במסמך את הסעיף/ים שהסוכן ציין (לפי מספר הסעיף הראשי, כולל כל תתי-הסעיפים שלו, או לפי הנושא שתיאר) וסכם רק אותם. כתוב בעברית פשוטה, בנקודות קצרות (כל נקודה בשורה, מתחילה ב-"• "): מה בדיוק מתחייב, מי, סכומים, אחוזים ומועדים כפי שכתובים. בלי מספרי סעיפים ובלי המצאות. אם הסעיף המבוקש לא נמצא בטקסט – החזר text ריק. החזר JSON בלבד: {"text":"..."}' },
      { role: "user", content: `הסוכן ביקש: ${b.ref}\n\nהמסמך:\n${src}` }] }, GROQ_MODELS);
    let t = "";
    try { t = String(JSON.parse(res.data.choices[0].message.content).text || "").trim(); } catch { /* keep empty */ }
    return json({ text: t, error: res.ok ? undefined : res.status === 429 ? "busy" : "model" });
  }
  if (body.mode === "extract_contract") {
    const doc = cleanOcr(body.doc_text || "");
    const r: any = await extractContract(doc, body.contract_type || "agent", groqKey, key);
    const b: any = body;
    const { data: player } = b.player_id ? await sb.from("players").select("id,name,birth_date,birth_month_year").eq("id", b.player_id).maybeSingle() : { data: null };
    let blob: Blob | null = null, type = b.file_type || "";
    if (b.file_path) { const d = await sb.storage.from("contracts").download(b.file_path); blob = d.data; type = type || (/\.pdf$/i.test(b.file_path) ? "application/pdf" : blob?.type || ""); }
    else if (b.file_b64) blob = new Blob([Uint8Array.from(atob(b.file_b64), (c) => c.charCodeAt(0))], { type });
    r.fields = r.fields || {}; r.warnings = r.warnings || [];
    await visionFix(r.fields, r.warnings, doc, { groqKey, player, blob, type, kind: body.contract_type || "agent" });
    if (player) { const { data: all } = await sb.from("players").select("id,name").eq("active", true); const o = otherName(doc, player, all || []); if (o) r.warnings.unshift(`במסמך כתוב השם "${o}" – ודא שזה הקובץ של ${player.name}`); }
    return json(r);
  }

  // current user turn: text + attachments
  const content: unknown[] = [];
  const extracted = new Map<string, Record<string, unknown>>();  // contract data pulled from an attachment (by name)
  for (const a of attachments.slice(0, 5)) {
    if (!a.text && a.read_error) { content.push({ type: "text", text: `לא הצלחתי לקרוא את הקובץ ${a.name}: ${a.read_error}` }); continue; }
    if (a.text && !(key && /^image\//.test(a.type))) {  // already read on the phone (photo of a document / Word file)
      const clean = cleanOcr(a.text).trim();
      if (clean.length <= 40) { content.push({ type: "text", text: `לא נמצא טקסט קריא בקובץ ${a.name}.` }); continue; }
      // a contract: extract its data first in a small request, give the chat the result + a short excerpt (keeps it within the free limit)
      if (/חוזה|הסכם|contract/i.test(text + " " + a.name + " " + clean.slice(0, 3000))) {
        const ex = await extractContract(clean, /השאל|מושאל|loan/i.test(text) || /הסכם (ה)?השאלה/.test(clean.slice(0, 800)) ? "loan" : !/ייצוג|סוכן|agent/i.test(text), groqKey, key);
        if (Object.keys(ex.fields || {}).length) extracted.set(a.name, ex.fields);
        content.push({ type: "text", text: `קובץ ${a.name} – נתונים שחולצו מהחוזה: ${JSON.stringify(ex.fields || {})}\nקטע מהחוזה:\n${clean.slice(0, 1500)}` });
        continue;
      }
      content.push({ type: "text", text: `תוכן הקובץ ${a.name}:\n${clean.slice(0, 4500)}` });
      continue;
    }
    const isDoc = a.type === "application/pdf", isImg = /^image\/(jpeg|png|gif|webp)$/.test(a.type);
    if (isDoc || isImg) {
      const { data } = await sb.storage.from(a.bucket).download(a.path);
      if (data && !key && isDoc) {  // free model can't read files: extract the PDF text
        try {
          const clean = await pdfText(data);
          content.push({ type: "text", text: clean.length > 40 ? `תוכן הקובץ ${a.name}:\n${clean.slice(0, 8000)}` : `הקובץ ${a.name} הוא סריקה ללא טקסט – אפשר לצלם את העמודים ולשלוח כתמונות.` });
        } catch { content.push({ type: "text", text: `לא הצלחתי לקרוא את ${a.name}.` }); }
      } else if (data && !key && isImg) {
        content.push({ type: "text", text: `(${a.name} היא תמונה ללא טקסט מזוהה.)` });
      } else if (data && data.size < (isDoc ? 8_000_000 : 4_500_000)) {
        const b64 = btoa(Array.from(new Uint8Array(await data.arrayBuffer()), (c) => String.fromCharCode(c)).join(""));
        content.push(isDoc ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } }
          : { type: "image", source: { type: "base64", media_type: a.type, data: b64 } });
      }
    }
  }
  const attList = attachments.length ? "\n\nקבצים מצורפים:\n" + attachments.map((a) => `- ${a.name} (${a.type}) file_path=${a.path} bucket=${a.bucket}`).join("\n") : "";
  content.push({ type: "text", text: (text || "(ללא טקסט)") + attList });

  // a contract attached with the player named in the message: open the filled form directly (no second model round,
  // which on the free tier could hit the per-minute limit)
  const docAtt = attachments.find((a) => extracted.has(a.name)) || attachments.find((a) => a.text && cleanOcr(a.text).trim().length > 40);
  if (docAtt && (extracted.size || /חוזה|הסכם|השאל/.test(text + " " + docAtt.name + " " + cleanOcr(docAtt.text || "").slice(0, 3000)))) {
    const att = docAtt;
    {
      const { data: players } = await sb.from("players").select("id,name").eq("active", true);
      // match the player named in the message, tolerant to spelling ("טואפרי" = "טואפרה") and to shared first names ("עבד")
      const norm = (x: string) => x.replace(/[׳'"״]/g, "").replace(/\s+/g, " ").trim();
      const words = norm(text).split(" ").filter((w) => w.length > 2);
      const like = (a: string, b: string) => a === b || (a.length > 3 && b.length > 3 && a.slice(0, -1) === b.slice(0, -1)) || (a.length > 4 && b.startsWith(a)) || (b.length > 4 && a.startsWith(b));
      const common = new Set(["עבד", "אבו", "אבן", "בן", "אל", "מוחמד", "אחמד"]);
      const scored = (players || []).map((p: any) => {
        const nw = norm(p.name).split(" ").filter((w) => w.length > 1);
        const sc = nw.reduce((s, w) => s + (words.some((m) => like(m, w)) ? (common.has(w) ? 1 : 3) : 0), 0);
        return { p, sc };
      }).filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc);
      const doc = cleanOcr(att.text || "");
      let pl = scored.length && (scored.length === 1 || scored[0].sc > scored[1].sc) ? scored[0].p : null;
      if (!pl) {  // the name in the document itself ("לבין: עבד טואפרה")
        const dw = norm(doc.slice(0, 4000)).split(/[\s,.:;()\[\]]+/).filter((w) => w.length > 2);
        const pool = scored.length ? scored.map((x) => x.p) : (players || []);
        const ds = pool.map((p: any) => ({ p, sc: norm(p.name).split(" ").filter((w) => w.length > 1).reduce((s, w) => s + (dw.some((m) => like(m, w)) ? (common.has(w) ? 1 : 3) : 0), 0) }))
          .filter((x) => x.sc >= 3).sort((a, b) => b.sc - a.sc);
        if (ds.length && (ds.length === 1 || ds[0].sc > ds[1].sc)) pl = ds[0].p;
      }
      if (!pl && scored.length > 1) {
        return json({ reply: `לאיזה שחקן שייך הקובץ: ${scored.slice(0, 4).map((x) => x.p.name).join(" / ")}? כתוב רק את השם – הקובץ כבר אצלי.`, actions: [], changed: false, keep_attachments: true });
      }
      if (!pl) {
        return json({ reply: "לאיזה שחקן שייך הקובץ? כתוב רק את השם – הקובץ כבר אצלי.", actions: [], changed: false, keep_attachments: true });
      }
      const type = /השאל|מושאל|loan/i.test(text) ? "loan" : /ייצוג|סוכן|agent/i.test(text) ? "agent" : /מועדון|club/i.test(text) ? "club"
        : /הסכם (ה)?השאלה/.test(doc.slice(0, 800)) ? "loan"
        : /הסוכן|ייצוג|שירותי הסוכן/.test(doc.slice(0, 3000)) ? "agent" : "club";
      if (pl) {
        const fields = extracted.get(att.name) || (await extractContract(doc, type === "agent" ? false : type, groqKey, key)).fields || {};
        const f: Record<string, unknown> = { player_id: pl.id, contract_type: type, file_path: att.path, file_text: (att.text || "").slice(0, 50000) };
        for (const [k, v] of Object.entries(fields)) if (v != null && v !== "") f[k] = v;
        if (type === "loan") {
          const { data: pr } = await sb.from("players").select("loan_from,loan_to").eq("id", pl.id).maybeSingle();
          for (const [k, v] of [["loan_from_club", pr?.loan_from], ["loan_to_club", pr?.loan_to]] as const) {
            if (typeof f[k] === "string" && /[A-Za-z]/.test(f[k] as string)) delete f[k];  // OCR noise in the club name
            if (!f[k] && v) f[k] = v;
          }
        }
        if (type === "agent") for (const k of ["performance_clause", "purchase_option", "recall_clause", "loan_from_club", "loan_to_club", "minutes_commitment_pct", "salary", "release_clause", "extension_option", "discounts", "travel_allowance"]) delete f[k];
        const label = type === "agent" ? "חוזה הייצוג" : type === "loan" ? "הסכם ההשאלה" : "החוזה עם המועדון";
        const warn = checkFields(f as Record<string, any>, doc, type === "agent" ? false : type);
        const { data: pfull } = await sb.from("players").select("id,name,birth_date,birth_month_year").eq("id", pl.id).maybeSingle();
        const { data: fileBlob } = await sb.storage.from(att.bucket).download(att.path);
        await visionFix(f as Record<string, any>, warn, doc, { groqKey, player: pfull, blob: fileBlob, type: att.type, kind: type });
        const other = otherName(doc, pl, players || []);
        if (other) warn.unshift(`במסמך כתוב השם "${other}" – ודא שזה הקובץ של ${pl.name}`);
        // "תחליף את ההסכם הקיים של X בהסכם המצורף": the saved contract of that type is replaced, not duplicated
        if (/החלפ|תחליף|להחליף|יחליף|במקום ה(?:חוזה|הסכם)/.test(text)) {
          const { data: ex } = await sb.from("contracts").select("id,start_date,end_date").eq("player_id", pl.id).eq("contract_type", type).order("created_at", { ascending: false }).limit(1);
          if (ex?.length) { f.replace_id = ex[0].id; f.replace_label = `${label}${ex[0].end_date ? ` שהיה עד ${String(ex[0].end_date).split("-").reverse().join("/")}` : ""}`; }
        }
        const ref = text.match(/תנאים\s*מיוחדים[^\n]{0,40}?(סעי(?:ף|פים|פי)\s*[\d.]+(?:\s*(?:,|ו-?|-)\s*[\d.]+)*)/);
        if (ref) f.special_terms_ref = ref[1].trim();
        normMinutes(f as Record<string, any>);
        f.warnings = warn;
        return json({ reply: `${f.replace_id ? `ההסכם המצורף יחליף את ${label} הקיים של ${pl.name} ברגע שתאשר בטופס. ` : ""}פתחתי את ${label} של ${pl.name} עם הנתונים מהקובץ.${warn.length ? ` שים לב – לא נמצא או לא ודאי: ${warn.join("; ")}.` : " כל השדות המרכזיים נמצאו (תקופה, אופציה, דקות, פיצוי, תאריך לידה)."}`, actions: [{ type: "contract", fields: f }], changed: false });
      }
    }
  }

  const messages: any[] = history.slice(-12).filter((m) => m.text).map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.text }));
  while (messages.length && messages[0].role !== "user") messages.shift();
  messages.push({ role: "user", content });

  const actions: unknown[] = [];
  let changed = false;

  const run = async (name: string, i: any): Promise<unknown> => {
    switch (name) {
      case "list_players": {
        // already counted and split, so the model never has to count: שחקנים שלי / במעקב, and who is on loan
        const { data } = await sb.from("players").select("id,name,kind,team_name,transfer_status,loan_from,loan_to").eq("active", true).order("id");
        const row = (p: any) => ({ id: p.id, name: p.name, team: p.team_name, ...(p.transfer_status === "loan" ? { on_loan: `מושאל מ${p.loan_from || "?"} ל${p.loan_to || p.team_name}` } : {}) });
        const mine = (data || []).filter((p: any) => p.kind === "mine"), tracked = (data || []).filter((p: any) => p.kind === "tracked");
        return { "שחקנים שלי": { count: mine.length, players: mine.map(row) }, "שחקנים במעקב": { count: tracked.length, players: tracked.map(row) },
          "מושאלים מבין השחקנים שלי": mine.filter((p: any) => p.transfer_status === "loan").map((p: any) => `${p.name}: מ${p.loan_from || "?"} ל${p.loan_to || p.team_name}`) };
      }
      case "player_details": {
        const id = i.player_id;
        const [p, seasons, contacts, notes, media, contracts] = await Promise.all([
          sb.from("players").select("name,kind,team_name,league_name,age_group,position,strong_foot,birth_date,birth_month_year,citizenship,coach_name,coach_birth_date,shirt_number,transfer_status,loan_from,loan_until").eq("id", id).maybeSingle(),
          sb.from("player_seasons").select("season_label,team_name,league_name,goals,yellow_cards,red_cards").eq("player_id", id).order("season_id", { ascending: false }),
          sb.from("contacts").select("id,role,name,phone").eq("player_id", id),
          sb.from("notes").select("id,note_date,from_who,to_who,body").eq("player_id", id).order("note_date", { ascending: false }).limit(20),
          sb.from("media").select("id,media_type,game_description,action_type,taken_on").eq("player_id", id).order("taken_on", { ascending: false }).limit(20),
          sb.from("contracts").select("id,contract_type,start_date,end_date,minutes_commitment_pct,performance_clause,extension_option,salary,release_clause,discounts,travel_allowance,agent_fee,loan_from_club,loan_to_club,purchase_option,recall_clause,special_terms,notes").eq("player_id", id),
        ]);
        // contracts by name, with all their terms – so the right one is never mixed up
        const TN: Record<string, string> = { agent: "חוזה עם הסוכן (ייצוג)", club: "חוזה עם המועדון", loan: "הסכם השאלה" };
        const cs = Object.fromEntries((contracts.data || []).map((c: any) => [TN[c.contract_type] || c.contract_type, c]));
        return { player: p.data, contracts: cs, seasons: seasons.data, contacts: contacts.data, notes: notes.data, media: media.data };
      }
      case "add_player": {
        const m = String(i.ifa).match(/player_id=(\d+)/) || String(i.ifa).match(/^\s*(\d{4,})\s*$/);
        if (!m) return { error: "לא נמצא player_id בקישור" };
        const ifaId = +m[1];
        const { data: ex } = await sb.from("players").select("id,name,active,kind").eq("ifa_player_id", ifaId).maybeSingle();
        if (ex) {
          // a player removed earlier and added again: alerts start again from now (not for games while he was removed)
          await sb.from("players").update({ active: true, kind: i.kind, ...(ex.active ? {} : { created_at: new Date().toISOString() }) }).eq("id", ex.id);
          changed = true;
          return { ok: true, existing: true, player_id: ex.id, name: ex.name };
        }
        const { data, error } = await sb.from("players").insert({ ifa_player_id: ifaId, kind: i.kind, name: "שחקן חדש (בטעינה)", active: true }).select("id").single();
        if (error) return { error: error.message };
        changed = true;
        return { ok: true, player_id: data.id, note: "הנתונים ייטענו אוטומטית מאתר ההתאחדות בסבב הסנכרון הקרוב (עד ~20 דקות)." };
      }
      case "add_opening": {
        // the club as the IFA writes it, from the league lists of that age group (also gives the league and area)
        const norm = (t: string) => String(t || "").replace(/["'״׳`.\-]/g, "").replace(/"?צו פיוס"?/g, "").replace(/\s+/g, " ").trim();
        const { data: lt } = await sb.rpc("league_teams");
        const rows = ((lt || []) as any[]).filter((r) => r.age === i.age_group && (!i.league_level || r.level === i.league_level));
        const want = norm(i.club);
        const hit = rows.find((r) => norm(r.team) === want) || rows.find((r) => norm(r.team).startsWith(want + " ") || want.startsWith(norm(r.team)))
          || rows.find((r) => norm(r.team).includes(want));
        const area = hit ? String(hit.league).replace(/["'״׳]/g, "'").split(/\s+/).filter((w: string) => w && !["ליגת", "ליגה", "לנוער", hit.level, "ה" + hit.level].includes(w) && !String(hit.age).replace(/["'״׳]/g, "'").split(/\s+/).includes(w)).join(" ") : null;
        const ALL_POS = ["שוער", "בלם", "מגן ימני", "מגן שמאלי", "קשר 6", "קשר 8", "קשר 10", "כנף ימני", "כנף שמאלי", "חלוץ"];
        if ((i.positions || []).includes("כל התפקידים")) i.positions = ALL_POS;
        const phone = i.contact_phone ? String(i.contact_phone).replace(/\D/g, "").replace(/^972/, "0") : null;
        const row: Record<string, unknown> = { age_group: i.age_group, club: hit ? hit.team : i.club, league_level: hit ? hit.level : (i.league_level || null),
          league_area: area || null, league_id: hit ? hit.league_id : null, positions: i.positions || [], role: ((i.positions || []).length === ALL_POS.length ? "כל התפקידים" : (i.positions || []).join(" / ")) || null,
          notes: i.notes || null, contact_name: i.contact_name || null, contact_phone: phone, status: "open" };
        const { data, error } = await sb.from("openings").insert(row).select("id").single();
        if (error) return { error: error.message };
        changed = true;
        return { ok: true, opening_id: data.id, saved: row, club_matched_to_ifa_list: !!hit };
      }
      case "update_player": {
        const { player_id, ...v } = i;
        const { error } = await sb.from("players").update(v).eq("id", player_id);
        if (!error) changed = true;
        return error ? { error: error.message } : { ok: true };
      }
      case "remove_player": {
        if (!i.confirmed_by_user) return { error: "צריך אישור מפורש מהסוכן" };
        const { error } = await sb.from("players").update({ active: false }).eq("id", i.player_id);
        if (!error) changed = true;
        return error ? { error: error.message } : { ok: true };
      }
      case "find_games": {
        const { data: p } = await sb.from("players").select("id,ifa_team_id,ifa_league_id,current_season_id,transfer_status,loan_start").eq("id", i.player_id).single();
        if (!p) return { error: "שחקן לא נמצא" };
        const sid = i.season_id || p.current_season_id || 28;
        let teamId = p.ifa_team_id, leagueId = p.ifa_league_id;
        if (sid !== p.current_season_id) {
          const { data: ps } = await sb.from("player_seasons").select("ifa_team_id,ifa_league_id").eq("player_id", p.id).eq("season_id", sid).maybeSingle();
          teamId = ps?.ifa_team_id; leagueId = ps?.ifa_league_id;
        }
        const { data: lg } = await sb.from("leagues").select("game_length_min").eq("ifa_league_id", leagueId).eq("season_id", sid).maybeSingle();
        const L = lg?.game_length_min || 90;
        const { data } = await sb.from("games").select("id,game_date,kickoff_time,competition,home_team,away_team,home_score,away_score,status,venue,game_players(player_id,status,minutes,goals,assists,excluded_from_contract)").eq("season_id", sid).or(`ifa_team_id.eq.${teamId},team_ids.cs.{${teamId}}`).order("game_date");  // also games stored under the other team (two of ours playing each other)
        const rows = (data || []).map((g: any) => ({ ...g, me: (g.game_players || []).find((x: any) => x.player_id === p.id) || null, game_players: undefined }));
        const show = ({ id, ...g }: any) => ({ game_id: id, ...g });
        const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
        if (i.date || i.opponent) {
          const d = /^\d{4}-\d{2}-\d{2}$/.test(String(i.date || "")) ? i.date : null;
          return rows.filter((g: any) => (!d || g.game_date === d) && (!i.opponent || (g.home_team + " " + g.away_team).includes(i.opponent))).slice(0, 10).map(show);
        }
        // the season in numbers (on loan: from the loan start), the next games and the latest results
        const since = sid === p.current_season_id && p.transfer_status === "loan" && p.loan_start ? p.loan_start : "";
        const fin = rows.filter((g: any) => g.status === "final" && (!since || g.game_date >= since));
        const counted = fin.filter((g: any) => !(g.me && (g.me.excluded_from_contract || g.me.status === "played")));
        const played = counted.reduce((a: number, g: any) => a + (g.me?.minutes || 0), 0);
        return {
          season: { finished_games: fin.length, minutes_played: played, possible_minutes: counted.length * L, minutes_pct: counted.length ? Math.round(1000 * played / (counted.length * L)) / 10 : null,
            game_length: L, started: fin.filter((g: any) => g.me?.status === "starter").length, came_on: fin.filter((g: any) => g.me?.status === "sub_in").length,
            not_used: fin.filter((g: any) => !g.me || ["bench", "not_in_squad"].includes(g.me.status)).length,
            goals: fin.reduce((a: number, g: any) => a + (g.me?.goals || 0), 0), assists: fin.reduce((a: number, g: any) => a + (g.me?.assists || 0), 0), ...(since ? { counted_from: since } : {}) },
          next_games: rows.filter((g: any) => g.status !== "final" && g.game_date >= today).slice(0, 3).map(show),
          recent_games: fin.slice(-6).map(show),
        };
      }
      case "update_game_player": {
        const v: Record<string, unknown> = {};
        if (i.assists != null) v.assists = i.assists;
        if (i.excluded_from_contract != null) v.excluded_from_contract = i.excluded_from_contract;
        const { data, error } = await sb.from("game_players").update(v).eq("game_id", i.game_id).eq("player_id", i.player_id).select("id");
        if (error) return { error: error.message };
        if (!data?.length) return { error: "אין לשחקן רישום במשחק הזה (ההרכב עוד לא פורסם?)" };
        changed = true;
        return { ok: true };
      }
      case "add_note": {
        const { error } = await sb.from("notes").insert({ ...i, note_date: i.note_date || today });
        if (!error) changed = true;
        return error ? { error: error.message } : { ok: true };
      }
      case "add_contact": {
        const { error } = await sb.from("contacts").insert(i);
        if (!error) changed = true;
        return error ? { error: error.message } : { ok: true };
      }
      case "attach_media": {
        if (i.game_id) {  // from a specific game: its date and "נגד X · 28/11 · 3:1"
          const { data: g } = await sb.from("games").select("game_date,home_team,away_team,home_score,away_score").eq("id", i.game_id).maybeSingle();
          const { data: pl } = await sb.from("players").select("team_name").eq("id", i.player_id).maybeSingle();
          if (!g) return { error: "המשחק לא נמצא" };
          const home = String(g.home_team || "").startsWith(String(pl?.team_name || "").split(" ")[0]);
          const [ours, theirs] = home ? [g.home_score, g.away_score] : [g.away_score, g.home_score];
          i.game_description = `נגד ${home ? g.away_team : g.home_team} · ${String(g.game_date).slice(8, 10)}/${String(g.game_date).slice(5, 7)}${ours != null ? ` · ${ours}:${theirs}` : ""}`;
          i.taken_on = g.game_date;
        }
        const { error } = await sb.from("media").insert({ ...i, taken_on: i.taken_on || today });
        if (!error) changed = true;
        return error ? { error: error.message } : { ok: true };
      }
      case "edit_contract":
      case "delete_contract": {
        let q = sb.from("contracts").select("id,contract_type,start_date,end_date").eq("player_id", i.player_id);
        q = i.contract_id ? q.eq("id", i.contract_id) : q.eq("contract_type", i.contract_type);
        const { data: list } = await q.order("created_at", { ascending: false });
        if (!list?.length) return { error: "לא נמצא חוזה כזה לשחקן" };
        const c = list[0];
        const { data: pl } = await sb.from("players").select("name").eq("id", i.player_id).maybeSingle();
        const label = `${{ agent: "החוזה עם הסוכן", club: "החוזה עם המועדון", loan: "הסכם ההשאלה" }[c.contract_type as string]} של ${pl?.name || ""}${c.end_date ? ` (עד ${String(c.end_date).split("-").reverse().join("/")})` : ""}`;
        if (name === "delete_contract") {
          actions.push({ type: "confirm_delete", table: "contracts", id: c.id, label, bucket: "contracts", player_id: i.player_id, contract_type: c.contract_type });
          return { ok: true, note: `לסוכן מוצג חלון לאישור מחיקת ${label}. אמור לו שיאשר בחלון.` };
        }
        const { player_id, contract_type, contract_id, ...v } = i;
        if (!Object.keys(v).length) return { error: "לא צוין מה לתקן" };
        const { error } = await sb.from("contracts").update({ ...v, updated_at: new Date().toISOString() }).eq("id", c.id);
        if (error) return { error: error.message };
        if (c.contract_type === "loan" && v.end_date) await sb.from("players").update({ loan_until: v.end_date }).eq("id", i.player_id);
        changed = true;
        return { ok: true, contract: label, changed_fields: v };
      }
      case "move_contract": {
        const TN: Record<string, string> = { agent: "החוזה עם הסוכן", club: "החוזה עם המועדון", loan: "הסכם ההשאלה" };
        let q = sb.from("contracts").select("id,contract_type,end_date").eq("player_id", i.player_id);
        q = i.contract_id ? q.eq("id", i.contract_id) : q.eq("contract_type", i.from_type);
        const { data: src } = await q.order("created_at", { ascending: false }).limit(1);
        if (!src?.length) return { error: `לא נמצא ${TN[i.from_type]} אצל השחקן` };
        const toP = i.to_player_id || i.player_id;
        if (toP === i.player_id && i.to_type === src[0].contract_type) return { error: "החוזה כבר נמצא שם" };
        const { data: names } = await sb.from("players").select("id,name").in("id", [i.player_id, toP]);
        const nm = (id: number) => names?.find((x: any) => x.id === id)?.name || "";
        // what is already in the target: a real contract (a file or approved) – or only the empty card the IFA check opened
        const { data: inTgt } = await sb.from("contracts").select("id,file_path,confirmed,start_date,loan_from_club,loan_to_club").eq("player_id", toP).eq("contract_type", i.to_type).neq("id", src[0].id);
        const tgt = (inTgt || []).filter((x: any) => x.file_path || x.confirmed);
        const empty = (inTgt || []).filter((x: any) => !x.file_path && !x.confirmed);
        if (tgt.length && !i.replace_target) return { conflict: true, note: `אצל ${nm(toP)} כבר יש ${TN[i.to_type]} שמור. שאל את הסוכן בעברית פשוטה אם להחליף אותו (הקיים יימחק). אם יאשר – קרא שוב עם replace_target.` };
        const label = `${TN[src[0].contract_type]} של ${nm(i.player_id)} → ${TN[i.to_type]}${toP !== i.player_id ? ` של ${nm(toP)}` : ""}`;
        // the empty card is not a contract: its loan details (from the IFA) go into the moved contract, then it is removed
        const { data: full } = await sb.from("contracts").select("loan_from_club,loan_to_club").eq("id", src[0].id).maybeSingle();
        const carry: Record<string, unknown> = {};
        for (const e of empty) for (const k of ["loan_from_club", "loan_to_club"]) if (!(full as any)?.[k] && e[k] && !carry[k]) carry[k] = e[k];
        if (tgt.length) {  // replacing a real contract deletes it: confirmed in a window in the app
          actions.push({ type: "confirm_move", id: src[0].id, to_type: i.to_type, to_player_id: toP, delete_ids: [...tgt, ...empty].map((x: any) => x.id), label, from_player_id: i.player_id });
          return { ok: true, note: `עוד לא הועבר: לסוכן נפתח חלון אישור (${label}, במקום החוזה הקיים שם). כתוב לו רק לאשר בחלון.` };
        }
        if (empty.length) await sb.from("contracts").delete().in("id", empty.map((x: any) => x.id));
        const { error } = await sb.from("contracts").update({ contract_type: i.to_type, player_id: toP, ...carry, updated_at: new Date().toISOString() }).eq("id", src[0].id);
        if (error) return { error: error.message };
        if (i.to_type === "loan") await sb.from("players").update({ transfer_status: "loan" }).eq("id", toP);
        changed = true;
        return { ok: true, moved: label };
      }
      case "update_item": {
        const T: Record<string, string> = { note: "notes", contact: "contacts", media: "media" };
        const { kind, id, ...v } = i;
        if (!T[kind] || !Object.keys(v).length) return { error: "חסר מה לשנות" };
        const { data, error } = await sb.from(T[kind]).update(v).eq("id", id).select("id");
        if (error) return { error: error.message };
        if (!data?.length) return { error: "הפריט לא נמצא" };
        changed = true;
        return { ok: true };
      }
      case "delete_item": {
        const T: Record<string, string> = { note: "notes", contact: "contacts", media: "media" };
        if (!T[i.kind]) return { error: "סוג לא מוכר" };
        const { data: it } = await sb.from(T[i.kind]).select("*").eq("id", i.id).maybeSingle();
        if (!it) return { error: "הפריט לא נמצא" };
        const { data: pl } = await sb.from("players").select("name").eq("id", it.player_id).maybeSingle();
        const label = i.kind === "note" ? `ההערה של ${pl?.name} ("${String(it.body || "").slice(0, 40)}")` : i.kind === "contact" ? `איש הקשר ${it.name || it.role || ""} של ${pl?.name}` : `${it.media_type === "video" ? "הסרטון" : "התמונה"} של ${pl?.name}${it.action_type ? ` (${it.action_type})` : ""}`;
        actions.push({ type: "confirm_delete", table: T[i.kind], id: i.id, label, bucket: i.kind === "media" ? "media" : null, file_path: it.file_path || null });
        return { ok: true, note: `לסוכן מוצג חלון לאישור מחיקת ${label}.` };
      }
      case "query_data": {
        const d = DATA[i.table]; if (!d) return { error: "טבלה לא מוכרת" };
        let q: any = sb.from(i.table).select(d.read);
        for (const [k, v] of Object.entries(i.filters || {})) if (d.read.split(",").includes(k)) q = v === null ? q.is(k, null) : q.eq(k, v);
        if (i.search && d.text?.length) { const w = String(i.search).replace(/[,()%]/g, " ").trim(); q = q.or(d.text.map((c) => `${c}.ilike.%${w}%`).join(",")); }
        if (d.read.includes("created_at")) q = q.order("created_at", { ascending: false }); else if (d.read.startsWith("id")) q = q.order("id", { ascending: false });
        const { data, error } = await q.limit(Math.min(+i.limit || 40, 100));
        if (error) return { error: error.message };
        return i.table === "leagues" ? (data || []).map((x: any) => ({ ...x, standings: JSON.stringify(x.standings || "").slice(0, 3000) })) : data;
      }
      case "save_data": {
        const d = DATA[i.table]; if (!d?.edit) return { error: "אי אפשר לשנות את זה – הנתון מגיע אוטומטית מאתר ההתאחדות" };
        const v: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(i.values || {})) if (d.edit.includes(k)) v[k] = x === "" ? null : x;
        const bad = Object.keys(i.values || {}).filter((k) => !d.edit!.includes(k));
        if (!Object.keys(v).length) return { error: `אי אפשר לשנות: ${bad.join(", ")}` };
        if (i.table === "contracts") { v.updated_at = new Date().toISOString(); if ("minutes_commitment_pct" in v && v.minutes_commitment_pct != null) { const n = String(v.minutes_commitment_pct).match(/\d{1,3}(?:\.\d+)?/)?.[0]; v.minutes_commitment_pct = n ? +n : null; } }
        if (i.table === "notes" && !i.id && !v.note_date) v.note_date = today;
        const r = i.id ? await sb.from(i.table).update(v).eq("id", i.id).select("id") : d.insert ? await sb.from(i.table).insert(v).select("id") : { data: null, error: { message: "כאן אפשר רק לתקן, לא להוסיף" } };
        if (r.error) return { error: r.error.message };
        if (!r.data?.length) return { error: "הפריט לא נמצא" };
        if (i.table === "contracts" && v.end_date && i.id) {  // a loan's end also updates the player
          const { data: c } = await sb.from("contracts").select("player_id,contract_type").eq("id", i.id).maybeSingle();
          if (c?.contract_type === "loan") await sb.from("players").update({ loan_until: v.end_date }).eq("id", c.player_id);
        }
        changed = true;
        return { ok: true, id: r.data[0].id, ignored: bad.length ? bad : undefined };
      }
      case "delete_data": {
        const d = DATA[i.table]; if (!d?.del) return { error: "אי אפשר למחוק את זה מכאן" + (i.table === "players" ? " – להסרת שחקן השתמש ב-remove_player" : "") };
        const ids = (i.ids || []).map(Number).filter(Boolean).slice(0, 50);
        const { data: rows } = await sb.from(i.table).select("*").in("id", ids);
        if (!rows?.length) return { error: "לא נמצאו פריטים למחיקה" };
        const { data: pls } = await sb.from("players").select("id,name");
        const pn = (id: number) => pls?.find((x: any) => x.id === id)?.name || "";
        const TN: Record<string, string> = { agent: "החוזה עם הסוכן", club: "החוזה עם המועדון", loan: "הסכם ההשאלה" };
        const one = (r: any) => i.table === "contracts" ? `${TN[r.contract_type]} של ${pn(r.player_id)}` : i.table === "notes" ? `הערה של ${pn(r.player_id)}: "${String(r.body || "").slice(0, 40)}"` : i.table === "contacts" ? `איש הקשר ${r.name || r.role || ""} של ${pn(r.player_id)}`
          : i.table === "media" ? `${r.media_type === "video" ? "סרטון" : "תמונה"} של ${pn(r.player_id)}` : i.table === "network_contacts" ? `${r.name} (${r.club || ""})` : i.table === "openings" ? `הדרוש של ${r.club} (${r.age_group || ""})` : i.table === "my_games" ? `${r.home_team} – ${r.away_team}` : r.title || `פריט ${r.id}`;
        const label = rows.length === 1 ? one(rows[0]) : `${rows.length} פריטים: ${rows.slice(0, 5).map(one).join(" · ")}${rows.length > 5 ? " …" : ""}`;
        actions.push({ type: "confirm_delete", table: i.table, ids: rows.map((r: any) => r.id), label, bucket: i.table === "media" ? "media" : i.table === "contracts" ? "contracts" : null });
        return { ok: true, deleted: false, note: `עוד לא נמחק: לסוכן נפתח חלון לאישור מחיקת ${label}. כתוב לו רק "אשר את המחיקה בחלון שנפתח".` };
      }
      case "get_contracts": {
        const { data } = await sb.from("contracts").select("id,contract_type,start_date,end_date,loan_from_club,loan_to_club,purchase_option,recall_clause,minutes_commitment_pct,discounts,travel_allowance,salary,release_clause,extension_option,agent_fee,performance_clause,special_terms,notes,confirmed,file_path").eq("player_id", i.player_id).order("end_date", { ascending: false });
        return (data || []).map(({ file_path, ...c }: any) => ({ ...c, has_file: !!file_path }));
      }
      case "read_contract_text": {
        const { data: c } = await sb.from("contracts").select("file_path,file_text").eq("id", i.contract_id).maybeSingle();
        if (c?.file_text && c.file_text.trim().length > 40) return { text: c.file_text.slice(0, 8000) };
        if (!c?.file_path) return { error: "אין קובץ לחוזה הזה" };
        if (!c.file_path.toLowerCase().endsWith(".pdf")) return { error: "לא נשמר טקסט לקובץ הזה. אפשר להעלות אותו שוב בלשונית החוזים." };
        const { data } = await sb.storage.from("contracts").download(c.file_path);
        if (!data) return { error: "לא הצלחתי לפתוח את הקובץ" };
        const t = await pdfText(data);
        return t.length > 40 ? { text: t.slice(0, 8000) } : { error: "הקובץ הוא סריקה ללא טקסט" };
      }
      case "propose_contract": {
        const att = attachments.find((a) => a.path === i.file_path) || (attachments.length === 1 ? attachments[0] : undefined);
        if (att && !i.file_path) i.file_path = att.path;
        if (att && att.bucket !== "contracts") {  // keep contract files in the contracts bucket
          const { data } = await sb.storage.from(att.bucket).download(att.path);
          if (data) {
            const to = `${i.player_id}/${i.contract_type}-${Date.now()}-${att.name.replace(/[^\w.]+/g, "_")}`;
            const up = await sb.storage.from("contracts").upload(to, data, { contentType: att.type });
            if (!up.error) { await sb.storage.from(att.bucket).remove([att.path]); i.file_path = to; }
          }
        }
        if (att?.text) {
          i.file_text = att.text.slice(0, 50000);
          // fill anything the chat left out from the dedicated extraction (done once per file)
          let ex = extracted.get(att.name);
          if (!ex && (!i.start_date || !i.end_date || !i.player_birth_date)) ex = (await extractContract(cleanOcr(att.text), i.contract_type || "agent", groqKey, key)).fields;
          for (const [k, v] of Object.entries(ex || {})) if (i[k] == null || i[k] === "") i[k] = v;
          const { data: pfull } = await sb.from("players").select("id,name,birth_date,birth_month_year").eq("id", i.player_id).maybeSingle();
          const { data: fb } = await sb.storage.from("contracts").download(i.file_path);
          const w: string[] = []; await visionFix(i, w, cleanOcr(att.text), { groqKey, player: pfull, blob: fb, type: att.type, kind: i.contract_type });
          if (w.length) i.warnings = [...(i.warnings || []), ...w];
        }
        if (i.replace_existing) {
          const { data: ex } = await sb.from("contracts").select("id,end_date").eq("player_id", i.player_id).eq("contract_type", i.contract_type).order("created_at", { ascending: false }).limit(1);
          if (ex?.length) { i.replace_id = ex[0].id; i.replace_label = "החוזה הקיים" + (ex[0].end_date ? ` שהיה עד ${String(ex[0].end_date).split("-").reverse().join("/")}` : ""); }
        }
        delete i.replace_existing;
        normMinutes(i);
        actions.push({ type: "contract", fields: i });
        return { ok: true, note: "הטופס מוצג לסוכן לאישור" };
      }
    }
    return { error: "unknown tool" };
  };

  const errMsg = (status: number, t: string) => status === 401 ? "מפתח ה-API לא תקין." : status === 429 || status === 413 ? "הגעתי למגבלת השימוש החינמית לרגע. נסה שוב בעוד דקה." : /credit balance|insufficient/i.test(t) ? "נגמר הקרדיט בחשבון ה-API." : "שגיאה בחיבור למודל. נסה שוב בעוד רגע.";
  const execTools = async (calls: { id: string; name: string; input: any }[]) => {
    const out: { id: string; content: string }[] = [];
    for (const c of calls) {
      let res: unknown;
      const structured = ["query_data", "save_data", "delete_data"].includes(c.name);  // these take real objects / lists
      const input = Object.fromEntries(Object.entries(c.input || {}).filter(([, v]) => v !== null && v !== undefined && v !== "")
        .map(([k, v]) => [k, structured || typeof v !== "object" ? v : (Array.isArray(v) ? v.join("; ") : Object.entries(v as any).map(([a, b]) => `${a}: ${b}`).join("; "))]));
      if (c.name === "delete_data" && !Array.isArray(input.ids)) input.ids = String(input.ids ?? input.id ?? "").match(/\d+/g)?.map(Number) || [];
      if (c.name === "query_data" && typeof input.filters === "string") { try { input.filters = JSON.parse(input.filters as string); } catch { input.filters = {}; } }
      if (c.name === "save_data" && typeof input.values === "string") { try { input.values = JSON.parse(input.values as string); } catch { input.values = {}; } }  // models sometimes send empty optional fields
      try { res = await run(c.name, input); } catch (e) { res = { error: String(e) }; }
      out.push({ id: c.id, content: JSON.stringify(res, (_k, v) => (v === null || v === "" ? undefined : v)).slice(0, 6000) });
    }
    return out;
  };

  if (key) {  // ---- Claude (paid)
    for (let step = 0; step < 8; step++) {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 1500, system: SYSTEM(today, agentName), tools: TOOLS, messages }),
      });
      if (!r.ok) { const t = await r.text(); console.error("anthropic", r.status, t.slice(0, 300)); return json({ reply: errMsg(r.status, t), actions, changed }); }
      const out = await r.json();
      messages.push({ role: "assistant", content: out.content });
      if (out.stop_reason !== "tool_use") {
        const reply = out.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
        return json({ reply: reply || "בוצע.", actions, changed });
      }
      const res = await execTools(out.content.filter((c: any) => c.type === "tool_use").map((c: any) => ({ id: c.id, name: c.name, input: c.input })));
      messages.push({ role: "user", content: res.map((x) => ({ type: "tool_result", tool_use_id: x.id, content: x.content })) });
    }
  } else {  // ---- Groq (free, OpenAI-compatible)
    const loose = (sc: any): any => Array.isArray(sc) ? sc : sc && typeof sc === "object" ? (["string", "integer", "number", "boolean"].includes(sc.type) && !sc.enum ? { description: sc.description || sc.type } : Object.fromEntries(Object.entries(sc).map(([k, v]) => [k, loose(v)]))) : sc;
    const oaTools = TOOLS.filter((t) => attachments.length || !["propose_contract", "attach_media"].includes(t.name)).map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: loose(t.input_schema) } }));
    const flat = (c: any) => typeof c === "string" ? c : (c as any[]).filter((x) => x.type === "text").map((x) => x.text).join("\n");
    const msgs: any[] = [{ role: "system", content: SYSTEM(today, agentName) }, ...messages.map((m) => ({ role: m.role, content: flat(m.content) }))];
    let mi = 0, nudged = false, checkedMissing = false, verified = false, seenText = ""; const trace: string[] = []; const lookedUp = new Set<number>();
    // players named in the question (by a distinctive word of their name) – each must be looked up before answering
    const COMMON = new Set(["עבד", "אל", "מוחמד", "אחמד", "אבו", "בן", "דין", "אלדין"]);
    const { data: allPl } = await sb.from("players").select("id,name,kind").eq("active", true);
    const qText = String(body.text || "");
    const named = new Map<string, number[]>();  // word in the question → players it may mean
    for (const p of allPl || []) for (const w of String(p.name).split(/\s+/)) if (w.length >= 3 && qText.includes(w)) {
      const key = COMMON.has(w) ? String(p.name).split(/\s+/).slice(0, 2).join(" ") : w;
      if (COMMON.has(w) && !qText.includes(key) && !qText.match(new RegExp(`(^|\\s)${w}(\\s|$|[?,.])`))) continue;
      named.set(w, [...(named.get(w) || []), p.id]);
    }
    for (let step = 0; step < 8; step++) {
      let r: Response | null = null, t = "";
      for (let attempt = 0; attempt < 4; attempt++) {
        r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${groqKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: GROQ_MODELS[mi], messages: msgs, tools: oaTools, tool_choice: "auto", temperature: 0.2, max_tokens: 2500, ...(GROQ_MODELS[mi].startsWith("openai/") ? { reasoning_effort: "low" } : {}) }),
        });
        if (r.ok) break;
        t = await r.text();
        console.error("groq", GROQ_MODELS[mi], r.status, t.slice(0, 300));
        if (r.status === 429 && mi < GROQ_MODELS.length - 1) { mi++; continue; }
        if (r.status === 429 || r.status >= 500) { const w = Math.min(50, Math.ceil(+(t.match(/try again in ([\d.]+)s/)?.[1] || 4)) + 1); await new Promise((ok) => setTimeout(ok, w * 1000)); continue; }
        if (r.status === 400 && /tool|function/i.test(t)) { continue; }
        break;
      }
      if (!r || !r.ok) return json({ reply: errMsg(r?.status || 500, t), actions, changed });
      const out = await r.json();
      const msg = out.choices?.[0]?.message || {};
      const calls = msg.tool_calls || [];
      msgs.push({ role: "assistant", content: msg.content || "", ...(calls.length ? { tool_calls: calls } : {}) });
      // never show technical words to the agent ("(replace_target=true)", "player_id 5")
      const clean = (t: string) => t.replace(/\s*\([^()]*(?:[a-z]+_[a-z_]+|=)[^()]*\)/g, "").replace(/\b[a-z]+_[a-z_]+\b\s*/g, "").trim();
      if (!calls.length && step === 0 && !nudged) {  // answered without looking at the data: once more, told to look first
        nudged = true;
        msgs.push({ role: "user", content: "לפני שאתה עונה – בדוק בנתונים: כל מילה בשאלה שיכולה להיות שם (שחקן, קבוצה, איש קשר) חפש עם list_players / query_data, ואז ענה לפי מה שמצאת." });
        continue;
      }
      // about to say something isn't there: make sure it was really looked up (once)
      if (!calls.length && !checkedMissing && /לא נמצא|אינו נמצא|אינה נמצאת|לא קיים|אין לי מידע|אין מידע|לא מופיע/.test(msg.content || "")) {
        checkedMissing = true;
        msgs.push({ role: "user", content: "כתבת שמשהו לא נמצא. לפני שאתה עונה כך – חפש אותו בנתונים (list_players ואז player_details / find_games / query_data לכל שחקן או פריט שבשאלה). רק אם גם אחרי החיפוש הוא באמת לא קיים – אמור זאת." });
        continue;
      }
      // grounding check (once): every player named in the question was looked up, every number in the answer is in the data
      if (!calls.length && !verified) {
        verified = true;
        const notLooked = [...named.entries()].filter(([, ids]) => !ids.some((id) => lookedUp.has(id))).map(([w]) => w);
        const nums = [...new Set((String(msg.content || "").match(/\d+(?:[.,:]\d+)*/g) || []))].filter((n) => n.length > 0 && !seenText.includes(n.replace(",", ".")) && !seenText.includes(n) && !/^20\d\d$/.test(n) && !qText.includes(n));
        if (notLooked.length || nums.length) {
          msgs.push({ role: "user", content: `בדיקה לפני שליחה: ${notLooked.length ? `לא בדקת בנתונים את: ${notLooked.join(", ")} – בדוק כל אחד (find_games לדקות/שערים/משחקים, player_details לפרטים, מאמן וחוזים). ` : ""}${nums.length ? `המספרים ${nums.join(", ")} לא מופיעים בנתונים שקיבלת – אל תכתוב מספר שלא קיבלת מהכלים. ` : ""}תקן ואז ענה.` });
          continue;
        }
      }
      if (!calls.length) return json({ reply: clean(msg.content || "בוצע."), actions, changed, ...(selfTest ? { trace, finish: out.choices?.[0]?.finish_reason, reasoning: String(msg.reasoning || "").slice(0, 800) } : {}) });
      const res = await execTools(calls.map((c: any) => { let input = {}; try { input = JSON.parse(c.function.arguments || "{}"); } catch { /* bad json */ } return { id: c.id, name: c.function.name, input }; }));
      // older tool results were already used: keep only their start, so each new request stays small (free tier: 8000 tokens a minute)
      for (const m of msgs) if (m.role === "tool" && m.content.length > 1800) m.content = m.content.slice(0, 1800) + "…";
      for (const x of res) { msgs.push({ role: "tool", tool_call_id: x.id, content: x.content }); seenText += " " + x.content; }
      for (const c of calls) { try { const a = JSON.parse(c.function.arguments || "{}"); for (const v of [a.player_id, a.to_player_id, a.filters?.player_id]) if (v) lookedUp.add(+v); } catch { /* bad json */ } }
      if (selfTest) trace.push(...calls.map((c: any, k: number) => `${c.function.name}(${c.function.arguments}) → ${res[k]?.content.slice(0, 300)}`));
    }
  }
  return json({ reply: "הבקשה ארוכה מדי, נסה לפצל אותה.", actions, changed });
});
