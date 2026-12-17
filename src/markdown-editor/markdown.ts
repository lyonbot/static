// 整个编辑器只用这一个 Markdown 实例：解析、序列化、schema、源码映射都从它来（库的要求）。
import { createMarkdown } from 'prosemirror-lossless-markdown';
import { frontmatter, jsonFrontmatter } from 'prosemirror-lossless-markdown/frontmatter';
import { gfm } from 'prosemirror-lossless-markdown/gfm';
import { codeBlockNode } from 'prosemirror-lossless-markdown/helpers';

export const md = createMarkdown({
  extensions: [
    // 表格、任务列表、删除线、自动链接、脚注
    gfm(),
    // 文档开头的 --- YAML / +++ TOML / ;;; JSON
    frontmatter({ formats: ['yaml', 'toml', jsonFrontmatter] }),
    // ```mermaid 代码块是单独的节点，用 pele 画成图
    codeBlockNode({ name: 'mermaid', lang: 'mermaid' }),
  ],
});

export const schema = md.schema;
export const nodes = schema.nodes;
export const marks = schema.marks;
