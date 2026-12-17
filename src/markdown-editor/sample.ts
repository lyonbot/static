// 第一次打开（本地还没有文档）时显示的示例文档。故意带些“不标准”的写法，用来展示原样保留。
export const WELCOME = `---
title: 欢迎使用 Markdown 编辑器
tags: [示例,   无损]   # 注释和奇怪的空格都会原样保留
---

欢迎使用 Markdown 编辑器
========================

这里**所见即所得**地编辑，但保存的是 Markdown 源码，而且*只改你动过的地方*：
下面这些手写格式在你编辑别处时一个字节都不会变。

* 用 \`*\` 写的列表、\`Setext\` 风格的标题
* HTML 实体 &copy; 2026 &mdash; 不会被换成字符
* 引用式链接，比如 [项目主页][home]



上面故意空了三行，也会保留。

## 试试看

1. 改一下这句话里的任何一个字。
2. 点右上角的「源码」或「分栏」，改动的地方会闪一下高亮。
3. 点底部的「改动」，看看相对打开时到底改了哪几行。

- [ ] 点一下复选框，源码里只会改一个字符
- [x] 列表里按 Tab / Shift+Tab 缩进，手机上用工具栏的缩进按钮

| 功能 | 快捷键 |
|:-----|:------:|
| 加粗 | Ctrl/⌘ + B |
| 链接 | Ctrl/⌘ + K |
| 换行（不分段） | Shift + Enter |

## 图表

\`\`\`mermaid
flowchart LR
  A[Markdown 源码] -->|解析| B[可视化编辑]
  B -->|只改动过的地方| A
  B --> C{要画图?}
  C -->|mermaid 代码块| D[pele 渲染]
\`\`\`

把鼠标移到节点或连线上会高亮（手机上轻点）；Ctrl/⌘ + 滚轮或双指缩放，拖动平移。点「编辑」改图表代码。

> 小技巧：输入 \`# \` 变标题，\`- \` 变列表，\`> \` 变引用；输入三个反引号加语言名（比如 js）再按空格或回车，变成代码块。

## 代码

代码块按语言高亮，左上角的框里可以改语言：

\`\`\`ts
// 源码是唯一的真相：可视化编辑只把改动的那几处写回去
function patch(source: string, edits: Edit[]): string {
  return edits.reduceRight((s, e) => s.slice(0, e.from) + e.insert + s.slice(e.to), source);
}
\`\`\`

[home]: https://lyonbot.github.io/prosemirror-lossless-markdown/ "prosemirror-lossless-markdown"
`;

export const MERMAID_SAMPLE = `flowchart LR
  A[开始] --> B{判断}
  B -->|是| C[结果一]
  B -->|否| D[结果二]`;
