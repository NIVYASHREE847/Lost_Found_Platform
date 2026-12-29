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
const VERSION = 'v20';
const SHELL_CACHE = `inocreal-shell-${VERSION}`;
const ASSET_CACHE = `inocreal-assets-${VERSION}`;

// Must match the query strings in index.html exactly. The Cache API keys on
// the full URL, so a precached '/script.js' is never read by a page that asks
// for '/script.js?v=7' - the precached copy was downloaded on every install
// and never once served. test/assets.test.js holds the two files in step.
const SCRIPT_URLS = ['/map.js?v=2', '/script.js?v=12'];

const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/PandP.html',
  '/TandC.html',
  '/style.css?v=6',
  ...SCRIPT_URLS,
  '/logo.png',
  '/favicon.png',
  '/fonts/outfit-latin.woff2',
  // The extended-Latin subset too, or an offline page with accented
  // characters falls back mid-render.
  '/fonts/outfit-latin-ext.woff2',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/manifest.json?v=7',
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
    // fetch() resolves for 4xx and 5xx too - only a network failure rejects -
    // so without this check an error page is written over the offline shell
    // and stays there until VERSION is bumped. staleWhileRevalidate below has
    // always guarded this; networkFirst did not.
    if (response.ok) {
      const cache = await caches.open(SHELL_CACHE);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    // Every branch is awaited: returning a promise that resolves to undefined
    // makes respondWith fail with an unexplained network error.
    return (
      (await caches.match(request)) ||
      (await caches.match('/index.html')) ||
      (await caches.match('/offline.html')) ||
      Response.error()
    );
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
