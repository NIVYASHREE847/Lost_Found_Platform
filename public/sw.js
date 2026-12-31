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
const VERSION = '3ca93ae8';
const SHELL_CACHE = `inocreal-shell-${VERSION}`;
const ASSET_CACHE = `inocreal-assets-${VERSION}`;

// Must match the addresses in index.html exactly. The Cache API goes by the full
// address, so a copy stored without its fingerprint would be downloaded on every
// install and never used. scripts/stamp-assets.js writes these addresses and
// VERSION; test/assets.test.js fails if that was forgotten.
const SCRIPT_URLS = ['/map.js?v=eea8a724', '/game.js?v=964873b2', '/script.js?v=822bf892'];

const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/PandP.html',
  '/TandC.html',
  '/style.css?v=2807468d',
  ...SCRIPT_URLS,
  '/logo.png',
  '/favicon.png',
  '/fonts/outfit-latin.woff2',
  // The extended-Latin subset too, or an offline page with accented
  // characters falls back mid-render.
  '/fonts/outfit-latin-ext.woff2',
  '/fonts/inocreal-pixel.woff',
  '/icons/icon-192.png',
  '/manifest.json?v=3f824746',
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

// On a weak connection a request can hang for a minute before it fails. A saved
// page is shown sooner than that; it still asks for the current items itself.
const PATIENCE_MS = 5000;

async function networkFirst(request) {
  // Shared links often carry extra parameters; the page behind them is the same.
  const saved = () => caches.match(request, { ignoreSearch: true });
  const network = fetch(request).then((response) => {
    // fetch() resolves for 4xx and 5xx too - only a network failure rejects -
    // so without this check an error page is written over the offline shell
    // and stays there until VERSION is bumped.
    if (response.ok) {
      const copy = response.clone();
      caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
    }
    return response;
  });
  const patience = new Promise((resolve) => setTimeout(resolve, PATIENCE_MS));

  try {
    const response = await Promise.race([network, patience]);
    if (response) return response;
    return (await saved()) || (await network);
  } catch {
    // Every branch is awaited: returning a promise that resolves to undefined
    // makes respondWith fail with an unexplained network error.
    return (
      (await saved()) ||
      (await caches.match('/index.html')) ||
      (await caches.match('/offline.html')) ||
      Response.error()
    );
  } finally {
    // Nobody may be waiting for it any more.
    network.catch(() => {});
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(ASSET_CACHE);
  // The precached copies are in the shell cache. Looking only in this one left
  // a first visit without scripts or styles as soon as it went offline.
  const cached = (await cache.match(request)) || (await caches.match(request));

  const network = fetch(request)
    .then((response) => {
      if (response && response.status === 200) cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);

  return cached || (await network) || new Response('', { status: 504, statusText: 'Offline' });
}
