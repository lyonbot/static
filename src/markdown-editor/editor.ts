// 可视化编辑器（ProseMirror）。只负责编辑；和源码的同步在 main.ts。
import { markBoundary, markdownConstraints, skipConstraintsMeta } from 'prosemirror-lossless-markdown/editor';
import { baseKeymap, chainCommands, exitCode, setBlockType } from 'prosemirror-commands';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { history, redo, undo } from 'prosemirror-history';
import { InputRule, inputRules, textblockTypeInputRule, wrappingInputRule } from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import { Fragment, type Node as PMNode, type ResolvedPos, Slice } from 'prosemirror-model';
import { type Command, EditorState, NodeSelection, Plugin, PluginKey, TextSelection, type Transaction } from 'prosemirror-state';
import { goToNextCell, isInTable, addRowAfter, selectedRect, tableEditing } from 'prosemirror-tables';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { highlightCode, type Token } from './highlight';
import * as cmd from './commands';
import { md, nodes, schema } from './markdown';
import { codeBlockView, frontmatterView, mermaidView, rawViews, taskItemView } from './views';

/** 自己发的整篇替换（加载、源码改动后重载）：不算用户编辑 */
export const externalMeta = 'mdExternal';

// ---- 输入规则 -----------------------------------------------------------------
/** ``` 加语言再敲空格：代码块；语言是 mermaid 时变图表 */
function fenceRule(): InputRule {
  return new InputRule(/^(```|~~~)([^\s`~]*)\s$/, (state, match, start, end) => {
    const lang = match[2] ?? '';
    const $start = state.doc.resolve(start);
    if (!$start.node(-1).canReplaceWith($start.index(-1), $start.indexAfter(-1), nodes.code_block!)) return null;
    return fenceTransaction(state.tr.delete(start, end), start, lang, match[1]![0]!);
  });
}

function fenceTransaction(tr: Transaction, pos: number, lang: string, fence: string): Transaction {
  const $pos = tr.doc.resolve(pos);
  if (lang.toLowerCase() === 'mermaid') {
    const from = $pos.before();
    tr.replaceWith(from, $pos.after(), nodes.mermaid!.create({ code: '' }));
    tr.setSelection(NodeSelection.create(tr.doc, from));
    return tr;
  }
  return tr.setBlockType(pos, pos, nodes.code_block!, { info: lang, fence });
}

/** 回车时整段是 ```lang：变代码块（不用敲空格） */
const fenceOnEnter: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== nodes.paragraph || $from.parentOffset !== $from.parent.content.size) return false;
  const m = /^(```|~~~)([^\s`~]*)$/.exec($from.parent.textContent);
  if (!m) return false;
  if (dispatch) {
    const start = $from.start();
    dispatch(fenceTransaction(state.tr.delete(start, $from.end()), start, m[2] ?? '', m[1]![0]!).scrollIntoView());
  }
  return true;
};

/** 列表项开头输入 [ ] 或 [x] 加空格：变任务项 */
function taskRule(): InputRule {
  return new InputRule(/^\[([ xX]?)\]\s$/, (state, match, start, end) => {
    const $s = state.doc.resolve(start);
    if ($s.depth < 2 || $s.node(-1).type !== nodes.list_item || $s.index(-1) !== 0) return null;
    const li = $s.node(-1);
    if (li.attrs.checked !== null) return null;
    const tr = state.tr.delete(start, end);
    tr.setNodeMarkup($s.before(-1), undefined, { ...li.attrs, checked: match[1]!.toLowerCase() === 'x' });
    return tr;
  });
}

/** 段落里单独输入 --- 、*** 或 ___ 再敲空格：分隔线 */
function ruleRule(): InputRule {
  return new InputRule(/^(?:---|\*\*\*|___)\s$/, (state, match, start, end) => {
    const $s = state.doc.resolve(start);
    if ($s.parent.type !== nodes.paragraph || $s.parent.textContent.length !== match[0].length - 1) return null;
    const markup = match[0].slice(0, 3);
    const tr = state.tr.replaceWith($s.before(), $s.after(), [nodes.horizontal_rule!.create({ markup }), nodes.paragraph!.create()]);
    tr.setSelection(TextSelection.create(tr.doc, $s.before() + 2));
    return tr;
  });
}

/** **粗体**、*斜体*、`代码`、~~删除线~~ 输入完成时变格式 */
function markRule(re: RegExp, type: import('prosemirror-model').MarkType, attrs?: (m: RegExpMatchArray) => Record<string, unknown>): InputRule {
  return new InputRule(re, (state, match, start, end) => {
    const text = match[2]!;
    const lead = match[1]!.length; // 前导字符（空白或行首）
    const from = start + lead;
    if (state.doc.resolve(from).parent.type.spec.code) return null;
    const tr = state.tr.replaceWith(from, end, schema.text(text, [type.create(attrs?.(match) ?? {})]));
    tr.removeStoredMark(type);
    return tr;
  });
}

function rules(): Plugin {
  const m = schema.marks;
  return inputRules({
    rules: [
      textblockTypeInputRule(/^(#{1,6})\s$/, nodes.heading!, (mm) => ({ level: mm[1]!.length })),
      wrappingInputRule(/^\s*>\s$/, nodes.blockquote!),
      wrappingInputRule(/^\s*([-+*])\s$/, nodes.bullet_list!, (mm) => ({ marker: mm[1]! })),
      wrappingInputRule(
        /^(\d+)([.)])\s$/,
        nodes.ordered_list!,
        (mm) => ({ start: Number(mm[1]), delimiter: mm[2] }),
        (mm, node) => node.childCount + (node.attrs.start as number) === Number(mm[1]),
      ),
      fenceRule(),
      taskRule(),
      ruleRule(),
      markRule(/(^|[\s(])\*\*([^*\s](?:[^*]*[^*\s])?)\*\*$/, m.strong!, () => ({ marker: '*' })),
      markRule(/(^|[\s(])__([^_\s](?:[^_]*[^_\s])?)__$/, m.strong!, () => ({ marker: '_' })),
      markRule(/(^|[\s(])\*([^*\s](?:[^*]*[^*\s])?)\*$/, m.em!, () => ({ marker: '*' })),
      markRule(/(^|[\s(])`([^`]+)`$/, m.code!),
      markRule(/(^|[\s(])~~([^~\s](?:[^~]*[^~\s])?)~~$/, m.strikethrough!),
    ],
  });
}

// ---- 表格按键 ------------------------------------------------------------------
/** Tab / Shift+Tab 在单元格间移动，最后一格 Tab 加一行 */
const nextCell =
  (dir: 1 | -1): Command =>
  (state, dispatch, view) => {
    if (!isInTable(state)) return false;
    if (goToNextCell(dir)(state, dispatch)) return true;
    if (dir === 1 && dispatch && view && addRowAfter(state, dispatch)) goToNextCell(1)(view.state, view.dispatch);
    return true;
  };

/** 单元格里回车：跳到下一行同一列（单元格只能放一行内容） */
const enterInCell: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  if (dispatch && rect.bottom < rect.map.height) {
    const pos = rect.tableStart + rect.map.map[rect.bottom * rect.map.width + rect.left]!;
    const cell = state.doc.nodeAt(pos)!;
    dispatch(state.tr.setSelection(TextSelection.create(state.doc, pos + cell.nodeSize - 1)).scrollIntoView());
  }
  return true;
};

/** 新加的单元格跟随所在列的对齐 */
function inheritColumnAlign(): Plugin {
  return new Plugin({
    appendTransaction(trs: readonly Transaction[], _old: EditorState, state: EditorState) {
      if (!trs.some((t) => t.docChanged && !t.getMeta(externalMeta))) return null;
      const tr = state.tr;
      state.doc.descendants((node, pos) => {
        if (node.type !== nodes.table) return true;
        const aligns: Array<string | null> = [];
        node.forEach((row) => row.forEach((c, _o, col) => void (aligns[col] ??= (c.attrs.align as string | null) ?? null)));
        node.forEach((row, rowOff) =>
          row.forEach((c, cellOff, col) => {
            const a = aligns[col] ?? null;
            if ((c.attrs.align ?? null) !== a) tr.setNodeMarkup(pos + 1 + rowOff + 1 + cellOff, undefined, { ...c.attrs, align: a });
          }),
        );
        return false;
      });
      return tr.docChanged ? tr : null;
    },
  });
}

// ---- 代码块语法高亮 ----------------------------------------------------------------
/** 同一个节点对象（没改过的代码块）不重新解析 */
const tokenCache = new WeakMap<PMNode, Token[]>();

function codeDecorations(doc: PMNode): DecorationSet {
  const decos: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type !== nodes.code_block) return !node.isTextblock;
    let toks = tokenCache.get(node);
    if (!toks) tokenCache.set(node, (toks = highlightCode(node.textContent, node.attrs.info as string)));
    for (const t of toks) decos.push(Decoration.inline(pos + 1 + t.from, pos + 1 + t.to, { class: t.cls }));
    return false;
  });
  return DecorationSet.create(doc, decos);
}

const codeHighlightKey = new PluginKey<DecorationSet>('codeHighlight');

function codeHighlight(): Plugin {
  return new Plugin<DecorationSet>({
    key: codeHighlightKey,
    state: {
      init: (_c, state) => codeDecorations(state.doc),
      apply: (tr, set) => (tr.docChanged ? codeDecorations(tr.doc) : set),
    },
    props: { decorations: (state) => codeHighlightKey.getState(state) },
  });
}

// ---- 剪贴板：纯文本按 Markdown 粘贴，复制出去的纯文本是 Markdown ----------------------------
function parseMarkdownSlice(text: string, $ctx: ResolvedPos): Slice {
  if ($ctx.parent.type.spec.code) return new Slice(Fragment.from(schema.text(text)), 0, 0);
  // 前面加个换行：粘贴的 --- 不会被当成 front matter
  const doc = md.fromMarkdown('\n' + text.replace(/^\uFEFF/, '')).doc;
  let content = doc.content;
  if (content.firstChild?.type === nodes.frontmatter) content = content.cut(content.firstChild.nodeSize);
  return Slice.maxOpen(content);
}

function plainSlice(text: string, $ctx: ResolvedPos): Slice {
  if ($ctx.parent.type.spec.code) return new Slice(Fragment.from(schema.text(text)), 0, 0);
  const paras = text.split(/\r\n?|\n/).map((line) => nodes.paragraph!.create(null, line ? schema.text(line) : undefined));
  return Slice.maxOpen(Fragment.from(paras));
}

function sliceToMarkdown(slice: Slice): string {
  try {
    let content = slice.content;
    if (content.firstChild?.isInline) content = Fragment.from(nodes.paragraph!.create(null, content));
    const doc = schema.topNodeType.createChecked(null, content);
    return md.toMarkdown(doc).markdown.replace(/\n+$/, '');
  } catch {
    return slice.content.textBetween(0, slice.content.size, '\n\n');
  }
}

// ---- 编辑器 ----------------------------------------------------------------------
export interface VisualEditorOptions {
  parent: HTMLElement;
  doc: PMNode;
  /** 用户改了文档（不含 setDoc） */
  onChange(): void;
  /** 选区、焦点或文档变了 */
  onUpdate(): void;
  /** Ctrl/⌘+K */
  onLink(): void;
}

export interface VisualEditor {
  view: EditorView;
  /** 加载另一篇：新状态，撤销不跨文档 */
  load(doc: PMNode): void;
  /** 替换成 next（只换不同的那段，选区和滚动位置尽量保留） */
  setDoc(next: PMNode, opts?: { undoable?: boolean }): void;
  run(command: Command): boolean;
}

export function createVisualEditor(opts: VisualEditorOptions): VisualEditor {
  const keys: Record<string, Command> = {
    'Mod-z': undo,
    'Mod-y': redo,
    'Shift-Mod-z': redo,
    'Mod-b': cmd.toggleStrong,
    'Mod-i': cmd.toggleEm,
    'Mod-e': cmd.toggleCode,
    'Mod-`': cmd.toggleCode,
    'Mod-Shift-x': cmd.toggleStrike,
    'Mod-k': () => (opts.onLink(), true),
    'Shift-Enter': chainCommands(exitCode, cmd.hardBreak),
    'Mod-Enter': chainCommands(exitCode, cmd.hardBreak),
    Enter: chainCommands(fenceOnEnter, cmd.enterInList),
    Tab: cmd.sinkItem,
    'Shift-Tab': cmd.liftItem,
    'Mod-]': cmd.sinkItem,
    'Mod-[': cmd.liftItem,
    'Mod-Alt-0': setBlockType(nodes.paragraph!),
    'Mod-Shift-8': cmd.toggleList('bullet'),
    'Mod-Shift-7': cmd.toggleList('ordered'),
    'Mod-Shift-9': cmd.toggleList('task'),
    'Mod-Shift-b': cmd.toggleBlockquote,
    'Mod-Alt-c': cmd.toggleCodeBlock,
  };
  for (let i = 1; i <= 6; i++) keys[`Mod-Alt-${i}`] = setBlockType(nodes.heading!, { level: i });

  const plugins = (): Plugin[] => [
    rules(),
    history(),
    markdownConstraints(md),
    tableEditing(),
    keymap({ Tab: nextCell(1), 'Shift-Tab': nextCell(-1), Enter: enterInCell }),
    inheritColumnAlign(),
    markBoundary({ marks: (t) => t.name === 'link' }),
    keymap(keys),
    keymap(baseKeymap),
    dropCursor({ color: 'var(--accent)', width: 2 }),
    gapCursor(),
    codeHighlight(),
  ];

  const view: EditorView = new EditorView(opts.parent, {
    state: EditorState.create({ doc: opts.doc, plugins: plugins() }),
    nodeViews: {
      ...rawViews,
      list_item: taskItemView,
      mermaid: mermaidView,
      frontmatter: frontmatterView(['yaml', 'toml', 'json']),
      code_block: codeBlockView,
    },
    attributes: { class: 'md-body', spellcheck: 'false', 'aria-label': '可视化编辑区' },
    clipboardTextParser: (text, $ctx, plain) => (plain ? plainSlice(text, $ctx) : parseMarkdownSlice(text, $ctx)),
    clipboardTextSerializer: sliceToMarkdown,
    dispatchTransaction(tr) {
      // 插件（约束、表格修正）可能追加改动文档的事务
      const { state, transactions } = view.state.applyTransaction(tr);
      view.updateState(state);
      const userChange = transactions.some((t) => t.docChanged && !t.getMeta(externalMeta));
      if (userChange) opts.onChange();
      opts.onUpdate();
    },
    handleDOMEvents: {
      focus: () => void opts.onUpdate(),
      blur: () => void opts.onUpdate(),
      // Ctrl/⌘ + 点击链接：新窗口打开（普通点击只放光标，链接文字还能改）
      click(_v, event) {
        const e = event as MouseEvent;
        if (!(e.metaKey || e.ctrlKey) || e.button !== 0) return false;
        const a = (e.target as Element | null)?.closest?.('a[href]');
        if (!a) return false;
        window.open(a.getAttribute('href')!, '_blank', 'noopener,noreferrer');
        e.preventDefault();
        return true;
      },
    },
  });

  return {
    view,
    load(doc) {
      view.updateState(EditorState.create({ doc, plugins: plugins() }));
      opts.onUpdate();
    },
    setDoc(next, { undoable = false } = {}) {
      const old = view.state.doc;
      if (old.eq(next)) return;
      const tr = view.state.tr.setMeta(externalMeta, true).setMeta(skipConstraintsMeta, true);
      if (undoable) tr.setMeta('appendedTransaction', tr);
      else tr.setMeta('addToHistory', false);
      // 只替换不同的那段
      const start = old.content.findDiffStart(next.content);
      const end = old.content.findDiffEnd(next.content);
      if (start != null && end) {
        let { a: endA, b: endB } = end;
        const overlap = start - Math.min(endA, endB);
        if (overlap > 0) {
          endA += overlap;
          endB += overlap;
        }
        tr.replace(start, endA, next.slice(start, endB));
      }
      if (!tr.doc.eq(next)) tr.replaceWith(0, tr.doc.content.size, next.content);
      view.dispatch(tr);
    },
    run(command) {
      const ok = command(view.state, view.dispatch, view);
      view.focus();
      return ok;
    },
  };
}
