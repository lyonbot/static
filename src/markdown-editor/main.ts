// Markdown 编辑器：可视化编辑（ProseMirror + prosemirror-lossless-markdown）+ 源码（CodeMirror）。
//
// 核心规矩：源码文本是唯一的“真相”。可视化编辑时，库只把改到的那几处写回源码，
// 其余的写法（列表符号、空行、引用式链接、实体……）一个字节都不动。
import 'prosemirror-view/style/prosemirror.css';
import 'prosemirror-gapcursor/style/gapcursor.css';
import 'prosemirror-tables/style/tables.css';
import './style.css';

import type { Bound } from 'prosemirror-lossless-markdown';
import { createBoundCache } from 'prosemirror-lossless-markdown/editor';
import { applyEdits, diffText } from 'prosemirror-lossless-markdown/source-map';
import { NodeSelection, TextSelection, type Command, type EditorState } from 'prosemirror-state';
import { isInTable } from 'prosemirror-tables';
import { redo, undo, undoDepth, redoDepth } from 'prosemirror-history';
import * as cmd from './commands';
import { diffStats, lineDiff, renderDiff } from './diff';
import { createVisualEditor } from './editor';
import { md, nodes, marks } from './markdown';
import { MERMAID_SAMPLE, WELCOME } from './sample';
import { createSourcePane, type SourceChange } from './source';
import { allDocs, deleteDoc, mtimeOf, putDoc, titleOf, type DocRecord } from './store';

// ---- 小工具 -----------------------------------------------------------------------
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = isMac ? '⌘' : 'Ctrl+';
const LS = {
  view: 'markdown-editor:view',
  last: 'markdown-editor:last',
  drawer: 'markdown-editor:drawer',
  width: 'markdown-editor:width',
};
const lsGet = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const lsSet = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* 隐私模式 */
  }
};

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & Record<string, unknown> = {}, ...kids: (Node | string)[]) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'dataset') Object.assign(e.dataset, v);
    else if (k in e) (e as unknown as Record<string, unknown>)[k] = v;
    else e.setAttribute(k, String(v));
  }
  e.append(...kids);
  return e;
}

const app = $('app');
const toastEl = $('toast');
let toastTimer = 0;
function toast(msg: string, ms = 2200) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove('show'), ms);
}

function timeText(t: number): string {
  const d = new Date(t);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// ---- 当前文档的状态 -----------------------------------------------------------------
interface Current {
  id?: number;
  ctime: number;
  title: string;
  /** 最后一次写进 IndexedDB 的内容 */
  saved: string | null;
  /** 从文件打开时的文件句柄（只在这次会话里有效） */
  file?: FileSystemFileHandle;
  fileName?: string;
  /** 欢迎文档：不改就不保存 */
  scratch?: boolean;
}

let cur: Current = { ctime: Date.now(), title: '未命名', saved: null };
/** 源码文本：唯一的真相 */
let sourceText = '';
/** 打开时（或设为基准时）的内容，用来看改动 */
let baseline = '';
/** 和可视化文档对得上的那份解析结果 */
let bound: Bound = md.fromMarkdown('');
const cache = createBoundCache(md, bound);
/** 可视化改了、还没写回源码 */
let visualDirty = false;
/** 源码改了、还没重新解析 */
let sourceDirty = false;
/** 写回不完全忠实时，等离开编辑区再按源码重整 */
let pendingReset: Bound | null = null;
let lastSerializeMs = 0;
let lastParseMs = 0;
let serializeTimer = 0;
let parseTimer = 0;
let saveTimer = 0;
let saving: Promise<void> | null = null;
let saveError = '';

// ---- 编辑器 -----------------------------------------------------------------------
const editor = createVisualEditor({
  parent: $('pm'),
  doc: bound.doc,
  onChange: onVisualChange,
  onUpdate: scheduleUi,
  onLink: () => void editLink(),
});
const source = createSourcePane($('cm'), onSourceChange, onSourceSelection);

function onVisualChange() {
  if (sourceDirty) {
    // 两边都有没同步的改动（很少见）：以可视化为准之前先把源码的改动吃进来会冲掉刚才的编辑，
    // 所以直接丢掉源码那边的定时器，用可视化覆盖
    clearTimeout(parseTimer);
    sourceDirty = false;
  }
  visualDirty = true;
  pendingReset = null;
  clearTimeout(serializeTimer);
  serializeTimer = window.setTimeout(serialize, Math.max(200, lastSerializeMs * 3));
  markUnsaved();
}

/** 把编辑过的文档写回源码：只改改到的那几处 */
function serialize() {
  clearTimeout(serializeTimer);
  if (!visualDirty) return;
  visualDirty = false;
  const doc = editor.view.state.doc;
  const t0 = performance.now();
  const res = cache.toMarkdown(doc);
  lastSerializeMs = performance.now() - t0;
  const before = sourceText;
  const changes = changesFor(before, res.markdown, res.edits);
  if (res.markdown !== before) {
    source.patch(changes);
    sourceText = res.markdown;
    showLastEdit(changes, before);
  }
  bound = res.bound;
  if (res.faithful) {
    pendingReset = null;
    hideBanner();
  } else {
    // 写不出完全一样的文档（例如在不允许的地方换行）：先存最接近的写法，离开编辑区时按源码重整
    pendingReset = res.bound;
    showBanner('⚠ 没法用 Markdown 原样表达，已按最接近的写法写回', '这处改动没法用 Markdown 原样表达，已按最接近的写法写回源码。离开编辑区后会按源码重新显示。');
    if (!editor.view.hasFocus()) applyPendingReset();
  }
  scheduleSave();
  scheduleUi();
}

/** 库给的 edits 相对于它挑的那份 bound；对不上当前源码时退回整体文本比较 */
function changesFor(before: string, after: string, edits: readonly { from: number; to: number; text: string }[]): SourceChange[] {
  if (before === after) return [];
  if (edits.length && applyEdits(before, edits) === after) return edits.map((e) => ({ from: e.from, to: e.to, insert: e.text }));
  const d = diffText(before, after);
  return d ? [{ from: d.from, to: d.to, insert: d.text }] : [];
}

function applyPendingReset() {
  if (!pendingReset || visualDirty) return;
  const b = pendingReset;
  pendingReset = null;
  cache.remember(b);
  bound = b;
  editor.setDoc(b.doc, { undoable: true });
  hideBanner();
  scheduleUi();
}

function onSourceChange() {
  if (visualDirty) serialize();
  sourceDirty = true;
  clearTimeout(parseTimer);
  parseTimer = window.setTimeout(parseSource, Math.max(300, lastParseMs * 3));
  markUnsaved();
}

/** 源码改了：重新解析，可视化那边只换变了的那段 */
function parseSource() {
  clearTimeout(parseTimer);
  if (!sourceDirty) return;
  sourceDirty = false;
  const text = source.getText();
  if (text === sourceText && editor.view.state.doc.eq(bound.doc)) return;
  const t0 = performance.now();
  const next = md.fromMarkdown(text);
  lastParseMs = performance.now() - t0;
  sourceText = text;
  bound = next;
  pendingReset = null;
  hideBanner();
  cache.clear();
  cache.remember(next);
  editor.setDoc(next.doc);
  scheduleSave();
  scheduleUi();
}

/** 让两边对齐（切换视图、保存、导出前） */
function flush() {
  if (visualDirty) serialize();
  if (sourceDirty) parseSource();
}

function currentText(): string {
  flush();
  return sourceText;
}

/** 两边完全对齐时才能在可视化位置和源码位置之间换算 */
function inSync(): boolean {
  return !visualDirty && !sourceDirty && !pendingReset && sourceText === bound.source && editor.view.state.doc.eq(bound.doc);
}

// ---- 打开 / 保存 --------------------------------------------------------------------
function loadText(text: string, meta: Partial<Current>) {
  clearTimeout(serializeTimer);
  clearTimeout(parseTimer);
  clearTimeout(saveTimer);
  visualDirty = sourceDirty = false;
  pendingReset = null;
  hideBanner();
  cur = { ctime: Date.now(), title: titleOf(text), saved: null, ...meta };
  sourceText = text;
  baseline = text;
  const t0 = performance.now();
  bound = md.fromMarkdown(text);
  lastParseMs = performance.now() - t0;
  cache.clear();
  cache.remember(bound);
  editor.load(bound.doc);
  source.load(text);
  lastEditEl.textContent = '';
  if (cur.id !== undefined) lsSet(LS.last, String(cur.id));
  updateTitle();
  renderSaveState();
  renderDocList();
  scheduleUi();
  const scroller = $('visualPane');
  scroller.scrollTop = 0;
}

function markUnsaved() {
  scheduleSave();
  renderSaveState();
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void save(), 700);
}

async function save(): Promise<void> {
  clearTimeout(saveTimer);
  if (saving) await saving;
  const text = currentText();
  if (text === cur.saved) return renderSaveState();
  if (cur.scratch && text === WELCOME) return renderSaveState();
  const now = Date.now();
  const rec: DocRecord = { title: titleOf(text), ctime: cur.ctime, mtime: now, content: text };
  if (cur.id !== undefined) rec.id = cur.id;
  const target = cur;
  saving = putDoc(rec)
    .then((id) => {
      target.id = id;
      target.saved = text;
      target.scratch = false;
      saveError = '';
      if (target === cur) lsSet(LS.last, String(id));
    })
    .catch((e: unknown) => {
      saveError = e instanceof Error ? e.message : String(e);
    })
    .finally(() => {
      saving = null;
      if (target === cur) {
        updateTitle();
        renderSaveState();
      }
      void refreshDocs();
    });
  return saving;
}

function updateTitle() {
  cur.title = titleOf(sourceText);
  $('docTitle').textContent = cur.title;
  document.title = `${cur.title} · Markdown 编辑器`;
}

function renderSaveState() {
  const el = $('saveState');
  el.className = 'save-state';
  const dirty = sourceText !== cur.saved || visualDirty || sourceDirty;
  if (saveError) {
    el.textContent = '保存失败：' + saveError;
    el.classList.add('error');
  } else if (cur.scratch && !cur.saved && !dirty) {
    el.textContent = '示例文档，改动后自动保存';
  } else if (cur.scratch && sourceText === WELCOME && !visualDirty && !sourceDirty) {
    el.textContent = '示例文档，改动后自动保存';
  } else if (dirty) {
    el.textContent = '有改动，即将保存…';
    el.classList.add('dirty');
  } else {
    const file = cur.fileName ? ` · 文件 ${cur.fileName}` : '';
    el.textContent = `已保存在本机${file}`;
  }
}

// 离开页面前存一下
addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') void save();
});
addEventListener('pagehide', () => void save());

// ---- 文档列表 -----------------------------------------------------------------------
let docs: DocRecord[] = [];
async function refreshDocs() {
  try {
    docs = await allDocs();
  } catch {
    docs = [];
  }
  docs.sort((a, b) => mtimeOf(b) - mtimeOf(a));
  renderDocList();
}

function renderDocList() {
  const list = $('docList');
  const q = ($<HTMLInputElement>('docSearch').value || '').trim().toLowerCase();
  const shown = q ? docs.filter((d) => d.title.toLowerCase().includes(q) || d.content.toLowerCase().includes(q)) : docs;
  list.replaceChildren(
    ...shown.map((d) => {
      const open = h('button', { type: 'button', className: 'doc-open', title: d.title }, h('span', { className: 'd-title' }, d.title || '未命名'), h('span', { className: 'd-meta' }, `${timeText(mtimeOf(d))} · ${d.content.length} 字符`));
      open.addEventListener('click', () => void openDoc(d.id!));
      const del = h('button', { type: 'button', className: 'doc-del', title: '删除', 'aria-label': `删除 ${d.title}` });
      del.innerHTML = icon('trash');
      del.addEventListener('click', () => void removeDoc(d));
      return h('li', { className: d.id === cur.id ? 'active' : '' }, open, del);
    }),
  );
  const empty = $('docEmpty');
  empty.hidden = shown.length > 0;
  empty.textContent = q ? '没有找到' : '还没有保存的文档';
}

async function openDoc(id: number) {
  if (id === cur.id) return closeDrawerIfOverlay();
  await save();
  const d = docs.find((x) => x.id === id);
  if (!d) return;
  loadText(d.content, { id: d.id, ctime: d.ctime, saved: d.content });
  closeDrawerIfOverlay();
}

async function newDoc(text = '') {
  await save();
  loadText(text, { saved: null });
  closeDrawerIfOverlay();
  if (app.dataset.view === 'source') source.view.focus();
  else editor.view.focus();
}

async function removeDoc(d: DocRecord) {
  const ok = await ask({ title: `删除「${d.title || '未命名'}」？`, ok: '删除', danger: true, note: '删除后找不回来。' });
  if (!ok) return;
  await deleteDoc(d.id!);
  if (d.id === cur.id) {
    await refreshDocs();
    const next = docs[0];
    if (next) loadText(next.content, { id: next.id, ctime: next.ctime, saved: next.content });
    else loadText('', { saved: null });
  }
  await refreshDocs();
  toast('已删除');
}

$('docSearch').addEventListener('input', renderDocList);
$('newDoc').addEventListener('click', () => void newDoc());

// ---- 文件 -----------------------------------------------------------------------
type PickerWindow = Window & {
  showOpenFilePicker?: (o?: unknown) => Promise<FileSystemFileHandle[]>;
  showSaveFilePicker?: (o?: unknown) => Promise<FileSystemFileHandle>;
};
const pw = window as PickerWindow;
const mdTypes = [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown', '.mdown', '.mkd'], 'text/plain': ['.txt'] } }];

async function openFile() {
  if (pw.showOpenFilePicker) {
    try {
      const [handle] = await pw.showOpenFilePicker({ types: mdTypes });
      if (!handle) return;
      const file = await handle.getFile();
      await importFile(file, handle);
    } catch (e) {
      if ((e as DOMException)?.name !== 'AbortError') toast('打不开这个文件');
    }
    return;
  }
  $<HTMLInputElement>('fileInput').click();
}

async function importFile(file: File, handle?: FileSystemFileHandle) {
  const text = await file.text();
  await save();
  loadText(text, { saved: null, file: handle, fileName: file.name });
  await save(); // 打开的文件也存一份到本机
  closeDrawerIfOverlay();
  toast(`已打开 ${file.name}`);
}

$<HTMLInputElement>('fileInput').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (f) void importFile(f);
});
$('openFile2').addEventListener('click', () => void openFile());

function fileNameFor(): string {
  if (cur.fileName) return cur.fileName;
  const base = cur.title.replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 60) || 'untitled';
  return `${base}.md`;
}

async function writeHandle(handle: FileSystemFileHandle, text: string) {
  const w = await handle.createWritable();
  await w.write(text);
  await w.close();
}

/** ⌘S：存本机；从文件打开的同时写回文件 */
async function saveFile() {
  const text = currentText();
  await save();
  if (cur.file) {
    try {
      await writeHandle(cur.file, text);
      toast(`已保存到 ${cur.fileName}`);
    } catch (e) {
      if ((e as DOMException)?.name !== 'AbortError') toast('写文件失败：' + ((e as Error).message || e));
    }
    return;
  }
  await saveAs();
}

/** 另存为：能选位置就选，不能就下载 */
async function saveAs() {
  const text = currentText();
  if (pw.showSaveFilePicker) {
    try {
      const handle = await pw.showSaveFilePicker({ suggestedName: fileNameFor(), types: mdTypes });
      await writeHandle(handle, text);
      cur.file = handle;
      cur.fileName = handle.name;
      renderSaveState();
      toast(`已保存到 ${handle.name}`);
    } catch (e) {
      if ((e as DOMException)?.name !== 'AbortError') toast('写文件失败');
    }
    return;
  }
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' })), download: fileNameFor() });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('已下载 ' + fileNameFor());
}

async function copyMarkdown() {
  const text = currentText();
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制 Markdown');
  } catch {
    // 退回老办法
    const ta = h('textarea', { value: text });
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    toast(ok ? '已复制 Markdown' : '复制失败');
  }
}

// 拖文件进来
let dragDepth = 0;
addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  app.classList.add('dragging');
});
addEventListener('dragleave', () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    app.classList.remove('dragging');
  }
});
addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
});
addEventListener('drop', (e) => {
  dragDepth = 0;
  app.classList.remove('dragging');
  const f = e.dataTransfer?.files?.[0];
  if (!f) return;
  e.preventDefault();
  if (/\.(md|markdown|mdown|mkd|txt)$/i.test(f.name) || f.type.startsWith('text/')) void importFile(f);
  else toast('只能打开 Markdown 或纯文本文件');
});

// ---- 视图切换 -----------------------------------------------------------------------
type View = 'visual' | 'split' | 'source';
const wide = matchMedia('(min-width: 900px)');

function setView(v: View, focus = true) {
  if (v === 'split' && !wide.matches) v = 'visual';
  const prev = app.dataset.view as View;
  // 记下光标对应的位置，切过去后放到同样的地方
  let srcOffset: number | null = null;
  let pmPos: number | null = null;
  flush();
  if (prev !== v && inSync()) {
    const map = md.createSourceMap(bound);
    if (prev === 'visual' && v === 'source') srcOffset = map.toOffset(editor.view.state.selection.head, 1);
    if (prev === 'source' && v !== 'source') pmPos = map.fromOffset(source.selection().to, 1);
  }
  applyPendingReset();
  app.dataset.view = v;
  if (prev !== v) lsSet(LS.view, v);
  for (const b of $('viewSeg').querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-checked', String(b.dataset.view === v));
  source.mirror(null, false);
  source.view.requestMeasure();
  if (srcOffset !== null) source.select(srcOffset);
  if (pmPos !== null) {
    try {
      const sel = TextSelection.near(editor.view.state.doc.resolve(Math.min(pmPos, editor.view.state.doc.content.size)));
      editor.view.dispatch(editor.view.state.tr.setSelection(sel).scrollIntoView());
    } catch {
      /* 位置不合法就算了 */
    }
  }
  if (focus) {
    if (v === 'source') source.view.focus();
    else if (prev !== v) editor.view.focus();
  }
  scheduleUi();
}

for (const b of $('viewSeg').querySelectorAll<HTMLButtonElement>('button')) b.addEventListener('click', () => setView(b.dataset.view as View));
wide.addEventListener('change', () => {
  if (!wide.matches && app.dataset.view === 'split') setView('visual', false);
});

// 焦点在两边之间移动时先把另一边的改动同步过来
$('visualPane').addEventListener('focusin', () => {
  if (sourceDirty) parseSource();
});
$('sourcePane').addEventListener('focusin', () => {
  if (visualDirty) serialize();
  applyPendingReset();
});
// 离开可视化编辑区（没开着对话框）：把没法原样表达的那处按源码重新显示，底栏提示随之消失
editor.view.dom.addEventListener('blur', () => {
  setTimeout(() => {
    if (!pendingReset || editor.view.hasFocus() || document.querySelector('dialog[open]')) return;
    if (visualDirty) serialize();
    applyPendingReset();
  }, 0);
});

// 分栏：源码里移动光标时，可视化那边滚到对应位置
function onSourceSelection() {
  scheduleUi();
  if (app.dataset.view !== 'split' || !source.hasFocus() || !inSync()) return;
  const map = md.createSourceMap(bound);
  const pos = map.fromOffset(source.selection().from, 1);
  try {
    const coords = editor.view.coordsAtPos(Math.min(pos, editor.view.state.doc.content.size));
    const pane = $('visualPane');
    const r = pane.getBoundingClientRect();
    if (coords.top < r.top + 40 || coords.bottom > r.bottom - 40) pane.scrollTop += coords.top - r.top - r.height / 3;
  } catch {
    /* 隐藏时算不了坐标 */
  }
}

// ---- 侧栏 -----------------------------------------------------------------------
const pinWide = matchMedia('(min-width: 1100px)');
function setDrawer(open: boolean) {
  app.classList.toggle('drawer-open', open);
  if (pinWide.matches) lsSet(LS.drawer, open ? '1' : '0');
  if (open) void refreshDocs();
}
function closeDrawerIfOverlay() {
  if (!pinWide.matches) setDrawer(false);
}
$('drawerBtn').addEventListener('click', () => setDrawer(!app.classList.contains('drawer-open')));
$('drawerClose').addEventListener('click', () => setDrawer(false));
$('scrim').addEventListener('click', () => setDrawer(false));
for (const t of document.querySelectorAll<HTMLButtonElement>('.tabs [data-tab]')) {
  t.addEventListener('click', () => {
    for (const x of document.querySelectorAll<HTMLButtonElement>('.tabs [data-tab]')) x.setAttribute('aria-selected', String(x === t));
    for (const p of document.querySelectorAll<HTMLElement>('.tabpanel')) p.hidden = p.dataset.panel !== t.dataset.tab;
    if (t.dataset.tab === 'outline') renderOutline();
  });
}

// ---- 大纲 -----------------------------------------------------------------------
interface Heading {
  level: number;
  text: string;
  pos: number;
}
function headings(): Heading[] {
  const out: Heading[] = [];
  editor.view.state.doc.descendants((n, pos) => {
    if (n.type === nodes.heading) out.push({ level: n.attrs.level as number, text: n.textContent || '（空标题）', pos });
    return n.isBlock && !n.isTextblock;
  });
  return out;
}

function renderOutline() {
  const list = $('outline');
  const hs = headings();
  $('outlineEmpty').hidden = hs.length > 0;
  const head = editor.view.state.selection.head;
  let curIdx = -1;
  hs.forEach((x, i) => {
    if (x.pos <= head) curIdx = i;
  });
  const min = Math.min(...hs.map((x) => x.level));
  list.replaceChildren(
    ...hs.map((x, i) => {
      const b = h('button', { type: 'button', title: x.text }, x.text);
      b.style.paddingLeft = `${10 + (x.level - min) * 14}px`;
      b.addEventListener('click', () => jumpTo(x.pos));
      return h('li', { className: i === curIdx ? 'cur' : '' }, b);
    }),
  );
}

function jumpTo(pos: number) {
  flush();
  const view = editor.view;
  const sel = TextSelection.near(view.state.doc.resolve(pos + 1));
  view.dispatch(view.state.tr.setSelection(sel));
  if (app.dataset.view === 'source' && inSync()) {
    source.select(md.createSourceMap(bound).toOffset(pos, 1));
    source.view.focus();
  } else {
    view.focus();
    try {
      const pane = $('visualPane');
      const c = view.coordsAtPos(sel.head);
      pane.scrollTop += c.top - pane.getBoundingClientRect().top - 24;
    } catch {
      /* 忽略 */
    }
  }
  closeDrawerIfOverlay();
}

// ---- 工具栏 -----------------------------------------------------------------------
const ICONS: Record<string, string> = {
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 010 11H11"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 000 11H13"/>',
  bold: '<path d="M7 5h6a3.5 3.5 0 010 7H7zM7 12h7a3.5 3.5 0 010 7H7z"/>',
  italic: '<path d="M10 5h8M6 19h8M14 5l-4 14"/>',
  strike: '<path d="M4 12h16"/><path d="M16.5 7.5C16 5.8 14.3 5 12 5c-2.8 0-4.5 1.3-4.5 3.3 0 1.5 1 2.3 2.6 2.9M8 16.2c.6 1.8 2.2 2.8 4.2 2.8 2.9 0 4.6-1.4 4.6-3.4 0-.8-.2-1.4-.7-1.9"/>',
  code: '<path d="M9 8l-4 4 4 4M15 8l4 4-4 4"/>',
  link: '<path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1"/>',
  bullet: '<circle cx="5" cy="6" r="1.4"/><circle cx="5" cy="12" r="1.4"/><circle cx="5" cy="18" r="1.4"/><path d="M9.5 6H20M9.5 12H20M9.5 18H20"/>',
  ordered: '<path d="M10 6h10M10 12h10M10 18h10"/><path d="M4 4.5l1.5-1v5M3.5 13.5c0-.9.6-1.5 1.5-1.5s1.5.6 1.5 1.3c0 1.2-3 2-3 3.2h3" stroke-width="1.4"/>',
  task: '<path d="M3.5 4.5h5v5h-5zM3.5 14.5h5v5h-5z"/><path d="M4.8 16.8l1.3 1.3 2.6-2.8M11.5 7H20M11.5 17H20"/>',
  outdent: '<path d="M4 5h16M11 10h9M11 14h9M4 19h16M7.5 9l-3 3 3 3"/>',
  indent: '<path d="M4 5h16M11 10h9M11 14h9M4 19h16M4.5 9l3 3-3 3"/>',
  quote: '<path d="M10 7H5v5h4c0 2.5-1.3 4-3.5 4.5M19 7h-5v5h4c0 2.5-1.3 4-3.5 4.5"/>',
  codeblock: '<path d="M3.5 5h17v14h-17z"/><path d="M9.5 10l-2 2 2 2M14.5 10l2 2-2 2"/>',
  table: '<path d="M3.5 5h17v14h-17zM3.5 10h17M3.5 14.5h17M9.5 5v14"/>',
  hr: '<path d="M3 12h18"/><path d="M6 7h12M6 17h12" opacity=".35"/>',
  image: '<path d="M3.5 5h17v14h-17z"/><circle cx="15.5" cy="9.5" r="1.6"/><path d="M3.5 17l5-5 4 4 2-2 6 5"/>',
  mermaid: '<path d="M4 4h6v5H4zM14 15h6v5h-6z"/><path d="M7 9v4a2 2 0 002 2h5"/><path d="M17 9V4" stroke-dasharray="2 2"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
};
const icon = (name: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] ?? ''}</svg>`;

interface Tool {
  id: string;
  title: string;
  key?: string;
  run: () => void;
  active?: (s: EditorState) => boolean;
  enabled?: (s: EditorState) => boolean;
}

const can = (c: Command) => (s: EditorState) => c(s);
const run = (c: Command) => () => void editor.run(c);

const tools: (Tool | '|' | 'block')[] = [
  { id: 'undo', title: '撤销', key: 'Z', run: run(undo), enabled: (s) => undoDepth(s) > 0 },
  { id: 'redo', title: '重做', key: 'Shift+Z', run: run(redo), enabled: (s) => redoDepth(s) > 0 },
  '|',
  'block',
  '|',
  { id: 'bold', title: '粗体', key: 'B', run: run(cmd.toggleStrong), active: (s) => cmd.markActive(s, marks.strong!), enabled: can(cmd.toggleStrong) },
  { id: 'italic', title: '斜体', key: 'I', run: run(cmd.toggleEm), active: (s) => cmd.markActive(s, marks.em!), enabled: can(cmd.toggleEm) },
  { id: 'strike', title: '删除线', key: 'Shift+X', run: run(cmd.toggleStrike), active: (s) => cmd.markActive(s, marks.strikethrough!), enabled: can(cmd.toggleStrike) },
  { id: 'code', title: '行内代码', key: 'E', run: run(cmd.toggleCode), active: (s) => cmd.markActive(s, marks.code!), enabled: can(cmd.toggleCode) },
  { id: 'link', title: '链接', key: 'K', run: () => void editLink(), active: (s) => !!cmd.linkAt(s), enabled: (s) => !s.selection.$from.parent.type.spec.code },
  '|',
  { id: 'bullet', title: '无序列表', key: 'Shift+8', run: run(cmd.toggleList('bullet')), active: (s) => cmd.listKind(s) === 'bullet', enabled: can(cmd.toggleList('bullet')) },
  { id: 'ordered', title: '有序列表', key: 'Shift+7', run: run(cmd.toggleList('ordered')), active: (s) => cmd.listKind(s) === 'ordered', enabled: can(cmd.toggleList('ordered')) },
  { id: 'task', title: '任务列表', key: 'Shift+9', run: run(cmd.toggleList('task')), active: (s) => cmd.listKind(s) === 'task', enabled: can(cmd.toggleList('task')) },
  { id: 'outdent', title: '减少缩进', key: '[', run: run(cmd.liftItem), enabled: can(cmd.liftItem) },
  { id: 'indent', title: '增加缩进', key: ']', run: run(cmd.sinkItem), enabled: can(cmd.sinkItem) },
  '|',
  { id: 'quote', title: '引用', key: 'Shift+B', run: run(cmd.toggleBlockquote), active: cmd.inBlockquote, enabled: can(cmd.toggleBlockquote) },
  { id: 'codeblock', title: '代码块', key: 'Alt+C', run: run(cmd.toggleCodeBlock), active: (s) => cmd.blockKind(s) === 'code', enabled: can(cmd.toggleCodeBlock) },
  { id: 'table', title: '表格', run: run(cmd.insertTable(3, 3)), enabled: can(cmd.insertTable(3, 3)) },
  { id: 'hr', title: '分隔线', run: run(cmd.insertRule), enabled: can(cmd.insertRule) },
  { id: 'image', title: '图片', run: () => void editImage(), enabled: can(cmd.insertImage('x', '')) },
  { id: 'mermaid', title: 'Mermaid 图表', run: run(cmd.insertMermaid(MERMAID_SAMPLE)), enabled: can(cmd.insertMermaid()) },
];

const toolButtons = new Map<string, HTMLButtonElement>();
const blockSelect = h('select', { className: 'tb-select', title: '段落格式', 'aria-label': '段落格式' });
blockSelect.append(
  new Option('', ''),
  new Option('正文', 'p'),
  ...[1, 2, 3, 4, 5, 6].map((i) => new Option(`标题 ${i}`, `h${i}`)),
  new Option('代码块', 'code'),
);
blockSelect.options[0]!.hidden = true;
blockSelect.addEventListener('change', () => {
  if (blockSelect.value) editor.run(cmd.setBlock(blockSelect.value));
});

{
  const bar = $('toolbar');
  for (const t of tools) {
    if (t === '|') bar.append(h('span', { className: 'tb-sep' }));
    else if (t === 'block') bar.append(blockSelect);
    else {
      const b = h('button', { type: 'button', className: 'tb', title: t.key ? `${t.title}（${MOD}${t.key}）` : t.title, 'aria-label': t.title });
      b.innerHTML = icon(t.id);
      // 按下不抢焦点：手机上点按钮不会收起键盘、选区也不丢
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', t.run);
      toolButtons.set(t.id, b);
      bar.append(b);
    }
  }
}

// ---- 上下文条：链接、表格、图片 ------------------------------------------------------
const ctxbar = $('ctxbar');
let ctxKey = '';
function renderCtxbar() {
  const s = editor.view.state;
  const visible = app.dataset.view !== 'source';
  const link = visible ? cmd.linkAt(s) : null;
  const img = visible && s.selection instanceof NodeSelection && s.selection.node.type === nodes.image ? s.selection.node : null;
  const table = visible && isInTable(s);
  const key = link ? `l:${link.href}` : img ? `i:${img.attrs.src}` : table ? `t:${cmd.currentAlign(s)}` : '';
  if (key === ctxKey && ctxbar.firstChild) return;
  ctxKey = key;
  // 这一栏常驻（空的时候显示提示），高度固定，不会因为光标进出链接、表格让正文上下跳
  if (!key) return ctxbar.replaceChildren(h('span', { className: 'ctx-hint' }, '光标放在链接、表格或图片上时，这里会出现对应的操作'));
  const btn = (label: string, fn: () => void, cls = 'btn') => {
    const b = h('button', { type: 'button', className: cls }, label);
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', fn);
    return b;
  };
  if (link) {
    const a = h('a', { href: link.href, target: '_blank', rel: 'noopener noreferrer', title: link.href }, link.href || '（空地址）');
    ctxbar.replaceChildren(h('span', { className: 'label' }, '链接'), a, btn('编辑', () => void editLink()), btn('移除', () => void editor.run(cmd.removeLink), 'btn danger'));
  } else if (img) {
    ctxbar.replaceChildren(h('span', { className: 'label' }, '图片'), h('span', {}, String(img.attrs.src).slice(0, 60)), btn('编辑', () => void editImage()));
  } else if (table) {
    const align = h('select', { title: '这一列的对齐' });
    align.append(new Option('左对齐', 'left'), new Option('居中', 'center'), new Option('右对齐', 'right'), new Option('默认', ''));
    align.value = cmd.currentAlign(s) ?? '';
    align.addEventListener('change', () => editor.run(cmd.setColumnAlign((align.value || null) as cmd.Align)));
    const tc = cmd.tableCommands;
    ctxbar.replaceChildren(
      h('span', { className: 'label' }, '表格'),
      btn('+ 行', () => void editor.run(tc.addRowAfter)),
      btn('− 行', () => void editor.run(tc.deleteRow)),
      btn('+ 列', () => void editor.run(tc.addColumnAfter)),
      btn('− 列', () => void editor.run(tc.deleteColumn)),
      align,
      btn('删除表格', () => void editor.run(tc.deleteTable), 'btn danger'),
    );
  }
}

// ---- 对话框 -----------------------------------------------------------------------
interface AskField {
  name: string;
  label: string;
  value?: string;
  placeholder?: string;
  type?: string;
}
interface AskOptions {
  title: string;
  fields?: AskField[];
  ok?: string;
  danger?: boolean;
  extra?: string;
  note?: string;
}
/** 简单的表单对话框：确定 → 字段值；附加按钮 → 'extra'；取消 → null */
function ask(o: AskOptions): Promise<Record<string, string> | 'extra' | null> {
  const dlg = $<HTMLDialogElement>('formDlg');
  const form = $<HTMLFormElement>('formDlgForm');
  $('formTitle').textContent = o.title;
  const fields = $('formFields');
  const inputs = (o.fields ?? []).map((f) => h('input', { name: f.name, value: f.value ?? '', placeholder: f.placeholder ?? '', type: f.type ?? 'text', autocomplete: 'off', spellcheck: false }));
  fields.replaceChildren(...(o.note ? [h('p', { className: 'muted' }, o.note)] : []), ...(o.fields ?? []).map((f, i) => h('label', {}, f.label, inputs[i]!)));
  const okBtn = $<HTMLButtonElement>('formOk');
  okBtn.textContent = o.ok ?? '确定';
  okBtn.className = o.danger ? 'btn primary danger-fill' : 'btn primary';
  if (o.danger) okBtn.style.background = 'var(--danger)';
  else okBtn.style.background = '';
  const extra = $<HTMLButtonElement>('formExtra');
  extra.hidden = !o.extra;
  extra.textContent = o.extra ?? '';
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: Record<string, string> | 'extra' | null) => {
      if (done) return;
      done = true;
      form.removeEventListener('submit', onSubmit);
      extra.onclick = null;
      $('formCancel').onclick = null;
      dlg.removeEventListener('close', onClose);
      if (dlg.open) dlg.close();
      resolve(v);
    };
    const onSubmit = (e: Event) => {
      e.preventDefault();
      finish(Object.fromEntries(inputs.map((i) => [i.name, i.value])));
    };
    const onClose = () => finish(null);
    form.addEventListener('submit', onSubmit);
    dlg.addEventListener('close', onClose);
    extra.onclick = () => finish('extra');
    $('formCancel').onclick = () => finish(null);
    dlg.showModal();
    (inputs[0] ?? okBtn).focus();
    inputs[0]?.select();
  });
}

async function editLink() {
  if (app.dataset.view === 'source') return;
  const s = editor.view.state;
  const link = cmd.linkAt(s);
  const needText = !link && s.selection.empty;
  const fields: AskField[] = [{ name: 'href', label: '链接地址', value: link?.href ?? '', placeholder: 'https://', type: 'url' }];
  if (needText) fields.push({ name: 'text', label: '显示的文字', placeholder: '不填就显示地址' });
  const r = await ask({ title: link ? '编辑链接' : '插入链接', fields, extra: link ? '移除链接' : undefined });
  if (r === 'extra') editor.run(cmd.removeLink);
  else if (r) {
    const href = r.href!.trim();
    if (href) editor.run(cmd.setLink(href, r.text?.trim()));
    else if (link) editor.run(cmd.removeLink);
  } else editor.view.focus();
}

async function editImage() {
  const s = editor.view.state;
  const sel = s.selection instanceof NodeSelection && s.selection.node.type === nodes.image ? s.selection : null;
  const r = await ask({
    title: sel ? '编辑图片' : '插入图片',
    fields: [
      { name: 'src', label: '图片地址', value: (sel?.node.attrs.src as string) ?? '', placeholder: 'https://…/a.png', type: 'url' },
      { name: 'alt', label: '说明文字（图片显示不了时显示）', value: (sel?.node.attrs.alt as string) ?? '' },
    ],
  });
  if (!r || r === 'extra' || !r.src?.trim()) return void editor.view.focus();
  if (sel) {
    const pos = sel.from;
    editor.view.dispatch(editor.view.state.tr.setNodeMarkup(pos, undefined, { ...sel.node.attrs, src: r.src.trim(), alt: r.alt ?? '' }));
    editor.view.focus();
  } else editor.run(cmd.insertImage(r.src.trim(), r.alt ?? ''));
}

function addFrontmatter() {
  if (app.dataset.view === 'source') setView('visual');
  const s = editor.view.state;
  const first = s.doc.firstChild;
  if (first?.type === nodes.frontmatter) {
    editor.view.dispatch(s.tr.setSelection(NodeSelection.create(s.doc, 0)).scrollIntoView());
    toast('已经有文档属性了，在最上面');
    return;
  }
  const node = nodes.frontmatter!.create({ value: `title: ${cur.title === '未命名' ? '' : cur.title}`, format: 'yaml' });
  editor.view.dispatch(s.tr.insert(0, node).scrollIntoView());
  $('visualPane').scrollTop = 0;
  requestAnimationFrame(() => editor.view.dom.querySelector<HTMLTextAreaElement>('.fm-text')?.focus());
}

// 改动对比
function openDiff() {
  const text = currentText();
  const lines = lineDiff(baseline, text);
  const st = diffStats(lines);
  $('diffStats').textContent = st.added || st.removed ? `+${st.added} −${st.removed} 行` : '';
  $('diffNote').textContent = '和打开这篇文档时（或上次“设为基准”时）相比。可视化编辑只会改动你动过的地方，其他写法原样保留。';
  renderDiff($('diffBody'), lines);
  $<HTMLDialogElement>('diffDlg').showModal();
}
$('diffClose').addEventListener('click', () => $<HTMLDialogElement>('diffDlg').close());
$('diffRebase').addEventListener('click', () => {
  baseline = currentText();
  $<HTMLDialogElement>('diffDlg').close();
  scheduleUi();
  toast('已把现在的内容设为比较基准');
});
$('diffBtn').addEventListener('click', openDiff);

// 帮助
function openHelp() {
  const row = (k: string, d: string) => `<tr><td>${k}</td><td>${d}</td></tr>`;
  const kb = (s: string) => s.split(' ').map((x) => `<kbd>${x.replace('Mod', isMac ? '⌘' : 'Ctrl')}</kbd>`).join(' ');
  $('helpBody').innerHTML = `
<h4>三种视图</h4>
<p>“编辑”像写文档一样直接改；“源码”直接改 Markdown；宽屏上“分栏”两边一起看，左边改了右边会闪一下，告诉你源码里只动了哪几个字。</p>
<p>原有的写法都会保留：列表用 * 还是 -、空几行、引用式链接、&amp;copy; 这类实体，只要你没改那一处，源码就一字不变。底部“改动”可以看相对打开时改了哪些行。</p>
<h4>边打边排版</h4>
<table>
${row('<kbd>#</kbd> 加空格', '标题（## 二级，依此类推）')}
${row('<kbd>-</kbd> 或 <kbd>*</kbd> 加空格', '无序列表；<kbd>1.</kbd> 加空格是有序列表')}
${row('列表里 <kbd>[ ]</kbd> 加空格', '任务项')}
${row('<kbd>&gt;</kbd> 加空格', '引用')}
${row('<kbd>```js</kbd> 加回车', '代码块；<kbd>```mermaid</kbd> 是图表')}
${row('<kbd>---</kbd> 加空格', '分隔线')}
${row('<kbd>**粗体**</kbd> <kbd>*斜体*</kbd> <kbd>`代码`</kbd> <kbd>~~删除~~</kbd>', '打完后面的符号就生效')}
</table>
<h4>快捷键</h4>
<table>
${row(kb('Mod B') + ' ' + kb('Mod I') + ' ' + kb('Mod E'), '粗体、斜体、行内代码')}
${row(kb('Mod K'), '链接；按住 ' + kb('Mod') + ' 点链接可以打开它')}
${row(kb('Mod Alt 1') + '…' + kb('6') + '，' + kb('Mod Alt 0'), '标题 1–6，正文')}
${row(kb('Mod Shift 8') + ' ' + kb('7') + ' ' + kb('9'), '无序、有序、任务列表')}
${row(kb('Tab') + ' ' + kb('Shift Tab'), '列表缩进；表格里跳格')}
${row(kb('Shift Enter'), '段内换行')}
${row(kb('Mod S'), '保存（从文件打开的会写回文件）')}
${row(kb('Mod Shift S'), '另存为 / 下载 .md')}
${row(kb('Mod Z') + ' ' + kb('Mod Shift Z'), '撤销、重做')}
</table>
<h4>Mermaid 图表</h4>
<p>点图表上的“编辑”或双击图表改代码，改的同时会实时预览。鼠标放在节点或连线上会高亮相连的部分（手机上轻点）；按住 ${kb('Mod')} 滚轮或双指捏合缩放，拖动平移。</p>
<h4>保存</h4>
<p>文档自动保存在这个浏览器里，侧栏“文档”可以切换和删除。清浏览器数据会丢，重要的内容记得另存为 .md。</p>`;
  $<HTMLDialogElement>('helpDlg').showModal();
}
$('helpClose').addEventListener('click', () => $<HTMLDialogElement>('helpDlg').close());

// ---- 更多菜单 -----------------------------------------------------------------------
const menu = $('moreMenu');
const moreBtn = $('moreBtn');
function setMenu(open: boolean) {
  menu.hidden = !open;
  moreBtn.setAttribute('aria-expanded', String(open));
  if (open) menu.querySelector<HTMLButtonElement>('button')?.focus();
}
moreBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  setMenu(Boolean(menu.hidden));
});
document.addEventListener('click', (e) => {
  if (!menu.hidden && !menu.contains(e.target as Node)) setMenu(false);
});
for (const k of menu.querySelectorAll<HTMLElement>('kbd[data-k]')) k.textContent = MOD + k.dataset.k!;
const actions: Record<string, () => void> = {
  new: () => void newDoc(),
  open: () => void openFile(),
  saveFile: () => void saveFile(),
  saveAs: () => void saveAs(),
  copy: () => void copyMarkdown(),
  diff: openDiff,
  frontmatter: addFrontmatter,
  help: openHelp,
};
// 内容宽度（普通 / 宽 / 全宽）：点了不关菜单，马上能看到效果
type PageWidth = 'normal' | 'wide' | 'full';
const widthSeg = $('widthSeg');
function setPageWidth(wd: PageWidth, persist = true) {
  app.dataset.width = wd;
  for (const b of widthSeg.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-checked', String(b.dataset.width === wd));
  if (persist) lsSet(LS.width, wd);
}
widthSeg.addEventListener('click', (e) => {
  const b = (e.target as Element).closest<HTMLButtonElement>('button[data-width]');
  if (b) setPageWidth(b.dataset.width as PageWidth);
});
{
  const saved = lsGet(LS.width);
  setPageWidth(saved === 'wide' || saved === 'full' ? saved : 'normal', false);
}

menu.addEventListener('click', (e) => {
  const b = (e.target as Element).closest<HTMLButtonElement>('button[data-act]');
  if (!b) return;
  setMenu(false);
  actions[b.dataset.act!]?.();
});

// 全局快捷键
addEventListener('keydown', (e) => {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (e.key === 'Escape') {
    if (!menu.hidden) {
      setMenu(false);
      moreBtn.focus();
    } else if (app.classList.contains('drawer-open') && !pinWide.matches) setDrawer(false);
    return;
  }
  if (!mod || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 's') {
    e.preventDefault();
    if (e.shiftKey) void saveAs();
    else void saveFile();
  } else if (k === 'o' && !e.shiftKey) {
    e.preventDefault();
    void openFile();
  }
});

// ---- 底栏和其他随状态变化的界面 ------------------------------------------------------
const lastEditEl = $('lastEdit');
function showLastEdit(changes: SourceChange[], before: string) {
  if (!changes.length) return;
  let removed = 0;
  let added = 0;
  for (const c of changes) {
    removed += c.to - c.from;
    added += c.insert.length;
  }
  const where = changes.length === 1 ? `第 ${lineOf(before, changes[0]!.from)} 行` : `${changes.length} 处`;
  lastEditEl.textContent = `源码改了${where}：+${added} −${removed} 字符`;
  lastEditEl.classList.add('fresh');
  setTimeout(() => lastEditEl.classList.remove('fresh'), 1600);
}
function lineOf(text: string, offset: number) {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

let uiQueued = false;
function scheduleUi() {
  if (uiQueued) return;
  uiQueued = true;
  requestAnimationFrame(() => {
    uiQueued = false;
    renderUi();
  });
}

let lastWordDoc: unknown = null;
let lastDiffKey = '';
function renderUi() {
  const s = editor.view.state;
  const visualShown = app.dataset.view !== 'source';
  // 工具栏
  if (visualShown) {
    for (const t of tools) {
      if (typeof t === 'string') continue;
      const b = toolButtons.get(t.id)!;
      b.disabled = t.enabled ? !t.enabled(s) : false;
      if (t.active) b.setAttribute('aria-pressed', String(t.active(s)));
    }
    const kind = cmd.blockKind(s);
    blockSelect.value = kind;
    blockSelect.disabled = kind === '' && !s.selection.$from.parent.isTextblock;
  }
  renderCtxbar();
  // 光标位置
  const pos = $('caretPos');
  if (!visualShown || source.hasFocus()) {
    const r = source.selection();
    const lc = source.lineCol(r.to);
    pos.textContent = `行 ${lc.line}，列 ${lc.col}`;
  } else if (inSync()) {
    const off = md.createSourceMap(bound).toOffset(s.selection.head, 1);
    pos.textContent = `源码第 ${source.lineCol(off).line} 行`;
  }
  // 字数
  if (lastWordDoc !== s.doc) {
    lastWordDoc = s.doc;
    $('wordCount').textContent = `${countWords(s.doc.textBetween(0, s.doc.content.size, '\n', ' '))} 字`;
  }
  // 改动行数
  if (!visualDirty && !sourceDirty) {
    const key = `${baseline.length}:${sourceText.length}:${sourceText === baseline}`;
    if (key !== lastDiffKey || sourceText !== baseline) {
      lastDiffKey = key;
      const diffBtn = $('diffBtn');
      if (sourceText === baseline) diffBtn.textContent = '没有改动';
      else if (sourceText.length + baseline.length < 400_000) {
        const st = diffStats(lineDiff(baseline, sourceText));
        diffBtn.textContent = `改动 +${st.added} −${st.removed} 行`;
      } else diffBtn.textContent = '查看改动';
    }
  }
  // 分栏：把可视化里的光标位置标到源码里
  if (app.dataset.view === 'split' && editor.view.hasFocus() && inSync()) {
    const map = md.createSourceMap(bound);
    const { from, to } = s.selection;
    let a = map.toOffset(from, 1);
    let b = map.toOffset(to, -1);
    if (b < a) [a, b] = [b, a];
    source.mirror({ from: a, to: b }, true);
  }
  // 编辑区失去焦点：不忠实的写回按源码重整
  if (pendingReset && !editor.view.hasFocus()) applyPendingReset();
  if (!$('outline').closest<HTMLElement>('.tabpanel')!.hidden && app.classList.contains('drawer-open')) renderOutline();
  updateTitle();
  renderSaveState();
}

function countWords(text: string): number {
  const cjk = text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g)?.length ?? 0;
  const latin = text.replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g, ' ').match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu)?.length ?? 0;
  return cjk + latin;
}

// ---- 底栏里的提示 ----------------------------------------------------------------------
const banner = $('banner');
function showBanner(msg: string, detail = msg) {
  banner.textContent = msg;
  banner.title = detail;
  banner.hidden = false;
}
function hideBanner() {
  banner.hidden = true;
}

// ---- 启动 -----------------------------------------------------------------------
async function start() {
  const savedView = lsGet(LS.view) as View | null;
  setView(savedView === 'split' || savedView === 'source' || savedView === 'visual' ? savedView : wide.matches ? 'split' : 'visual', false);
  if (pinWide.matches && lsGet(LS.drawer) !== '0') app.classList.add('drawer-open');
  await refreshDocs();
  const lastId = Number(lsGet(LS.last));
  const last = docs.find((d) => d.id === lastId) ?? (lsGet(LS.last) === null ? undefined : docs[0]);
  if (last) loadText(last.content, { id: last.id, ctime: last.ctime, saved: last.content });
  else if (docs.length) loadText(docs[0]!.content, { id: docs[0]!.id, ctime: docs[0]!.ctime, saved: docs[0]!.content });
  else loadText(WELCOME, { saved: null, scratch: true });
}
void start();

// 测试和调试用（只读为主）
Object.assign(window, {
  __md: {
    md,
    editor,
    source,
    text: () => currentText(),
    bound: () => bound,
    baseline: () => baseline,
    flush,
    save,
    current: () => cur,
  },
});
