/*
 * /static 的 service worker（作用域就是 sw.js 所在目录，不会影响同域名下的其他路径）。
 *
 * 策略：
 * - 本目录的页面（HTML）：网络优先，3 秒内没响应就先用缓存，网络回来后在后台更新缓存。
 *   所以只要联网，推送到 main 的新版本打开就能拿到；离线时用上次的缓存。
 * - 本目录的其他文件（manifest、图标）：先用缓存，同时后台更新。
 * - CDN 上写死版本号的 npm 包（jsDelivr、esm.sh、unpkg、cdnjs）：缓存优先，版本号不变内容就不变。
 * - 首页的卡片链接会被自动预缓存，新增页面不用改这个文件。
 *
 * 只在需要改缓存逻辑时才改这个文件；改了记得把 VERSION 加一。
 */
const VERSION = 1;
const SCOPE = self.registration.scope; // 例如 https://lyonbot.github.io/static/
const PREFIX = 'static-pwa:' + SCOPE + ':';
const PAGES = PREFIX + 'pages';
const ASSETS = PREFIX + 'assets';
const CDN = PREFIX + 'cdn';
const KEEP = [PAGES, ASSETS, CDN];

const CORE_ASSETS = [
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-192.png',
  'icons/maskable-512.png',
  'icons/apple-touch-icon.png',
  'icons/favicon-32.png',
].map((p) => new URL(p, SCOPE).href);

const CDN_HOSTS = new Set(['cdn.jsdelivr.net', 'fastly.jsdelivr.net', 'esm.sh', 'unpkg.com', 'cdnjs.cloudflare.com']);
const NETWORK_TIMEOUT = 3000;

const INDEX = new URL('index.html', SCOPE).href;

/** 页面缓存的 key：去掉 query/hash，目录地址统一成 index.html */
function pageKey(url) {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  if (u.href === SCOPE || u.pathname.endsWith('/')) u.pathname += 'index.html';
  return u.href;
}

/** 从首页 HTML 里找出同目录的 .html 链接 */
function linkedPages(html) {
  const out = new Set();
  const re = /href\s*=\s*["']([^"'#?]+\.html)(?:[?#][^"']*)?["']/gi;
  let m;
  while ((m = re.exec(html))) {
    const href = new URL(m[1], SCOPE).href;
    if (href.startsWith(SCOPE)) out.add(href);
  }
  return [...out];
}

async function cachePagesFromIndex(html, onlyMissing) {
  const cache = await caches.open(PAGES);
  await Promise.all(
    linkedPages(html).map(async (href) => {
      if (onlyMissing && (await cache.match(href))) return;
      try {
        const res = await fetch(href, { cache: 'no-cache' });
        if (res.ok) await cache.put(href, res);
      } catch (_) {}
    }),
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const pages = await caches.open(PAGES);
      const res = await fetch(INDEX, { cache: 'no-cache' });
      if (res.ok) {
        const html = await res.clone().text();
        await pages.put(INDEX, res);
        await cachePagesFromIndex(html, false);
      }
      const assets = await caches.open(ASSETS);
      await Promise.all(
        CORE_ASSETS.map((u) =>
          fetch(u, { cache: 'no-cache' })
            .then((r) => r.ok && assets.put(u, r))
            .catch(() => {}),
        ),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 只清理自己（同一作用域）的旧缓存，不碰同域名下别的应用的缓存
      for (const name of await caches.keys()) {
        if (name.startsWith(PREFIX) && !KEEP.includes(name)) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

function isPageRequest(req, url) {
  if (req.mode === 'navigate' || req.destination === 'document') return true;
  return url.pathname.endsWith('.html') || url.pathname.endsWith('/');
}

async function notifyUpdated(url) {
  const all = await self.clients.matchAll({ type: 'window' });
  for (const c of all) c.postMessage({ type: 'page-updated', url });
}

async function pageResponse(event, req) {
  const key = pageKey(req.url);
  const cache = await caches.open(PAGES);
  // navigate 请求不能带 init 重建，所以用 URL 重新发；no-cache 会带 ETag 去服务器确认
  const network = fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(async (res) => {
    // 跟随过重定向的响应不能直接交给导航请求，重新包一层
    if (res.redirected) res = new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
    if (res.ok && (res.type === 'basic' || res.type === 'default')) {
      const copy = res.clone();
      await cache.put(key, copy.clone());
      if (key === INDEX) copy.text().then((html) => cachePagesFromIndex(html, true));
    }
    return res;
  });

  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, NETWORK_TIMEOUT, 'timeout');
  });
  // 页面关掉了也让后台更新做完
  event.waitUntil(network.catch(() => {}));

  try {
    const winner = await Promise.race([network, timeout]);
    if (winner !== 'timeout') {
      clearTimeout(timer);
      return winner;
    }
    const cached = await cache.match(key);
    if (cached) {
      // 先给缓存，网络回来且内容变了就通知页面
      const oldText = await cached.clone().text();
      event.waitUntil(
        network
          .then((res) => res.clone().text())
          .then((t) => t !== oldText && notifyUpdated(key))
          .catch(() => {}),
      );
      return cached;
    }
    return await network;
  } catch (_) {
    clearTimeout(timer);
    const cached = (await cache.match(key)) || (await cache.match(key + '.html'));
    if (cached) return cached;
    return offlinePage();
  }
}

function offlinePage() {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>离线</title><body style="font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;text-align:center;color:#1d2330">
<div><p style="font-size:40px;margin:0">⌁</p><p>现在没有网络，这个页面还没缓存过。</p><p><a href="${SCOPE}">回到首页</a></p></div>`;
  return new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

async function staleWhileRevalidate(event, req) {
  const cache = await caches.open(ASSETS);
  const cached = await cache.match(req, { ignoreSearch: true });
  const network = fetch(req)
    .then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    })
    .catch(() => cached);
  if (cached) {
    event.waitUntil(network.catch(() => {}));
    return cached;
  }
  return network.then((r) => r || Response.error());
}

async function cdnResponse(req) {
  const cache = await caches.open(CDN);
  const cached = await cache.match(req);
  if (cached) return cached;
  const res = await fetch(req);
  // 不透明响应（无 CORS 的 <script>）看不到状态码，也一起缓存
  if (res.ok || res.type === 'opaque') cache.put(req, res.clone()).catch(() => {});
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (req.url.startsWith(SCOPE)) {
    if (url.pathname.endsWith('/sw.js')) return;
    if (isPageRequest(req, url)) event.respondWith(pageResponse(event, req));
    else event.respondWith(staleWhileRevalidate(event, req));
    return;
  }
  if (CDN_HOSTS.has(url.hostname) && !req.headers.has('range')) {
    event.respondWith(cdnResponse(req));
  }
});
