/* Keeps the app usable offline, and keeps map tiles that you have already viewed. */
const APP = 'multisect-app-1', TILES = 'multisect-tiles-1', MAX = 5000;
const FILES = ['./', 'index.html', 'geometry.js', 'files.js', 'worker.js', 'tz.js', 'multisect.js', 'maplibre-gl.js', 'maplibre-gl.css', 'world.json', 'cities.json', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(APP).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => /^(clearing|multisect)-/.test(k) && k !== APP && k !== TILES).map(k => caches.delete(k)))).then(() => self.clients.claim())));
let puts = 0;
async function trim() { const c = await caches.open(TILES), k = await c.keys(); for (const r of k.slice(0, Math.max(0, k.length - MAX))) await c.delete(r); }
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url); if (e.request.method !== 'GET') return;
  if (u.hostname === 'tiles.openfreemap.org' || u.hostname === 'tiles.maps.eox.at' || u.href.startsWith('https://s3.amazonaws.com/elevation-tiles-prod/')) {
    const index = u.pathname === '/planet'; // the index changes weekly, so ask the network first
    e.respondWith((async () => {
      const c = await caches.open(TILES), hit = await c.match(e.request); if (hit && !index) return hit;
      try { const r = await fetch(e.request); if (r.ok) { c.put(e.request, r.clone()).catch(() => {}); if (++puts % 200 === 0) trim(); } return r; } catch (x) { if (hit) return hit; throw x; }
    })());
  } else if (u.origin === location.origin) {
    e.respondWith((async () => {
      const c = await caches.open(APP), hit = await c.match(e.request, { ignoreSearch: true });
      const net = fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; });
      if (hit) { e.waitUntil(net.catch(() => {})); return hit; } return net;
    })());
  }
});
