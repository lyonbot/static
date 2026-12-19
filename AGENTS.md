本仓库（发布在 `https://lyonbot.github.io/static/`）的页面须遵守以下要求。

## 结构和命令

- 用 [Vite](https://vite.dev) 构建，包管理用 Bun（`bun.lock` 要提交）。
  - `bun install`：装依赖
  - `bun run dev`：开发服务器，打开 `http://localhost:5173/xxx.html` 看页面，改代码即时刷新
  - `bun run build`：构建到 `dist/`（`scripts/build.mjs`）
  - `bun run preview`：在 `http://localhost:4173/static/` 预览 `dist/`
  - `bun run typecheck`：检查 `src/` 里的 TypeScript
- 部署：push 到 `main` 后，`.github/workflows/deploy.yml` 会跑 typecheck + build，把 `dist/` 发布到 GitHub Pages。不要提交 `dist/`。
- 依赖版本一律写死（`bun add --exact`），不用 `^` / `~`。

## 页面

1. **主页入口**：每次新增页面或工具，都必须在 `index.html` 主页加入对应入口（大按钮卡片），链接指向新页面。卡片写法见 `index.html` 里 `#tools` 列表上方的注释（`href`、图标色相 `--h`、搜索关键词 `data-keywords`、图标、标题、描述）。
2. **每个页面就是根目录的一个 `xxx.html`**，网址就是 `/static/xxx.html`，构建前后路径不变。页面分两种，由构建脚本自动判断：
   - **普通页面**：CSS 与 JS 都内联在这个 HTML 里，不引用 `src/`。构建时原样复制，一个字节都不改。允许用 CDN 上的 npm 包（cdnjs、jsDelivr、unpkg、esm.sh），版本号必须写明确（例如 `pkg@1.2.3`）。简单的小工具优先这样写。
   - **打包页面**：HTML 里引用了 `src/` 下的文件（例如 `<script type="module" src="./src/xxx/main.ts"></script>`）。构建时单独跑一次 Vite，把 JS、CSS、图片等全部内联进这一个 HTML。可以写 TypeScript、拆模块、`import` npm 包（用 `bun add --exact` 装），需要 bundler 的依赖（如一整套 prosemirror）都走这里。页面代码放 `src/<页面名>/`，入口一般叫 `main.ts`。
   - 两种页面的产物都是**单个自包含的 HTML**，页面之间互不依赖。不要在页面里引用另一个页面的文件，也不要让构建产出额外的 js/css 文件（Web Worker 之类会产出单独文件的写法要先想好怎么处理）。
3. **共用组件**放 `src/shared/`，只给打包页面 `import`，构建时会复制进每个用到它的页面。
   - `src/shared/pele-diagram.ts`：用 pele 渲染 Mermaid 图表，带默认缩放、滚轮缩放、悬停 / 轻点高亮节点和连线、导出 SVG / PNG。`mermaid.html` 和 `markdown-editor.html`（文档里的 mermaid 代码块）在用；在文档里嵌图时用 `wheel: 'ctrl'`，普通滚轮留给页面滚动。配色用 `theme` 选项 / `setTheme()`（`'light'`、`'dark'`、`'auto'` 跟随系统，默认 `'auto'`），页面有自己的主题开关时把选择传进去；导出时把 `diagram.theme` 传给 `svgBlob` / `pngBlob`，导出的图才和屏幕上一样。
4. **PWA**：本站是一个只作用于 `/static/` 的 PWA。为此有几个共用文件，是“单个自包含 HTML”的例外：`manifest.webmanifest`、`sw.js`、`icons/`。构建时原样复制到 `dist/`（列表在 `scripts/build.mjs` 的 `STATIC_FILES`，新增这类文件要加进去）。页面离开它们照样能用，它们只负责安装和离线缓存。
   - 新页面在 `<meta name="viewport">` 后面加上和其他页面一样的那段 PWA 代码（以 `<!-- PWA：所有页面共用` 开头的 5 行：注释、manifest、两个图标、注册 `sw.js`）。打包页面里这几个 `<link>` 会被自动标成 `vite-ignore`，Vite 不会改它们。
   - 所有路径都写相对路径（`sw.js`、`manifest.webmanifest`），不要写成 `/sw.js` 或 `/static/...`，这样作用域自动限定在 `/static/`，不影响同域名下的其他路径。
   - `sw.js` 会从首页的卡片链接自动找到要预缓存的页面，新增页面不用改它；CDN 上带版本号的依赖会在第一次用到时缓存。只有改缓存逻辑时才改 `sw.js`，并把里面的 `VERSION` 加一。
   - 开发服务器（`bun run dev`）上 `sw.js` 会换成一个注销自己的空脚本，避免缓存住开发中的代码。
   - 想让新工具出现在安装后长按图标的快捷菜单里，可以在 `manifest.webmanifest` 的 `shortcuts` 里加一项（可选）。
   - 图标由 `icons/icon.svg` 的同款设计生成（192、512、maskable、apple-touch-icon、favicon），改图标时这几个尺寸一起换。
5. **改完要自测**：至少跑一遍 `bun run typecheck` 和 `bun run build`，确认 `dist/` 里每个页面都在、打包页面里没有残留的 `src/` 引用。
