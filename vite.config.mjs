// Vite 配置：开发服务器（bun run dev）和构建脚本（scripts/build.mjs）共用。
// 规则见 AGENTS.md：根目录每个 .html 就是一个页面，引用了 src/ 的页面会被打包成单个 HTML。
import { defineConfig } from 'vite';

/**
 * PWA 共用文件（manifest、图标）在页面里写的是相对路径，构建后要原样保留，
 * 不能被 Vite 当成资源改名或内联。这里给这些 <link> 自动加上 vite-ignore。
 */
export function keepPwaLinks() {
  const rels = /\brel\s*=\s*["'][^"']*\b(manifest|icon|apple-touch-icon)\b/i;
  return {
    name: 'static:keep-pwa-links',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) =>
        html.replace(/<link\b[^>]*>/gi, (tag) =>
          rels.test(tag) && !/\bvite-ignore\b/.test(tag) ? tag.replace(/^<link\b/i, '<link vite-ignore') : tag,
        ),
    },
  };
}

/**
 * 开发服务器上不要 service worker：它会把 Vite 的模块缓存起来，改了代码也看不到。
 * dev 时 sw.js 换成一个注销自己、清掉本作用域缓存的脚本。构建产物里的 sw.js 不受影响。
 */
export function noServiceWorkerInDev() {
  const code = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('static-pwa:' + self.registration.scope)) await caches.delete(k);
  await self.registration.unregister();
})()));`;
  return {
    name: 'static:no-sw-in-dev',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url && req.url.split('?')[0].endsWith('/sw.js')) {
          res.setHeader('Content-Type', 'text/javascript');
          res.setHeader('Cache-Control', 'no-store');
          res.end(code);
        } else next();
      });
    },
  };
}

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [keepPwaLinks(), noServiceWorkerInDev()],
  server: { host: true },
  build: { target: 'es2022' },
});
