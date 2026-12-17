// 工具栏和快捷键用的编辑命令。
import { chainCommands, lift, setBlockType, toggleMark, wrapIn } from 'prosemirror-commands';
import type { MarkType, Node as PMNode, NodeType } from 'prosemirror-model';
import { liftListItem, sinkListItem, splitListItem, wrapInList } from 'prosemirror-schema-list';
import { type Command, type EditorState, NodeSelection, TextSelection, type Transaction } from 'prosemirror-state';
import { addColumnAfter, addRowAfter, deleteColumn, deleteRow, deleteTable, isInTable, selectedRect } from 'prosemirror-tables';
import { marks, nodes, schema } from './markdown';
import { MERMAID_SAMPLE } from './sample';

const item = nodes.list_item!;

/** 回车：列表里新开一项（任务项的新项是没勾的），空的最后一项退出列表 */
const splitItem: Command = (state, dispatch) => {
  const { $from } = state.selection;
  const checked: unknown = $from.depth > 1 ? $from.node(-1).attrs.checked : null;
  return splitListItem(item, typeof checked === 'boolean' ? { checked: false } : undefined)(state, dispatch);
};
export const enterInList = chainCommands(splitItem, liftListItem(item));
export const sinkItem = sinkListItem(item);
export const liftItem = liftListItem(item);

/** Shift+Enter：硬换行（代码块里不行） */
export const hardBreak: Command = (state, dispatch) => {
  if (state.selection.$from.parent.type.spec.code) return false;
  dispatch?.(state.tr.replaceSelectionWith(nodes.hard_break!.create()).scrollIntoView());
  return true;
};

/** 选区里有没有这个 mark（光标时看将要输入的 mark） */
export function markActive(state: EditorState, type: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks || $from.marks());
  return state.doc.rangeHasMark(from, to, type);
}

export const toggleStrong = toggleMark(marks.strong!);
export const toggleEm = toggleMark(marks.em!);
export const toggleCode = toggleMark(marks.code!);
export const toggleStrike = toggleMark(marks.strikethrough!);

/** 当前段落类型：'p'、'h1'…'h6'、'code' 或 ''（混合 / 其他） */
export function blockKind(state: EditorState): string {
  const { $from, $to } = state.selection;
  if ($from.parent !== $to.parent && !$from.sameParent($to)) {
    // 跨段落：都一样才算
    let kind: string | null = null;
    state.doc.nodesBetween($from.pos, $to.pos, (n) => {
      if (!n.isTextblock) return true;
      const k = kindOf(n);
      kind = kind === null || kind === k ? k : '';
      return false;
    });
    return kind ?? '';
  }
  return kindOf($from.parent);
}
function kindOf(n: PMNode): string {
  if (n.type === nodes.heading) return 'h' + n.attrs.level;
  if (n.type === nodes.code_block) return 'code';
  if (n.type === nodes.paragraph) return 'p';
  return '';
}

export function setBlock(kind: string): Command {
  if (kind === 'p') return setBlockType(nodes.paragraph!);
  if (kind === 'code') return setBlockType(nodes.code_block!);
  const level = Number(kind.slice(1));
  return setBlockType(nodes.heading!, { level });
}

/** 代码块开关 */
export const toggleCodeBlock: Command = (state, dispatch) =>
  blockKind(state) === 'code' ? setBlockType(nodes.paragraph!)(state, dispatch) : setBlockType(nodes.code_block!)(state, dispatch);

/** 选区所在的最近一层某类节点 */
export function findAncestor(state: EditorState, pred: (n: PMNode) => boolean): { node: PMNode; pos: number; depth: number } | null {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (pred(node)) return { node, pos: $from.before(d), depth: d };
  }
  return null;
}

export const inBlockquote = (state: EditorState) => !!findAncestor(state, (n) => n.type === nodes.blockquote);

export const toggleBlockquote: Command = (state, dispatch) =>
  inBlockquote(state) ? lift(state, dispatch) : wrapIn(nodes.blockquote!)(state, dispatch);

export type ListKind = 'bullet' | 'ordered' | 'task';

/** 光标所在列表是哪一种（最近一层） */
export function listKind(state: EditorState): ListKind | null {
  const li = findAncestor(state, (n) => n.type === item);
  if (!li) return null;
  if (li.node.attrs.checked !== null) return 'task';
  const list = state.selection.$from.node(li.depth - 1);
  return list.type === nodes.ordered_list ? 'ordered' : 'bullet';
}

/** 把 [from, to) 里（只看 depth 层的列表）每个列表项的 checked 设成 value */
function setChecked(tr: Transaction, from: number, to: number, value: boolean | null, listPos?: number) {
  const visit = (n: PMNode, pos: number) => {
    if (n.type === item && n.attrs.checked !== value && (n.attrs.checked === null) !== (value === null)) {
      tr.setNodeMarkup(pos, undefined, { ...n.attrs, checked: value });
    }
  };
  if (listPos !== undefined) {
    const list = tr.doc.nodeAt(listPos);
    list?.forEach((child, offset) => visit(child, listPos + 1 + offset));
  } else {
    tr.doc.nodesBetween(from, to, (n, pos) => {
      if (n.type === item) visit(n, pos);
      return true;
    });
  }
}

/** 列表按钮：同类再按一次取消列表；不同类就切换；不在列表里就包成列表 */
export function toggleList(kind: ListKind): Command {
  return (state, dispatch) => {
    const current = listKind(state);
    const li = findAncestor(state, (n) => n.type === item);
    if (current === kind) return liftListItem(item)(state, dispatch);
    if (li && current) {
      // 换列表类型：改外层列表节点，并改这一层各项的 checked
      const listDepth = li.depth - 1;
      const $from = state.selection.$from;
      const listPos = $from.before(listDepth);
      const list = $from.node(listDepth);
      if (dispatch) {
        const tr = state.tr;
        const wantType = kind === 'ordered' ? nodes.ordered_list! : nodes.bullet_list!;
        if (list.type !== wantType) tr.setNodeMarkup(listPos, wantType, kind === 'ordered' ? { tight: list.attrs.tight } : { tight: list.attrs.tight });
        setChecked(tr, 0, 0, kind === 'task' ? false : null, listPos);
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
    const listType: NodeType = kind === 'ordered' ? nodes.ordered_list! : nodes.bullet_list!;
    if (kind !== 'task') return wrapInList(listType)(state, dispatch);
    return wrapInList(listType)(state, (tr) => {
      const from = tr.mapping.map(state.selection.from);
      const to = tr.mapping.map(state.selection.to);
      setChecked(tr, Math.max(0, from - 4), Math.min(tr.doc.content.size, to + 4), false);
      dispatch?.(tr);
    });
  };
}

/** 在当前块后面插入一个块节点（选区是空段落时替换它） */
function insertBlock(node: PMNode, select: 'node' | 'inside' | 'after' = 'after'): Command {
  return (state, dispatch) => {
    const { $from } = state.selection;
    if ($from.parent.type.spec.code) return false;
    if (!dispatch) return true;
    const tr = state.tr;
    let pos: number;
    const parent = $from.parent;
    if ($from.depth >= 1 && parent.isTextblock && parent.content.size === 0 && parent.type === nodes.paragraph) {
      pos = $from.before();
      tr.replaceWith(pos, $from.after(), node);
    } else if (state.selection instanceof NodeSelection) {
      pos = state.selection.to;
      tr.insert(pos, node);
    } else {
      // 当前文本块之后（顶层块之后更稳妥：表格、引用里也能插）
      const depth = Math.max(1, $from.depth);
      pos = $from.after(depth);
      tr.insert(pos, node);
    }
    if (select === 'node') tr.setSelection(NodeSelection.create(tr.doc, pos));
    else if (select === 'inside') tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
    else {
      const after = pos + node.nodeSize;
      if (after >= tr.doc.content.size || !tr.doc.resolve(after).nodeAfter) tr.insert(after, nodes.paragraph!.create());
      tr.setSelection(TextSelection.near(tr.doc.resolve(after + 1)));
    }
    dispatch(tr.scrollIntoView());
    return true;
  };
}

export const insertRule: Command = (state, dispatch) => insertBlock(nodes.horizontal_rule!.create())(state, dispatch);

export const insertMermaid = (code = ''): Command => insertBlock(nodes.mermaid!.create({ code }), 'node');
export const insertMermaidSample = insertMermaid(MERMAID_SAMPLE);

export function insertTable(rows = 3, cols = 3): Command {
  const cell = (header: boolean) => (header ? nodes.table_header! : nodes.table_cell!).createAndFill()!;
  const row = (header: boolean) => nodes.table_row!.create(null, Array.from({ length: cols }, () => cell(header)));
  const table = nodes.table!.create(null, [row(true), ...Array.from({ length: rows - 1 }, () => row(false))]);
  return (state, dispatch) => {
    if (isInTable(state)) return false;
    return insertBlock(table, 'inside')(state, dispatch);
  };
}

export const tableCommands = { addRowAfter, deleteRow, addColumnAfter, deleteColumn, deleteTable };

export type Align = 'left' | 'center' | 'right' | null;

/** 选中列的每个单元格设对齐（GFM 对齐是整列的） */
export function setColumnAlign(align: Align): Command {
  return (state, dispatch) => {
    if (!isInTable(state)) return false;
    if (dispatch) {
      const rect = selectedRect(state);
      const tr = state.tr;
      for (let r = 0; r < rect.map.height; r++)
        for (let c = rect.left; c < rect.right; c++) {
          const pos = rect.tableStart + rect.map.map[r * rect.map.width + c]!;
          const cell = tr.doc.nodeAt(pos)!;
          if (cell.attrs.align !== align) tr.setNodeMarkup(pos, undefined, { ...cell.attrs, align });
        }
      dispatch(tr);
    }
    return true;
  };
}

export function currentAlign(state: EditorState): Align {
  if (!isInTable(state)) return null;
  const rect = selectedRect(state);
  const cell = state.doc.nodeAt(rect.tableStart + rect.map.map[rect.top * rect.map.width + rect.left]!);
  return (cell?.attrs.align as Align | undefined) ?? null;
}

// ---- 链接 ----------------------------------------------------------------------
/** 光标所在链接的范围和属性 */
export function linkAt(state: EditorState): { from: number; to: number; href: string; title: string | null } | null {
  const type = marks.link!;
  const { $from, from, to, empty } = state.selection;
  if (!empty) {
    let found: { from: number; to: number; href: string; title: string | null } | null = null;
    state.doc.nodesBetween(from, to, (n, pos) => {
      const m = type.isInSet(n.marks);
      if (m && !found) found = { from: Math.max(pos, from), to: Math.min(pos + n.nodeSize, to), href: m.attrs.href, title: m.attrs.title };
    });
    return found;
  }
  const m = type.isInSet($from.marks()) ?? type.isInSet($from.nodeAfter?.marks ?? []);
  if (!m) return null;
  // 向两边扩到整个链接
  const parent = $from.parent;
  const start = $from.start();
  let a = $from.parentOffset;
  let b = $from.parentOffset;
  const has = (i: number) => {
    const child = parent.childAfter(i);
    return !!child.node && m.isInSet(child.node.marks);
  };
  while (a > 0 && (() => { const c = parent.childBefore(a); return c.node && m.isInSet(c.node.marks); })()) a = parent.childBefore(a).offset;
  while (b < parent.content.size && has(b)) {
    const c = parent.childAfter(b);
    b = c.offset + c.node!.nodeSize;
  }
  return { from: start + a, to: start + b, href: m.attrs.href, title: m.attrs.title };
}

/** 设置 / 修改链接。text 只在没有选中文字时用（插入新文字） */
export function setLink(href: string, text?: string): Command {
  return (state, dispatch) => {
    const type = marks.link!;
    const existing = linkAt(state);
    if (!dispatch) return true;
    const tr = state.tr;
    if (existing && state.selection.empty) {
      const old = state.doc.rangeHasMark(existing.from, existing.to, type);
      let attrs: Record<string, unknown> = { href };
      state.doc.nodesBetween(existing.from, existing.to, (n) => {
        const m = type.isInSet(n.marks);
        if (m && old) attrs = { ...m.attrs, href };
      });
      tr.removeMark(existing.from, existing.to, type).addMark(existing.from, existing.to, type.create(attrs));
    } else if (state.selection.empty) {
      const label = text || href;
      const { from } = state.selection;
      tr.insertText(label, from).addMark(from, from + label.length, type.create({ href }));
      tr.setSelection(TextSelection.create(tr.doc, from + label.length)).removeStoredMark(type);
    } else {
      const { from, to } = state.selection;
      tr.removeMark(from, to, type).addMark(from, to, type.create({ href }));
    }
    dispatch(tr.scrollIntoView());
    return true;
  };
}

export const removeLink: Command = (state, dispatch) => {
  const l = linkAt(state);
  if (!l) return false;
  dispatch?.(state.tr.removeMark(l.from, l.to, marks.link!));
  return true;
};

export function insertImage(src: string, alt: string): Command {
  return (state, dispatch) => {
    if (state.selection.$from.parent.type.spec.code) return false;
    dispatch?.(state.tr.replaceSelectionWith(nodes.image!.create({ src, alt })).scrollIntoView());
    return true;
  };
}

export { schema };
