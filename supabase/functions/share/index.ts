// Public data for a shared player profile (/p/<token> on the app's site).
// GET ?t=<token>            -> JSON: the profile details + short-lived links to the player's videos
// GET ?t=<token>&img=1      -> the profile photo itself (for the WhatsApp link preview)
// Only what the agent chose to share is returned, and only for a valid (unguessable) token.
import { createClient } from "jsr:@supabase/supabase-js@2";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const url = new URL(req.url);
  // the full token, or the link form "<player-name>-<first 12 hex of the token>"
  let t = url.searchParams.get("t") || "";
  if (!UUID.test(t)) {
    const code = (t.match(/([0-9a-f]{12})$/i) || [])[1];
    if (!code) return new Response("not found", { status: 404, headers: cors });
    const { data: full } = await admin.rpc("share_token", { code });
    if (!full) return new Response("not found", { status: 404, headers: cors });
    t = full;
  }
  const { data: p, error } = await admin.rpc("share_profile", { t });
  if (error || !p) return new Response("not found", { status: 404, headers: cors });

  if (url.searchParams.get("img")) {
    // the agent's own photo from storage; otherwise the IFA photo
    if (p.photo_path) {
      const { data: f } = await admin.storage.from("media").download(p.photo_path);
      if (f) return new Response(f, { headers: { ...cors, "Content-Type": f.type || "image/jpeg", "Cache-Control": "public, max-age=3600" } });
    }
    {  // the copy of the IFA photo that the sync keeps in storage
      const { data: f } = await admin.storage.from("media").download(`ifa/${p.player_id}.jpg`);
      if (f) return new Response(f, { headers: { ...cors, "Content-Type": f.type || "image/jpeg", "Cache-Control": "public, max-age=3600" } });
    }
    if (p.ifa_photo) {
      try {
        const r = await fetch(p.ifa_photo, { headers: { "User-Agent": "Mozilla/5.0" } });
        if (r.ok) return new Response(r.body, { headers: { ...cors, "Content-Type": r.headers.get("content-type") || "image/jpeg", "Cache-Control": "public, max-age=3600" } });
      } catch { /* fall through */ }
    }
    return new Response("no photo", { status: 404, headers: cors });
  }

  const videos = [];
  for (const v of (p.videos || []).slice(0, 30)) {
    const { data: s } = await admin.storage.from("media").createSignedUrl(v.path, 6 * 3600);
    if (s?.signedUrl) videos.push({ url: s.signedUrl, game: v.game, action: v.action, date: v.date });
  }
  const { photo_path: _a, ifa_photo: _b, videos: _c, player_id: _d, highlights_path: hp, ...pub } = p;
  const highlights = hp ? `${Deno.env.get("SUPABASE_URL")}/storage/v1/object/public/highlights/${hp}${p.highlights_v ? `?v=${p.highlights_v}` : ""}` : null;
  return new Response(JSON.stringify({ ...pub, has_photo: !!(p.photo_path || p.ifa_photo), videos, highlights }), {
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
});
