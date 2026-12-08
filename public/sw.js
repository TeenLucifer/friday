// Service Worker for FRIDAY PWA
// Cache only manifest (needed for PWA install). HTML and JS are never pre-cached
// so a rebuild + refresh always picks up the latest assets.
const CACHE_NAME = 'friday-ui-v1';
const urlsToCache = [
  '/manifest.json'
];

// Install event
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(urlsToCache))
  );
  self.skipWaiting();
});

// Fetch event — network-first for everything except hashed assets
self.addEventListener('fetch', event => {
  // Never intercept non-GET requests (POST/PUT/PATCH/DELETE mutations)
  if (event.request.method !== 'GET') {
    return;
  }

  let pathname = '';
  try {
    pathname = new URL(event.request.url).pathname;
  } catch {
    return;
  }

  // Never intercept API, MCP, WebSocket upgrades, shell, or file-tree endpoints
  if (
    pathname.startsWith('/api/')
    || pathname === '/mcp'
    || pathname.startsWith('/mcp/')
    || pathname.startsWith('/ws')
    || pathname.startsWith('/shell')
    || pathname.startsWith('/file-tree')
  ) {
    return;
  }

  // Navigation requests (HTML) — always go to network, no caching
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() => caches.match('/manifest.json').then(() =>
        new Response('<h1>Offline</h1><p>Please check your connection.</p>', {
          status: 503,
          headers: { 'Content-Type': 'text/html' }
        })
      ))
    );
    return;
  }

  // Hashed assets (JS/CSS in /assets/) — cache-first since filenames change per build
  if (pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(event.request).then(cached => {
        if (cached) return cached;
        return fetch(event.request)
          .then(response => {
            if (response && response.ok) {
              const clone = response.clone();
              caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
            }
            return response;
          })
          .catch(() => new Response('Offline', { status: 503, statusText: 'Service Unavailable' }));
      })
    );
    return;
  }

  // Everything else — network-first with safe offline fallback Response
  event.respondWith(
    fetch(event.request).catch(() =>
      caches.match(event.request).then(
        cached => cached || new Response('Offline', { status: 503, statusText: 'Service Unavailable' })
      )
    )
  );
});

// Activate event — purge old caches
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(cacheNames =>
      Promise.all(
        cacheNames
          .filter(name => name !== CACHE_NAME)
          .map(name => caches.delete(name))
      )
    )
  );
  self.clients.claim();
});
