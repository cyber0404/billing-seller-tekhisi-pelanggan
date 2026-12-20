// Service worker portal pelanggan.
// KEAMANAN: halaman pribadi /customer/* dan URL bertoken TIDAK PERNAH di-cache,
// agar data pelanggan tidak tertinggal di perangkat bersama sesudah logout.
const CACHE_NAME = 'customer-pwa-v4-gn20261220';
const PRECACHE_URLS = ['/css/style.css', '/manifest.webmanifest', '/img/logo-gn.png?v=gn20261220', '/img/logo.png?v=gn20261220', '/img/pwa-192.png', '/img/pwa-512.png', '/img/pwa-icon.svg'];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(PRECACHE_URLS)).catch(() => {}));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(Promise.all([
    caches.keys().then((keys) => Promise.all(keys.map((k) => (k === CACHE_NAME ? null : caches.delete(k))))),
    self.clients.claim()
  ]));
});

// Logout: halaman meminta SW menghapus semua cache.
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLEAR_PRIVATE_CACHE') {
    event.waitUntil(caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))));
  }
});

function hasToken(url) {
  return url.searchParams.has('t') || url.searchParams.has('token') || url.searchParams.has('sel');
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;

  // Navigasi & halaman pelanggan: network-only, tanpa cache sama sekali.
  if (req.mode === 'navigate' || path.startsWith('/customer/') || path.startsWith('/admin') || hasToken(url)) {
    return; // biarkan browser mengambil langsung dari jaringan
  }

  // Hanya aset statis publik yang boleh di-cache.
  if (path.startsWith('/css/') || path.startsWith('/img/') || path === '/manifest.webmanifest') {
    event.respondWith((async () => {
      const cached = await caches.match(req);
      if (cached) return cached;
      const res = await fetch(req);
      if (res && res.ok) {
        const cache = await caches.open(CACHE_NAME);
        cache.put(req, res.clone()).catch(() => {});
      }
      return res;
    })());
  }
});
