// 源码视图（CodeMirror）。文本和磁盘上一样逐字节保存：CRLF 文件用 \r\n 当换行，
// 混合换行的文件只按 \n 分行（\r 留在行里显示出来），所以取回的文本永远是原样。
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { GFM, parseCode, parser as mdParser } from '@lezer/markdown';
import { classHighlighter, tags } from '@lezer/highlight';
import { parserFor } from './highlight';
import { defineLanguageFacet, HighlightStyle, Language, LanguageSupport, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Annotation, EditorState, type Extension, StateEffect, StateField, Transaction } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  WidgetType,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from '@codemirror/view';

/** Markdown 高亮，代码块里按语言再高亮一层（和可视化那边共用 highlight.ts 的解析器） */
const mdLanguage = new Language(
  defineLanguageFacet({ commentTokens: { block: { open: '<!--', close: '-->' } } }),
  mdParser.configure([GFM, parseCode({ codeParser: parserFor })]),
  [],
  'markdown',
);
const markdownSupport = () => new LanguageSupport(mdLanguage);

/** 程序写进来的改动（加载、可视化编辑写回），不是用户打的字 */
const external = Annotation.define<boolean>();
const clearFlash = StateEffect.define<number>();
const setMirror = StateEffect.define<{ from: number; to: number } | null>();
const FLASH_MS = 1600;

class DeletionMarker extends WidgetType {
  toDOM() {
    const e = document.createElement('span');
    e.className = 'cm-flash-del';
    return e;
  }
  eq() {
    return true;
  }
}

/** 可视化编辑写回时，高亮源码里真正改动的那几处，过一会儿淡出 */
const flashField = StateField.define<{ deco: DecorationSet; gen: number }>({
  create: () => ({ deco: Decoration.none, gen: 0 }),
  update(value, tr) {
    if (tr.annotation(external) && tr.docChanged && !tr.annotation(Transaction.userEvent)) {
      const ranges: Array<{ from: number; to: number }> = [];
      tr.changes.iterChangedRanges((_fa, _ta, fromB, toB) => void ranges.push({ from: fromB, to: toB }));
      if (ranges.length && ranges.length < 200) {
        const deco = Decoration.set(
          ranges.map(({ from, to }) =>
            to > from ? Decoration.mark({ class: 'cm-flash' }).range(from, to) : Decoration.widget({ widget: new DeletionMarker(), side: 1 }).range(from),
          ),
          true,
        );
        return { deco, gen: value.gen + 1 };
      }
    }
    if (tr.effects.some((e) => e.is(clearFlash) && e.value === value.gen)) return { deco: Decoration.none, gen: value.gen };
    return tr.docChanged ? { ...value, deco: value.deco.map(tr.changes) } : value;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

/** 可视化那边光标所在的位置，在源码里标出对应的一段（分栏时） */
const mirrorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) {
      if (!e.is(setMirror)) continue;
      if (!e.value) return Decoration.none;
      const { from, to } = e.value;
      const line = tr.state.doc.lineAt(from);
      const ranges = [Decoration.line({ class: 'cm-mirror-line' }).range(line.from)];
      if (to > from) ranges.push(Decoration.mark({ class: 'cm-mirror' }).range(from, Math.min(to, tr.state.doc.length)));
      return Decoration.set(ranges, true);
    }
    return tr.docChanged ? Decoration.none : value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const highlight = HighlightStyle.define([
  { tag: tags.heading, fontWeight: '700', color: 'var(--cm-heading)' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.link, tags.url], color: 'var(--accent)' },
  { tag: tags.monospace, color: 'var(--cm-code)' },
  { tag: [tags.processingInstruction, tags.meta, tags.contentSeparator], color: 'var(--muted)' },
  { tag: tags.quote, color: 'var(--muted)', fontStyle: 'italic' },
  { tag: [tags.comment, tags.angleBracket, tags.tagName, tags.attributeName], color: 'var(--muted)' },
  { tag: tags.list, color: 'var(--cm-list)' },
]);

/** 文本用哪种换行：纯 CRLF 用 \r\n，其他一律只按 \n 分行 */
function separatorFor(text: string): string {
  if (!text.includes('\r')) return '\n';
  const lone = /\r(?!\n)|(?<!\r)\n/.test(text);
  return lone ? '\n' : '\r\n';
}

export interface SourceChange {
  from: number;
  to: number;
  insert: string;
}

export interface SourcePane {
  view: EditorView;
  getText(): string;
  /** 加载另一篇（新状态，撤销不跨文档） */
  load(text: string): void;
  /** 应用可视化编辑写回的改动（高亮显示，不进源码的撤销历史） */
  patch(changes: SourceChange[]): void;
  /** 标出（并滚到）对应的源码位置；null 清掉 */
  mirror(range: { from: number; to: number } | null, reveal: boolean): void;
  /** 选中并滚到某个位置 */
  select(from: number, to?: number): void;
  hasFocus(): boolean;
  selection(): { from: number; to: number };
  /** offset → 行列（1 起） */
  lineCol(offset: number): { line: number; col: number };
}

export function createSourcePane(parent: HTMLElement, onUserChange: () => void, onSelection: () => void): SourcePane {
  const baseExtensions: Extension[] = [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    drawSelection(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    markdownSupport(),
    syntaxHighlighting(highlight),
    syntaxHighlighting(classHighlighter),
    EditorView.lineWrapping,
    keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
    flashField,
    mirrorField,
    EditorView.contentAttributes.of({ 'aria-label': 'Markdown 源码', spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
    EditorView.updateListener.of((u) => {
      if (u.docChanged && u.transactions.some((t) => !t.annotation(external))) onUserChange();
      if (u.selectionSet || u.focusChanged) onSelection();
      // 写回高亮：过一会儿清掉
      const flash = u.state.field(flashField);
      if (u.transactions.some((t) => t.annotation(external) && t.docChanged)) {
        const gen = flash.gen;
        setTimeout(() => view.dispatch({ effects: clearFlash.of(gen) }), FLASH_MS);
      }
    }),
  ];

  let sep = '\n';
  const stateFor = (text: string) => {
    sep = separatorFor(text);
    return EditorState.create({ doc: text, extensions: [EditorState.lineSeparator.of(sep), ...baseExtensions] });
  };

  const view = new EditorView({ parent, state: stateFor('') });
  const getText = () => view.state.sliceDoc();

  // CodeMirror 里一个换行算一个位置；CRLF 文件里源码的 \r\n 是两个字符，要换算
  function srcToCm(off: number): number {
    if (sep === '\n') return off;
    const text = getText();
    let n = 0;
    for (let i = text.indexOf('\r\n'); i !== -1 && i < off; i = text.indexOf('\r\n', i + 2)) {
      if (i + 1 === off) return i - n; // 落在 \r 和 \n 中间：算行尾
      n++;
    }
    return off - n;
  }
  const cmToSrc = (pos: number) => (sep === '\n' ? pos : pos + view.state.doc.lineAt(pos).number - 1);

  return {
    view,
    getText,
    load(text) {
      view.setState(stateFor(text));
    },
    patch(changes) {
      if (!changes.length) return;
      const mapped = changes.map((c) => ({ from: srcToCm(c.from), to: srcToCm(c.to), insert: c.insert }));
      view.dispatch({ changes: mapped, annotations: [external.of(true), Transaction.addToHistory.of(false)] });
    },
    mirror(range, reveal) {
      const r = range && { from: srcToCm(range.from), to: srcToCm(range.to) };
      const effects: StateEffect<unknown>[] = [setMirror.of(r)];
      if (r && reveal) effects.push(EditorView.scrollIntoView(r.from, { y: 'nearest', yMargin: 48 }));
      view.dispatch({ effects });
    },
    select(from, to = from) {
      const len = view.state.doc.length;
      const a = Math.min(srcToCm(from), len);
      const b = Math.min(srcToCm(to), len);
      view.dispatch({ selection: { anchor: a, head: b }, effects: EditorView.scrollIntoView(a, { y: 'center' }) });
    },
    hasFocus: () => view.hasFocus,
    selection: () => {
      const r = view.state.selection.main;
      return { from: cmToSrc(r.from), to: cmToSrc(r.to) };
    },
    lineCol(offset) {
      const pos = Math.min(srcToCm(offset), view.state.doc.length);
      const line = view.state.doc.lineAt(pos);
      return { line: line.number, col: pos - line.from + 1 };
    },
  };
}
