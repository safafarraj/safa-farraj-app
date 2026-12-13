// Public data for a shared player profile (/p/<token> on the app's site).
// GET ?t=<token>            -> JSON: the profile details + short-lived links to the player's videos
// GET ?t=<token>&img=1      -> the profile photo itself (for the WhatsApp link preview)
// Only what the agent chose to share is returned, and only for a valid (unguessable) token.
import { createClient } from "jsr:@supabase/supabase-js@2";
import { Image } from "https://deno.land/x/imagescript@1.3.0/mod.ts";

// WhatsApp shows no picture in the link preview when the image is too small (the IFA photo is 240×305)
// or too heavy: every preview photo is served as a JPEG 600–1000 px wide, under ~300 KB.
async function previewJpeg(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const img = await Image.decode(bytes) as Image;
    const w = Math.min(1000, Math.max(600, img.width));
    if (img.width !== w) img.resize(w, Image.RESIZE_AUTO);
    if (img.height > 1300) img.crop(0, Math.round((img.height - 1300) / 3), img.width, 1300);
    for (const q of [85, 75, 65]) { const out = await img.encodeJPEG(q); if (out.length < 300_000) return out; }
    return await img.encodeJPEG(55);
  } catch (_) { return null; }
}
const jpeg = (b: Uint8Array) => new Response(b, { headers: { ...cors, "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=3600" } });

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

  // the preview photo is kept as a ready file in the public "highlights" storage: the link page points WhatsApp
  // straight at it (fast – a slow image is dropped from the preview). ?img=1 makes / refreshes it.
  const code = UUID.test(url.searchParams.get("t") || "") ? t.replace(/-/g, "").slice(0, 12) : ((url.searchParams.get("t") || "").match(/([0-9a-f]{12})$/i) || [])[1];
  const vkey = p.photo_path ? String(p.photo_path).replace(/[^a-z0-9]/gi, "").slice(-16) : "ifa";
  const previewPath = `previews/${code}-${vkey}.jpg`;
  // the agent's own photo from storage; otherwise the copy of the IFA photo the sync keeps; otherwise the IFA site
  const makePreview = async (): Promise<Uint8Array | null> => {
    const sources: (() => Promise<Uint8Array | null>)[] = [
      async () => { if (!p.photo_path) return null; const { data: f } = await admin.storage.from("media").download(p.photo_path); return f ? new Uint8Array(await f.arrayBuffer()) : null; },
      async () => { const { data: f } = await admin.storage.from("media").download(`ifa/${p.player_id}.jpg`); return f ? new Uint8Array(await f.arrayBuffer()) : null; },
      async () => { if (!p.ifa_photo) return null; try { const r = await fetch(p.ifa_photo, { headers: { "User-Agent": "Mozilla/5.0" } }); return r.ok ? new Uint8Array(await r.arrayBuffer()) : null; } catch { return null; } },
    ];
    for (const get of sources) {
      const raw = await get(); if (!raw || raw.length < 500) continue;
      const out = (await previewJpeg(raw)) || raw;
      await admin.storage.from("highlights").upload(previewPath, out, { upsert: true, contentType: "image/jpeg", cacheControl: "86400" });
      return out;
    }
    return null;
  };
  if (url.searchParams.get("img")) {
    const out = await makePreview();
    return out ? jpeg(out) : new Response("no photo", { status: 404, headers: cors });
  }

  const videos = [];
  for (const v of (p.highlights_path ? [] : (p.videos || []).slice(0, 30))) {   // with the joined video the page needs no clip links (faster for WhatsApp)
    const { data: s } = await admin.storage.from("media").createSignedUrl(v.path, 6 * 3600);
    if (s?.signedUrl) videos.push({ url: s.signedUrl, game: v.game, action: v.action, date: v.date });
  }
  const { photo_path: _a, ifa_photo: _b, videos: _c, player_id: _d, highlights_path: hp, ...pub } = p;
  const highlights = hp ? `${Deno.env.get("SUPABASE_URL")}/storage/v1/object/public/highlights/${hp}${p.highlights_v ? `?v=${p.highlights_v}` : ""}` : null;
  // the preview file: made on the first request (and again when the photo changes), then served straight from storage
  const { data: have } = await admin.storage.from("highlights").list("previews", { search: `${code}-${vkey}.jpg` });
  let preview: string | null = null;
  if (have && have.length) preview = `${Deno.env.get("SUPABASE_URL")}/storage/v1/object/public/highlights/${previewPath}`;
  else if (p.photo_path || p.ifa_photo) {   // make it now (once), so this first link already has it
    if (await makePreview()) preview = `${Deno.env.get("SUPABASE_URL")}/storage/v1/object/public/highlights/${previewPath}`;
  }
  return new Response(JSON.stringify({ ...pub, has_photo: !!(p.photo_path || p.ifa_photo), preview, videos, highlights }), {
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
});
