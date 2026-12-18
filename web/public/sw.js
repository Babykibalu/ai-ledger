const PREFIX = 'ai-ledger-shell-';
const VERSION = PREFIX + 'v1';
const SHELL = ['/', '/index.html', '/offline.html', '/manifest.webmanifest', '/icon.svg'];

function cacheable(response) {
  return response.ok && response.type === 'basic' && !response.redirected &&
    response.status !== 206 && !/private|no-store/i.test(response.headers.get('Cache-Control') || '');
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await Promise.all(SHELL.map(async path => {
      const response = await fetch(path, { cache: 'reload', redirect: 'error' });
      if (cacheable(response)) await cache.put(path, response);
    }));
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(PREFIX) && key !== VERSION)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function serve(request, navigation, asset, allowed) {
  const cache = await caches.open(VERSION).catch(() => null);
  if (asset && !navigation) {
    const hit = await cache?.match(request);
    if (hit) return hit;
  }
  let response;
  try {
    response = await fetch(request);
  } catch {
    if (navigation) {
      return await cache?.match('/index.html') || await cache?.match('/offline.html') || Response.error();
    }
    return await cache?.match(request) || Response.error();
  }
  if (cache && allowed && cacheable(response)) {
    // Quota failures must not turn a successful network request into an offline error.
    await cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('Authorization')) return;
  const { origin, pathname, search } = new URL(request.url);
  if (origin !== self.location.origin || /^\/(api|health)(\/|$)/i.test(pathname)) return;

  const navigation = request.mode === 'navigate';
  const asset = pathname.startsWith('/assets/');
  const allowed = asset || (!search && SHELL.includes(pathname));
  if (navigation || allowed) event.respondWith(serve(request, navigation, asset, allowed));
});
