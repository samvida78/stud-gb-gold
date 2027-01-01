const CACHE_NAME = 'stud-gb-gold-site-v1.6.0';
const CORE_ASSETS = [
  './',
  './index.html',
  './landing.css',
  './sistema.html',
  './desktop-web.css?v=1.6.0',
  './styles.css?v=1.6.0',
  './ios-adapter.js?v=1.6.0',
  './supabase-cloud.js?v=1.6.0',
  './app.js?v=1.6.0',
  './privacidade.html',
  './manifest.webmanifest',
  './img/capa-stud-gb-gold.jpg',
  './img/logo-emblema.png',
  './img/apple-touch-icon.png',
  './img/icon-192.png',
  './img/icon-512.png'
];

function isImageRequest(url) {
  return /\.(png|jpe?g|webp|svg|ico)(\?|$)/i.test(url.pathname);
}

async function networkFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const fresh = await fetch(new Request(req, { cache: 'no-cache' }));
    if (fresh && fresh.status === 200) {
      cache.put(req, fresh.clone());
    }
    return fresh;
  } catch (err) {
    const cached = await cache.match(req, { ignoreSearch: false }) || await cache.match(req, { ignoreSearch: true });
    if (cached) return cached;
    if (req.mode === 'navigate') {
      const fallback = await cache.match('./sistema.html') || await cache.match('./index.html');
      if (fallback) return fallback;
    }
    throw err;
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  if (cached) return cached;
  const fresh = await fetch(req);
  if (fresh && fresh.status === 200) {
    cache.put(req, fresh.clone());
  }
  return fresh;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('stud-gb-gold-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isImageRequest(url)) {
    event.respondWith(cacheFirst(req));
  } else {
    event.respondWith(networkFirst(req));
  }
});
