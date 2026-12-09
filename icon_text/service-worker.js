/**
 * service-worker.js — BARZELPRO PWA Service Worker v2.5.0
 */

const APP_VERSION   = 'v2.5.191';
const STATIC_CACHE  = `barzelpro-static-${APP_VERSION}`;
const RUNTIME_CACHE = `barzelpro-runtime-${APP_VERSION}`;

const STATIC_ASSETS = [
  './',
  './index.html',
  './config.js',         // ← brand settings (blocking <script> in index.html)
  './colors.js',         // ← body-part + PR colours (blocking <script> in index.html)
  './install.html',      // ← Install landing page (LCP critical)
  './success.html',      // ← Post-install success page
  './offline.html',
  './manifest.json',
  './brand_library.json',
  './logo.svg',
  './icons/icon-192.png',
  './icons/icon-192-maskable.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png', // iPhone home-screen icon (PNG — iOS ignores SVG here)
  './images/workouts/list.json', // Workout photo → "Choose from App Photos" (see below)
  './images/welcome.webp',       // Home "Welcome" / "Welcome Back" background
  './fonts/heebo-hebrew.woff2',  // Hebrew font (Heebo) — all Hebrew text, offline too
  './fonts/logo/logo.woff2',     // Home title font (app name above "Welcome Back")
  './sound/timer_done.mp3',      // Rest timer 00:00 sound (window.SOUNDS.timerDone) — offline too
];

// The app's own workout photos (./images/workouts/, listed in list.json —
// a JSON array of file names): precached on install so the App Photos grid
// works offline. Photos added to list.json later are cached the first time
// they're shown (rule 5, cache-first).
async function precacheAppWorkoutPhotos(cache) {
  try {
    const res = await fetch('./images/workouts/list.json', { cache: 'no-cache' });
    if (!res.ok) return;
    const files = await res.json();
    if (!Array.isArray(files)) return;
    await Promise.allSettled(files
      .filter(f => typeof f === 'string' && f.trim())
      .map(f => cache.add('./images/workouts/' + encodeURIComponent(f.trim()))
        .catch(e => console.warn('[SW] Pre-cache failed:', f, e))));
  } catch (e) { console.warn('[SW] App workout photos pre-cache skipped:', e); }
}

// index.html's top module block does static `import`s of these straight from
// gstatic — if that import fails (nothing cached + no network), the whole
// module throws and never runs, which means auth/Firestore/showAuthScreen
// never initialize and the app hangs on a black screen after the loading
// overlay's safety-net timer hides it. Without this, they only ever got
// cached "incidentally" via the generic cacheFirst rule below, which only
// works once the SW is already active and controlling a prior successful
// online load — precache them explicitly instead so a fresh install/cleared
// cache still has them the first time the app is opened offline.
const FIREBASE_SDK_ASSETS = [
  'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js',
  'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js',
  'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js',
  'https://www.gstatic.com/firebasejs/10.12.0/firebase-storage.js',
];

// index.html also has blocking classic <script src> tags in <head> —
// localforage and Chart.js — that run before the rest of the app's inline
// script block. If they fail to load (offline + nothing cached yet), that
// whole inline block throws partway through and everything defined later in
// it (including window._onAuthReady, near the very end) never gets assigned,
// which hangs the app behind the loading overlay just as hard as the Firebase
// SDK imports failing does. These were previously left to the generic SWR
// rule below, which only ever caches them "incidentally" after a prior
// successful online load — precache them explicitly so a fresh
// install/cleared cache still has them the first time the app is opened
// offline.
const CDN_LIB_ASSETS = [
  'https://cdnjs.cloudflare.com/ajax/libs/localforage/1.10.0/localforage.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js',
];

const NETWORK_ONLY_PATTERNS = [
  /firestore\.googleapis\.com/,
  /identitytoolkit\.googleapis\.com/,
  /securetoken\.googleapis\.com/,
  /firebase\.googleapis\.com/,
];

const SWR_PATTERNS = [
  /fonts\.googleapis\.com/,
  /fonts\.gstatic\.com/,
  /cdnjs\.cloudflare\.com/,
];

// ── INSTALL ───────────────────────────────────────────────────────────────────
self.addEventListener('install', event => {
  console.log('[SW] Installing', APP_VERSION);
  event.waitUntil(
    caches.open(STATIC_CACHE)
      .then(cache => Promise.allSettled([
        ...[...STATIC_ASSETS, ...FIREBASE_SDK_ASSETS, ...CDN_LIB_ASSETS].map(asset =>
          cache.add(asset).catch(e => console.warn('[SW] Pre-cache failed:', asset, e))
        ),
        precacheAppWorkoutPhotos(cache),
      ]))
      .then(() => self.skipWaiting())
  );
});

// ── ACTIVATE ─────────────────────────────────────────────────────────────────
self.addEventListener('activate', event => {
  console.log('[SW] Activating', APP_VERSION);
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key => key !== STATIC_CACHE && key !== RUNTIME_CACHE)
          .map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
      .then(() =>
        self.clients.matchAll({ type: 'window' }).then(clients =>
          clients.forEach(client =>
            client.postMessage({ type: 'SW_UPDATED', version: APP_VERSION })
          )
        )
      )
  );
});

// ── FETCH ─────────────────────────────────────────────────────────────────────
self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method !== 'GET' || !url.protocol.startsWith('http')) return;

  // 1. Firebase/Firestore — always live, never cache
  if (NETWORK_ONLY_PATTERNS.some(p => p.test(request.url))) {
    event.respondWith(fetch(request));
    return;
  }

  // 2. CDNs / Fonts — stale-while-revalidate
  if (SWR_PATTERNS.some(p => p.test(request.url))) {
    event.respondWith(staleWhileRevalidate(request));
    return;
  }

  // 3. install.html — cache-first for instant LCP, revalidate in background
  if (url.pathname.endsWith('install.html')) {
    event.respondWith(cacheFirstWithRevalidate(request));
    return;
  }

  // 4. index.html / config.js / HTML navigations / *.json data files —
  // network-first (3s timeout). JSON is included here (not left to rule 5)
  // because hand-edited data files like coach_male/data.json need to be picked
  // up on next load, not stuck serving whatever was cached the first time a
  // device ever fetched them.
  if (
    request.headers.get('accept')?.includes('text/html') ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('/') ||
    url.pathname.endsWith('.json') ||
    url.pathname.includes('config.js')
  ) {
    event.respondWith(networkFirst(request));
    return;
  }

  // 5. Audio/video (sound effects) — cached whole, served as byte ranges. See serveMedia.
  if (request.destination === 'audio' || request.destination === 'video' ||
      request.headers.has('range') || /\.(mp3|m4a|aac|wav|ogg)$/i.test(url.pathname)) {
    event.respondWith(serveMedia(request));
    return;
  }

  // 6. Everything else (images, etc.) — cache-first
  event.respondWith(cacheFirst(request));
});

/**
 * Media for <audio>/new Audio(): the browser asks for byte ranges ("Range:
 * bytes=0-"), so the generic cacheFirst got a 206 partial response from the
 * network that the Cache API refuses to store — the sound was never cached and
 * stayed silent with a weak/no connection; and iPhone won't play media answered
 * with a plain 200 to a range request. So: cache the WHOLE file (fetched without
 * Range, or precached on install) and answer every request with the asked-for
 * slice as a proper 206.
 */
async function serveMedia(request) {
  const cache = await caches.open(STATIC_CACHE);
  let res = await cache.match(request.url);
  if (!res) {
    try {
      const full = await fetch(request.url, { credentials: 'same-origin' }); // no Range → full 200
      if (full.status !== 200) return full;
      await cache.put(request.url, full.clone()).catch(() => {});
      res = full;
    } catch (e) {
      console.log('[SW] Media offline with no cached copy:', request.url);
      return Response.error();
    }
  }
  const range = request.headers.get('range');
  if (!range) return res;
  const buf = await res.arrayBuffer();
  const size = buf.byteLength;
  const m = /bytes=(\d*)-(\d*)/.exec(range);
  let start = 0, end = size - 1;
  if (m && m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], size - 1); }
  else if (m && m[2]) { start = Math.max(0, size - +m[2]); } // "bytes=-N" = last N bytes
  if (start >= size || start > end) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  return new Response(buf.slice(start, end + 1), {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': res.headers.get('Content-Type') || 'audio/mpeg',
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
    },
  });
}

// ── STRATEGIES ───────────────────────────────────────────────────────────────

/**
 * Cache-first with background revalidate — instant LCP for install.html.
 * Serves from cache immediately, then fetches fresh copy in background.
 */
async function cacheFirstWithRevalidate(request) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);

  // Revalidate in background regardless
  const fetchPromise = fetch(request)
    .then(res => { if (res.ok) cache.put(request, res.clone()); return res; })
    .catch(() => null);

  // Serve cached instantly if available — zero network wait = low LCP
  return cached || fetchPromise || caches.match('./offline.html');
}

/**
 * Network-first with 3s timeout, fallback to cache.
 */
async function networkFirst(request) {
  const cache = await caches.open(STATIC_CACHE);
  const timeoutPromise = new Promise(resolve => setTimeout(() => resolve(null), 3000));

  try {
    const res = await Promise.race([fetch(request), timeoutPromise]);
    if (res && res.ok) {
      cache.put(request, res.clone());
      return res;
    }
    console.log('[SW] Offline (network failed/timed out) — serving from cache:', request.url);
    const cached = await cache.match(request);
    if (cached) return cached;
    if (request.headers.get('accept')?.includes('text/html')) {
      console.log('[SW] No cached copy either — falling back to offline.html:', request.url);
      return caches.match('./offline.html');
    }
    return Response.error();
  } catch {
    console.log('[SW] Offline (fetch threw) — serving from cache:', request.url);
    const cached = await cache.match(request);
    if (cached) return cached;
    if (request.headers.get('accept')?.includes('text/html')) {
      console.log('[SW] No cached copy either — falling back to offline.html:', request.url);
      return caches.match('./offline.html');
    }
    return Response.error();
  }
}

/**
 * Cache-first, fill from network on miss.
 */
async function cacheFirst(request) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const res = await fetch(request);
    if (res.ok) cache.put(request, res.clone());
    return res;
  } catch {
    console.log('[SW] Offline with no cached copy — request failed:', request.url);
    return Response.error();
  }
}

/**
 * Stale-while-revalidate — serve cached, update in background.
 * Note: on a cache miss (e.g. first-ever offline load), this must not resolve
 * to `null` — respondWith() only accepts an actual Response, and handing it
 * null fails the request outright instead of a clean offline error.
 */
async function staleWhileRevalidate(request) {
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await cache.match(request);
  const freshPromise = fetch(request)
    .then(r => { if (r.ok) cache.put(request, r.clone()); return r; })
    .catch(() => null);
  if (cached) return cached;
  const fresh = await freshPromise;
  return fresh || Response.error();
}

// ── MESSAGES & SYNC ──────────────────────────────────────────────────────────
self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('sync', event => {
  if (event.tag === 'barzelpro-sync') {
    event.waitUntil(
      self.clients.matchAll({ type: 'window' })
        .then(clients => clients.forEach(c => c.postMessage({ type: 'BACKGROUND_SYNC' })))
    );
  }
});
