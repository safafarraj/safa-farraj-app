// First sign-in / new password with the code the admin sent (no sign-in needed to call this).
// body: { email, code, password } → the password is set and the code is used up.
// 5 wrong codes lock the code (the admin makes a new one).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
async function sha(t: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t.toUpperCase().replace(/[^A-Z0-9]/g, "")));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const b = await req.json().catch(() => ({})) as { email?: string; code?: string; password?: string };
  const email = String(b.email || "").trim().toLowerCase(), code = String(b.code || ""), pw = String(b.password || "");
  if (!email || !code) return json({ error: "כתוב את המייל ואת קוד ההזמנה." }, 400);
  if (pw.length < 8) return json({ error: "הסיסמה צריכה להיות באורך 8 תווים לפחות." }, 400);
  const { data: a } = await admin.from("app_users").select("user_id,invite_code_hash,invite_expires,invite_attempts,disabled").eq("email", email).maybeSingle();
  const bad = "המייל או הקוד לא נכונים. בדוק בהודעה שקיבלת.";
  if (!a || !a.invite_code_hash) return json({ error: bad }, 400);
  if (a.disabled) return json({ error: "הגישה הופסקה. פנה למי שהזמין אותך." }, 403);
  if (a.invite_attempts >= 5) return json({ error: "הקוד ננעל אחרי כמה ניסיונות שגויים. בקש ממי שהזמין אותך קוד חדש." }, 400);
  if (!a.invite_expires || new Date(a.invite_expires) < new Date()) return json({ error: "תוקף הקוד פג. בקש ממי שהזמין אותך קוד חדש." }, 400);
  if (await sha(code) !== a.invite_code_hash) {
    await admin.from("app_users").update({ invite_attempts: a.invite_attempts + 1 }).eq("user_id", a.user_id);
    return json({ error: bad }, 400);
  }
  const { error } = await admin.auth.admin.updateUserById(a.user_id, { password: pw, email_confirm: true });
  if (error) return json({ error: /weak|short|characters|pwned/i.test(error.message) ? "הסיסמה חלשה מדי. בחר סיסמה ארוכה יותר, עם אותיות ומספרים." : "לא הצלחתי לשמור את הסיסמה. נסה שוב." }, 400);
  await admin.from("app_users").update({ invite_code_hash: null, invite_expires: null, invite_attempts: 0 }).eq("user_id", a.user_id);
  return json({ ok: true });
});
