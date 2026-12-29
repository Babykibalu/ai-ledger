const PREFIX = 'ai-ledger-shell-';
const VERSION = PREFIX + 'v17';
// 注意：Cloudflare Workers 静态资源会把 /index.html 307 重定向到 /，因此外壳只缓存 /
const SHELL = ['/', '/offline.html', '/manifest.webmanifest', '/icon.svg', '/icon-180.png', '/icon-512.png'];
const BG_TIMEOUT_MS = 5000;

function cacheable(response) {
  return response && response.ok && response.type === 'basic' && !response.redirected &&
    response.status !== 206 && !/private|no-store/i.test(response.headers.get('Cache-Control') || '');
}

function extractAssetUrls(html) {
  const urls = new Set();
  const re = /(?:src|href)=["'](\/assets\/[^"']+)["']/g;
  let m;
  while ((m = re.exec(html)) !== null) urls.add(m[1]);
  return [...urls];
}

async function precacheAssetsFromHtml(cache, html) {
  if (!cache || !html) return;
  await Promise.all(extractAssetUrls(html).map(async assetPath => {
    try {
      const existing = await cache.match(assetPath);
      if (existing) return;
      const response = await fetch(assetPath, { cache: 'reload' });
      if (cacheable(response)) await cache.put(assetPath, response);
    } catch {
      // 忽略单个资源预缓存失败
    }
  }));
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    let rootHtml = '';
    await Promise.all(SHELL.map(async path => {
      try {
        const response = await fetch(path, { cache: 'reload' });
        if (cacheable(response)) {
          if (path === '/') rootHtml = await response.clone().text();
          await cache.put(path, response);
        }
      } catch {
        // 单个预缓存失败不阻塞安装
      }
    }));
    await precacheAssetsFromHtml(cache, rootHtml);
    await self.skipWaiting();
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

function fetchWithTimeout(request, timeoutMs, extraInit) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, { ...extraInit, signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function refreshNavigationInBackground(cache, request) {
  if (!cache) return;
  if (self.navigator && self.navigator.onLine === false) return;
  try {
    const response = await fetchWithTimeout(request, BG_TIMEOUT_MS, { cache: 'no-cache' });
    if (cacheable(response)) {
      const cloneForCache = response.clone();
      const cloneForAssets = response.clone();
      await cache.put('/', cloneForCache).catch(() => {});
      await cloneForAssets.text().then(html => precacheAssetsFromHtml(cache, html)).catch(() => {});
    }
  } catch {
    // 后台静默更新失败不影响前台秒开
  }
}

async function serveNavigation(event, request) {
  const cache = await caches.open(VERSION).catch(() => null);
  const cached = await cache?.match('/');

  // Cache-First + 后台静默更新：命中本地壳即 0ms 返回，消除无 VPN 时 workers.dev 超时白屏
  if (cached) {
    event.waitUntil(refreshNavigationInBackground(cache, request));
    return cached;
  }

  try {
    const response = await fetch(request);
    if (cache && cacheable(response)) {
      const cloneForCache = response.clone();
      const cloneForAssets = response.clone();
      await cache.put('/', cloneForCache).catch(() => {});
      event.waitUntil(cloneForAssets.text().then(html => precacheAssetsFromHtml(cache, html)).catch(() => {}));
    }
    return response;
  } catch {
    return await cache?.match('/offline.html') || Response.error();
  }
}

async function serveStatic(event, request, asset, allowed) {
  const cache = await caches.open(VERSION).catch(() => null);
  const hit = await cache?.match(request);
  if (hit) {
    if (!asset && allowed && (!self.navigator || self.navigator.onLine !== false)) {
      event.waitUntil(
        fetchWithTimeout(request, BG_TIMEOUT_MS)
          .then(res => { if (cache && cacheable(res)) return cache.put(request, res); })
          .catch(() => {}),
      );
    }
    return hit;
  }
  try {
    const response = await fetch(request);
    if (cache && allowed && cacheable(response)) {
      await cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    return Response.error();
  }
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('Authorization')) return;
  const { origin, pathname, search } = new URL(request.url);
  // 严禁缓存 /api/*（含 SSE /api/assistant/chat/stream 与 /api/import/*）及 /health
  if (origin !== self.location.origin || /^\/(api|health)(\/|$)/i.test(pathname)) return;

  const navigation = request.mode === 'navigate';
  if (navigation) {
    event.respondWith(serveNavigation(event, request));
    return;
  }
  const asset = pathname.startsWith('/assets/');
  const allowed = asset || (!search && SHELL.includes(pathname));
  if (allowed) event.respondWith(serveStatic(event, request, asset, allowed));
});
