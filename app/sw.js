// Service worker: keeps the app itself on the phone (so it opens without internet), shows push notifications
// and opens the right screen when tapped. The data is kept by the app (IndexedDB), not here.
const SHELL = 'sf-shell-v1';
const RUNTIME = 'sf-runtime-v1';
const CORE = ['/', '/index.html', '/app.js', '/styles.css', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/apple-touch-icon.png'];
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(SHELL).then((c) => Promise.all(CORE.map((u) => c.add(new Request(u, { cache: 'reload' })).catch(() => {})))));
});
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (![SHELL, RUNTIME].includes(k)) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname.endsWith('supabase.co') || url.pathname.startsWith('/api/')) return;   // data: handled by the app
  // the app's own files: newest from the network, the stored copy when there is no connection
  if (url.origin === self.location.origin) {
    // only the app itself: shared profile pages (/p/…) and other server pages are left alone
    if (req.mode === 'navigate' && !['/', '/index.html'].includes(url.pathname)) return;
    const key = req.mode === 'navigate' ? '/index.html' : url.pathname;
    e.respondWith((async () => {
      try {
        const r = await fetch(req);
        if (r.ok) { const c = await caches.open(url.pathname.startsWith('/crests/') ? RUNTIME : SHELL); c.put(key, r.clone()); }
        return r;
      } catch {
        return (await caches.match(key)) || (await caches.match(req)) || (req.mode === 'navigate' ? caches.match('/index.html') : Response.error());
      }
    })());
    return;
  }
  // libraries and fonts from other sites (supabase client, Google fonts, pdf / ocr readers): stored copy first
  if (/(^|\.)esm\.sh$|fonts\.(googleapis|gstatic)\.com$|cdn\.jsdelivr\.net$/.test(url.hostname)) {
    e.respondWith((async () => {
      const hit = await caches.match(req);
      const net = fetch(req).then(async (r) => { if (r.ok || r.type === 'opaque') (await caches.open(RUNTIME)).put(req, r.clone()); return r; }).catch(() => null);
      return hit || (await net) || Response.error();
    })());
  }
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: 'SAFA FARRAJ', body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(data.title || 'SAFA FARRAJ', {
    body: data.body || '',
    tag: data.tag,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-72.png',
    data: { url: data.url || '/' },
    dir: 'rtl',
    lang: 'he'
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = (event.notification.data && event.notification.data.url) || '/';
  // a publication on another site (e.g. juniorleague.co.il) opens that page itself
  if (/^https?:\/\//.test(raw)) { event.waitUntil(self.clients.openWindow(raw)); return; }
  const url = '/#' + raw;
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if ('focus' in c) { await c.navigate(url).catch(() => {}); return c.focus(); }
    }
    return self.clients.openWindow(url);
  })());
});
