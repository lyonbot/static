// 构建整个站点到 dist/（GitHub Actions 部署的就是 dist/）。
//
// - 根目录的每个 .html 都是一个页面，构建后路径不变（dist/xxx.html）。
// - 引用了 src/ 下文件的页面（例如 <script type="module" src="./src/xxx/main.ts">）
//   单独跑一次 Vite 构建，所有 JS / CSS / 资源都内联进这一个 HTML，产物仍然自包含。
// - 其他页面原样复制，一个字节都不改。
// - PWA 共用文件（STATIC_FILES）原样复制。
import { readdir, readFile, rm, mkdir, cp, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist');
const STATIC_FILES = ['manifest.webmanifest', 'sw.js', 'icons'];

/** 页面里有 src="./src/..." 或 href="src/..." 这类引用，就要打包 */
const needsBundle = (html) => /\b(?:src|href)\s*=\s*["'](?:\.\/)?src\//i.test(html);

const pages = (await readdir(root)).filter((f) => f.endsWith('.html')).sort();

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const bundled = [];
const copied = [];
for (const page of pages) {
  const html = await readFile(path.join(root, page), 'utf8');
  if (!needsBundle(html)) {
    await writeFile(path.join(outDir, page), html);
    copied.push(page);
    continue;
  }
  // 一次只打一个页面：单文件内联要求单入口，也保证页面之间互不依赖。
  await build({
    root,
    configFile: path.join(root, 'vite.config.mjs'),
    logLevel: 'warn',
    plugins: [viteSingleFile()],
    build: {
      outDir,
      emptyOutDir: false,
      rolldownOptions: { input: path.join(root, page) },
    },
  });
  if (needsBundle(await readFile(path.join(outDir, page), 'utf8'))) {
    throw new Error(`${page}: 构建后仍然引用 src/，没有内联成单个文件`);
  }
  bundled.push(page);
}

// 打包只应该产出页面本身；多出来的文件（比如 Web Worker）说明有东西没内联
const extra = (await readdir(outDir)).filter((f) => !pages.includes(f));
if (extra.length) throw new Error(`构建产出了页面以外的文件：${extra.join(', ')}（产物必须是单个 HTML）`);

for (const f of STATIC_FILES) await cp(path.join(root, f), path.join(outDir, f), { recursive: true });

console.log(`打包 ${bundled.length} 个页面：${bundled.join(', ') || '（无）'}`);
console.log(`原样复制 ${copied.length} 个页面：${copied.join(', ')}`);
console.log(`共用文件：${STATIC_FILES.join(', ')}`);
