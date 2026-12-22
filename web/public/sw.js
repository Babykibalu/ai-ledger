const PREFIX = 'ai-ledger-shell-';
const VERSION = PREFIX + 'v2';
const SHELL = ['/', '/index.html', '/offline.html', '/manifest.webmanifest', '/icon.svg'];
const NAV_TIMEOUT_MS = 1200;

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

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    let indexHtml = '';
    await Promise.all(SHELL.map(async path => {
      try {
        const response = await fetch(path, { cache: 'reload', redirect: 'error' });
        if (cacheable(response)) {
          if (path === '/index.html') indexHtml = await response.clone().text();
          await cache.put(path, response);
        }
      } catch {
        // 单个预缓存失败不阻塞安装
      }
    }));
    if (indexHtml) {
      await Promise.all(extractAssetUrls(indexHtml).map(async assetPath => {
        try {
          const response = await fetch(assetPath, { cache: 'reload', redirect: 'error' });
          if (cacheable(response)) await cache.put(assetPath, response);
        } catch {
          // 忽略单个静态资源预缓存失败
        }
      }));
    }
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

function fetchWithTimeout(request, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

async function serveNavigation(request) {
  const cache = await caches.open(VERSION).catch(() => null);
  const cached = await cache?.match('/index.html') || await cache?.match('/');

  if (cached) {
    // 无 VPN 时 workers.dev 可能长时间挂起：优先限时探测网络，超时立即秒开缓存壳
    try {
      const response = await fetchWithTimeout(request, NAV_TIMEOUT_MS);
      if (cache && cacheable(response)) {
        await cache.put('/index.html', response.clone()).catch(() => {});
      }
      if (response.ok) return response;
    } catch {
      return cached;
    }
    return cached;
  }

  try {
    const response = await fetch(request);
    if (cache && cacheable(response)) {
      await cache.put('/index.html', response.clone()).catch(() => {});
    }
    return response;
  } catch {
    return await cache?.match('/offline.html') || Response.error();
  }
}

async function serveStatic(request, asset, allowed) {
  const cache = await caches.open(VERSION).catch(() => null);
  const hit = await cache?.match(request);
  if (hit) {
    if (!asset && allowed) {
      // 清单与图标后台静默刷新
      fetchWithTimeout(request, 3000)
        .then(res => { if (cache && cacheable(res)) return cache.put(request, res); })
        .catch(() => {});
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
  if (origin !== self.location.origin || /^\/(api|health)(\/|$)/i.test(pathname)) return;

  const navigation = request.mode === 'navigate';
  if (navigation) {
    event.respondWith(serveNavigation(request));
    return;
  }
  const asset = pathname.startsWith('/assets/');
  const allowed = asset || (!search && SHELL.includes(pathname));
  if (allowed) event.respondWith(serveStatic(request, asset, allowed));
});
