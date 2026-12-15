本目录（`/static`）下的页面须遵守以下要求。

1. **主页入口**：每次新增页面或工具，都必须在 `index.html` 主页加入对应入口（大按钮卡片），链接指向新页面。卡片写法见 `index.html` 里 `#tools` 列表上方的注释（`href`、图标色相 `--h`、搜索关键词 `data-keywords`、图标、标题、描述）。
2. **页面自包含**：每一个页面必须是单个自包含的 HTML 文件（CSS 与 JS 内联），不依赖本目录下的其他文件。允许使用 CDN 上的 NPM 包（如 cdnjs、jsDelivr、unpkg、esm.sh），但版本号必须写明确（例如 `pkg@1.2.3`）。
3. **PWA**：本目录是一个只作用于 `/static/` 的 PWA。为此有几个共用文件，是第 2 条的例外：`manifest.webmanifest`、`sw.js`、`icons/`。页面离开它们照样能用，它们只负责安装和离线缓存。
   - 新页面在 `<meta name="viewport">` 后面加上和其他页面一样的那段 PWA 代码（以 `<!-- PWA：所有页面共用` 开头的 5 行：注释、manifest、两个图标、注册 `sw.js`）。
   - 所有路径都写相对路径（`sw.js`、`manifest.webmanifest`），不要写成 `/sw.js` 或 `/static/...`，这样作用域自动限定在本目录，不影响同域名下的其他路径。
   - `sw.js` 会从首页的卡片链接自动找到要预缓存的页面，新增页面不用改它；CDN 上带版本号的依赖会在第一次用到时缓存。只有改缓存逻辑时才改 `sw.js`，并把里面的 `VERSION` 加一。
   - 想让新工具出现在安装后长按图标的快捷菜单里，可以在 `manifest.webmanifest` 的 `shortcuts` 里加一项（可选）。
   - 图标由 `icons/icon.svg` 的同款设计生成（192、512、maskable、apple-touch-icon、favicon），改图标时这几个尺寸一起换。
