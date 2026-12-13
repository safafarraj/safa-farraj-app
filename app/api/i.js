// The player's photo for the WhatsApp link preview: /i/<token> (see vercel.json).
// Served from the same site as the page (fast and reliable for WhatsApp's preview fetcher), cached for a day.
const FN = 'https://pwrtyfpvzhafkwtjxcji.supabase.co/functions/v1/share';

module.exports = async (req, res) => {
  const t = String((req.query && req.query.t) || '');
  if (!(/^[0-9a-f-]{36}$/i.test(t) || /^[a-z0-9-]*[0-9a-f]{12}$/i.test(t))) { res.statusCode = 404; return res.end(); }
  try {
    const r = await fetch(`${FN}?t=${encodeURIComponent(t)}&img=1`);
    if (!r.ok) { res.statusCode = 404; return res.end(); }
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', r.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');   // kept at Vercel's edge: WhatsApp gets it at once
    return res.end(buf);
  } catch (e) {
    res.statusCode = 502; return res.end();
  }
};
