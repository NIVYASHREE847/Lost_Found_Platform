/**
 * Inocreal service worker.
 *
 * The previous version was cache-first for every request, so a deployed fix
 * never reached anyone who had already loaded the site until CACHE_NAME was
 * bumped by hand — which is why the constant had already reached v10. The
 * strategy is now split by request type:
 *
 *   navigations  -> network-first, falling back to the cached shell offline
 *   static assets-> stale-while-revalidate (fast, self-healing)
 *   /api/*       -> never cached; a stale lost-and-found feed is worse than none
 */
const VERSION = 'v13';
const SHELL_CACHE = `inocreal-shell-${VERSION}`;
const ASSET_CACHE = `inocreal-assets-${VERSION}`;

const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/PandP.html',
  '/TandC.html',
  '/style.css',
  '/script.js',
  '/map.js',
  '/logo.png',
  '/favicon.png',
  '/fonts/outfit-latin.woff2',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/manifest.json',
  '/offline.html'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        // addAll is all-or-nothing; add each asset separately so one 404 cannot
        // abort the whole install.
        Promise.allSettled(SHELL_ASSETS.map((url) => cache.add(url)))
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // let the CDNs use HTTP cache

  // Never serve a cached feed: an item may have been claimed since.
  if (url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request));
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});

async function networkFirst(request) {
  try {
    const response = await fetch(request);
    const cache = await caches.open(SHELL_CACHE);
    cache.put(request, response.clone());
    return response;
  } catch {
    const cached = (await caches.match(request)) || (await caches.match('/index.html'));
    return cached || caches.match('/offline.html');
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(request);

  const network = fetch(request)
    .then((response) => {
      if (response && response.status === 200) cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);

  return cached || (await network) || new Response('', { status: 504, statusText: 'Offline' });
}
