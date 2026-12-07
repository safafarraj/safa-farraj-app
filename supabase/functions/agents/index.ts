// Managing the app's agents – only for the admin (app_users.is_admin).
// list:    all agents
// invite:  a new agent by e-mail → an invitation code (7 days). The admin sends the app's link + the code on
//          WhatsApp; the agent installs the app and, in it, signs in the first time with e-mail + code (no e-mail sent)
// reset:   a new code for an agent who forgot his password (he chooses a new one with it)
// disable / enable: stop / restore an agent's access (his data stays)
// rename:  the agent's display name
// access:  limited access – the agent can enter up to and including a date (until = null: no limit)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });


// an easy to type code, e.g. "K7PM-42XD" (no 0/O/1/I)
function newCode(): string {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; const r = crypto.getRandomValues(new Uint8Array(8));
  const c = Array.from(r, (x) => abc[x % abc.length]).join(""); return c.slice(0, 4) + "-" + c.slice(4);
}
async function sha(t: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t.toUpperCase().replace(/[^A-Z0-9]/g, "")));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}
const CODE_DAYS = 7;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const auth = req.headers.get("Authorization") || "";
  const user = createClient(URL_, Deno.env.get("SUPABASE_ANON_KEY") || "sb_publishable_L6cOYyrPJLlkVc045WG6Bg_wFXjEYoh", { global: { headers: { Authorization: auth } } });
  const { data: isAdmin } = await user.rpc("is_admin");
  if (!isAdmin) return json({ error: "רק המנהל יכול לנהל סוכנים." }, 403);
  const { data: { user: me } } = await user.auth.getUser();
  const admin = createClient(URL_, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  const b = await req.json().catch(() => ({})) as { action?: string; email?: string; name?: string; user_id?: string; redirect?: string; until?: string | null };
  const until = /^\d{4}-\d{2}-\d{2}$/.test(String(b.until || "")) ? String(b.until) : null;
  const email = String(b.email || "").trim().toLowerCase();
  // where the link opens: the app's own address (sent by the app), "choose a password" screen

  if (b.action === "list") {
    const { data } = await admin.from("app_users").select("user_id,name,email,is_admin,disabled,access_until,created_at").order("created_at");
    const counts: Record<string, number> = {};
    const { data: ps } = await admin.from("players").select("agent_id").eq("active", true);
    for (const p of ps || []) counts[p.agent_id] = (counts[p.agent_id] || 0) + 1;
    return json({ agents: (data || []).map((a) => ({ ...a, players: counts[a.user_id] || 0 })) });
  }

  if (b.action === "invite") {
    if (!/^\S+@\S+\.\S+$/.test(email)) return json({ error: "כתובת המייל לא תקינה." }, 400);
    const name = String(b.name || "").trim().slice(0, 60) || null;
    // the sign-in: new, or the one this e-mail already has
    let uid: string | null = null;
    const made = await admin.auth.admin.createUser({ email, email_confirm: true, password: crypto.randomUUID() + "Aa1!" });
    if (made.data?.user) uid = made.data.user.id;
    else { const { data } = await admin.rpc("auth_user_id", { e: email }); uid = data as string | null; }
    if (!uid) return json({ error: "לא הצלחתי ליצור את החשבון: " + (made.error?.message || "") }, 400);
    const code = newCode();
    const { error } = await admin.from("app_users").upsert({ user_id: uid, email, name, invited_by: me?.id, disabled: false, access_until: until,
      invite_code_hash: await sha(code), invite_expires: new Date(Date.now() + CODE_DAYS * 864e5).toISOString(), invite_attempts: 0 }, { onConflict: "user_id" });
    if (error) return json({ error: "לא הצלחתי לשמור את הסוכן: " + error.message }, 400);
    return json({ code, days: CODE_DAYS, user_id: uid });
  }

  if (b.action === "reset") {
    const { data: a } = await admin.from("app_users").select("email").eq("user_id", b.user_id).maybeSingle();
    if (!a?.email) return json({ error: "הסוכן לא נמצא." }, 404);
    const code = newCode();
    const { error } = await admin.from("app_users").update({ invite_code_hash: await sha(code), invite_expires: new Date(Date.now() + CODE_DAYS * 864e5).toISOString(), invite_attempts: 0 }).eq("user_id", b.user_id);
    return error ? json({ error: error.message }, 400) : json({ code, days: CODE_DAYS, email: a.email });
  }

  if (b.action === "disable" || b.action === "enable") {
    if (b.user_id === me?.id) return json({ error: "אי אפשר להשבית את עצמך." }, 400);
    const { error } = await admin.from("app_users").update({ disabled: b.action === "disable" }).eq("user_id", b.user_id).eq("is_admin", false);
    return error ? json({ error: error.message }, 400) : json({ ok: true });
  }

  if (b.action === "access") {
    const { error } = await admin.from("app_users").update({ access_until: until }).eq("user_id", b.user_id).eq("is_admin", false);
    return error ? json({ error: error.message }, 400) : json({ ok: true });
  }

  if (b.action === "rename") {
    const { error } = await admin.from("app_users").update({ name: String(b.name || "").trim().slice(0, 60) || null }).eq("user_id", b.user_id);
    return error ? json({ error: error.message }, 400) : json({ ok: true });
  }

  return json({ error: "פעולה לא מוכרת" }, 400);
});
