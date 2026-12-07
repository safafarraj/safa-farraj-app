// Sends time-based alerts (scheduled_for <= now) as Web Push. Called every minute by pg_cron inside
// Supabase, so it does not depend on the GitHub schedule. Authorised by a shared secret (server_secrets.cron_secret).
import webpush from "npm:web-push@3.6.7";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const H = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" };
const rest = (path: string, init: RequestInit = {}) => fetch(`${URL_}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
const get = async (path: string) => { const r = await rest(path); if (!r.ok) throw new Error(`${path}: ${r.status}`); return await r.json(); };

// the EC private key "d" (32 bytes, base64url) from a PEM (SEC1 or PKCS#8): it follows 02 01 01 04 20
function pemToD(pem: string): string {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  for (let i = 0; i < der.length - 37; i++) {
    if (der[i] === 2 && der[i + 1] === 1 && der[i + 2] === 1 && der[i + 3] === 4 && der[i + 4] === 32) {
      const d = der.slice(i + 5, i + 37);
      return btoa(String.fromCharCode(...d)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }
  }
  throw new Error("VAPID key not readable");
}

const LINEUP: Record<string, string> = { starter: "בהרכב ✅", sub_in: "על הספסל", bench: "על הספסל", not_in_squad: "לא בסגל ❌" };

Deno.serve(async (req) => {
  const secret = req.headers.get("x-cron-secret") || "";
  const [row] = await get("server_secrets?key=eq.cron_secret&select=value");
  if (!row || !secret || secret !== row.value) return new Response("forbidden", { status: 403 });

  const now = new Date().toISOString();
  const due = await get(`notifications?sent_at=is.null&scheduled_for=lte.${encodeURIComponent(now)}&order=scheduled_for.asc&limit=40&select=*`);
  if (!due.length) return new Response(JSON.stringify({ sent: 0 }), { headers: { "Content-Type": "application/json" } });

  // VAPID keys are the same ones the app subscribed with (created by the server)
  const [pem] = await get("server_secrets?key=eq.vapid_private_pem&select=value");
  const [pub] = await get("app_state?key=eq.vapid_public_key&select=value");
  webpush.setVapidDetails("https://safa-farraj-app.vercel.app", String(pub.value), pemToD(pem.value));
  const subs = await get("push_subscriptions?select=*");
  // agents whose access is stopped / over get nothing
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
  const okAgents = new Set((await get("app_users?select=user_id,disabled,access_until"))
    .filter((a: any) => !a.disabled && (!a.access_until || a.access_until >= today)).map((a: any) => a.user_id));

  let pushes = 0;
  for (const n of due) {
    let body: string = n.body || "";
    // 30 minutes before: add each player's line-up status as it is right now
    if (n.kind === "pregame" && n.payload?.game_ids?.length && n.payload?.player_ids?.length) {
      const gp = await get(`game_players?game_id=in.(${n.payload.game_ids.join(",")})&player_id=in.(${n.payload.player_ids.join(",")})&select=player_id,status`);
      const ps = await get(`players?id=in.(${n.payload.player_ids.join(",")})&select=id,name`);
      const lines = ps.map((p: any) => {
        const st = gp.find((x: any) => x.player_id === p.id)?.status;
        return `${p.name}: ${st ? LINEUP[st] || st : "הרכב טרם פורסם"}`;
      });
      body = `${body}\n${lines.join("\n")}`;
    }
    const payload = JSON.stringify({ title: n.title, body, url: n.url || "/", tag: n.dedupe_key || String(n.id) });
    for (const s of subs.filter((x: any) => x.agent_id === n.agent_id && okAgents.has(n.agent_id))) {  // only the agent the alert belongs to
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 3600, urgency: "high" });
        pushes++;
      } catch (e: any) {
        console.log("push failed", e?.statusCode, String(e?.body || e).slice(0, 200));
        if (e?.statusCode === 404 || e?.statusCode === 410) await rest(`push_subscriptions?id=eq.${s.id}`, { method: "DELETE" });
      }
    }
    await rest(`notifications?id=eq.${n.id}`, { method: "PATCH", body: JSON.stringify({ sent_at: new Date().toISOString(), body }) });
  }
  return new Response(JSON.stringify({ sent: due.length, pushes }), { headers: { "Content-Type": "application/json" } });
});
