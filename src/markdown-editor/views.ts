// 节点视图：任务复选框、Mermaid 图表、front matter、代码块语言、原始 HTML。
// 规矩（库的要求）：视图只通过事务改文档，不直接改 DOM 里的状态。
import type { Node as PMNode } from 'prosemirror-model';
import { NodeSelection } from 'prosemirror-state';
import type { EditorView, NodeView, NodeViewConstructor } from 'prosemirror-view';
import { createPeleDiagram, pngBlob, svgBlob } from '../shared/pele-diagram';
import { nodes } from './markdown';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

function button(label: string, title?: string, cls = 'vbtn'): HTMLButtonElement {
  const b = el('button', cls, label);
  b.type = 'button';
  if (title) b.title = title;
  return b;
}

function download(blob: Blob, name: string) {
  const a = el('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** 让节点自己的按钮能选中整个节点（方便删除） */
function selectNode(view: EditorView, getPos: () => number | undefined) {
  const pos = getPos();
  if (pos === undefined) return;
  view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
  view.focus();
}

function deleteNode(view: EditorView, getPos: () => number | undefined, node: PMNode) {
  const pos = getPos();
  if (pos === undefined) return;
  view.dispatch(view.state.tr.delete(pos, pos + node.nodeSize).scrollIntoView());
  view.focus();
}

/**
 * 节点 spec 带 draggable 时 ProseMirror 会给整个节点视图设 draggable=true，
 * 结果在图表上拖动画布、在文本框里拖选文字都会变成浏览器原生拖拽。这里把它锁成 false。
 */
function noNativeDrag(dom: HTMLElement) {
  Object.defineProperty(dom, 'draggable', { configurable: true, get: () => false, set: () => {} });
  dom.addEventListener('dragstart', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
}

/** 文本框随内容长高 */
function autoGrow(area: HTMLTextAreaElement) {
  area.style.height = 'auto';
  area.style.height = area.scrollHeight + 2 + 'px';
}

// ---- 任务列表 -------------------------------------------------------------------
/** list_item：checked 不是 null 时显示复选框，点一下只改源码里的一个字符（[ ] ↔ [x]） */
export const taskItemView: NodeViewConstructor = (initial, view, getPos) => {
  let node = initial;
  let box: HTMLInputElement | null = null;
  const dom = el('li');
  const contentDOM = el('div', 'li-content');
  dom.append(contentDOM);

  function sync(n: PMNode) {
    const checked = n.attrs.checked as boolean | null;
    dom.classList.toggle('task', checked !== null);
    dom.classList.toggle('done', checked === true);
    if (checked === null) {
      box?.remove();
      box = null;
      return;
    }
    if (!box) {
      box = el('input');
      box.type = 'checkbox';
      box.contentEditable = 'false';
      box.setAttribute('aria-label', '完成');
      // 用 change 不用 click：取消 click 会让浏览器在文档更新后把勾选状态改回去
      box.addEventListener('change', () => {
        const pos = getPos();
        if (pos === undefined || !box) return;
        view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: box.checked }));
      });
      dom.prepend(box);
    }
    box.checked = checked;
  }
  sync(node);
  return {
    dom,
    contentDOM,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      sync(next);
      return true;
    },
    stopEvent: (e) => e.target === box,
    ignoreMutation: (m) => m.type !== 'selection' && (m.target === box || m.target === dom),
  };
};

// ---- Mermaid -------------------------------------------------------------------
const MERMAID_RENDER_MS = 250;

/** 全屏看图：盖住整个窗口（浏览器支持时进真正的全屏），普通滚轮就能缩放。Esc 或「关闭」退出。 */
function openMermaidViewer(code: string, returnFocus: HTMLElement) {
  const overlay = el('div', 'mmd-full');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Mermaid 图表全屏查看');
  overlay.tabIndex = -1;
  const bar = el('div', 'mmd-bar');
  const resetBtn = button('复位', '回到默认缩放');
  const svgBtn = button('SVG', '下载 SVG');
  const pngBtn = button('PNG', '下载 PNG');
  const closeBtn = button('关闭', '退出全屏（Esc）', 'vbtn primary');
  bar.append(el('span', 'mmd-label', 'Mermaid 图表'), el('span', 'mmd-full-hint', '滚轮或双指缩放，拖动平移'), el('span', 'grow'), resetBtn, svgBtn, pngBtn, closeBtn);
  const stage = el('div', 'mmd-stage mmd-full-stage');
  noNativeDrag(stage);
  overlay.append(bar, stage);
  document.body.append(overlay);

  const diagram = createPeleDiagram(stage, { wheel: 'zoom' });
  try {
    diagram.render(code);
  } catch {
    /* 出错时图表区留空；行内那个视图已经显示了错误 */
  }

  let closed = false;
  let wentFullscreen = false;
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    if (document.fullscreenElement === overlay) void document.exitFullscreen?.().catch(() => {});
    diagram.destroy();
    overlay.remove();
    returnFocus.focus({ preventScroll: true });
  }
  function onKey(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  }
  // 用浏览器的方式（Esc / 系统手势）退出全屏时，一起关掉
  function onFullscreenChange() {
    if (document.fullscreenElement === overlay) wentFullscreen = true;
    else if (wentFullscreen) close();
  }
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  resetBtn.addEventListener('click', () => diagram.resetView());
  svgBtn.addEventListener('click', () => {
    if (diagram.result) download(svgBlob(diagram.result), 'diagram.svg');
  });
  pngBtn.addEventListener('click', async () => {
    if (diagram.result) download(await pngBlob(diagram.result), 'diagram.png');
  });
  closeBtn.addEventListener('click', close);
  overlay.focus({ preventScroll: true });
  try {
    void overlay.requestFullscreen?.()?.catch(() => {});
  } catch {
    /* 不支持就只盖住窗口 */
  }
  return { close, overlay };
}

/** mermaid 节点：用共用的 pele 组件渲染（悬停 / 轻点高亮，Ctrl+滚轮缩放），可编辑代码并实时预览 */
export const mermaidView: NodeViewConstructor = (initial, view, getPos) => {
  let node = initial;
  let editing = false;
  let timer = 0;

  const dom = el('div', 'mmd');
  dom.contentEditable = 'false';
  noNativeDrag(dom);
  const bar = el('div', 'mmd-bar');
  const label = el('span', 'mmd-label', 'Mermaid 图表');
  label.title = '点这里选中整个图表（可按删除键删掉）';
  const editBtn = button('编辑', '编辑图表代码');
  const fullBtn = button('全屏', '放大到全屏查看');
  const resetBtn = button('复位', '回到默认缩放');
  const svgBtn = button('SVG', '下载 SVG');
  const pngBtn = button('PNG', '下载 PNG');
  const delBtn = button('删除', '删除这个图表', 'vbtn danger');
  const spacer = el('span', 'grow');
  bar.append(label, spacer, editBtn, fullBtn, resetBtn, svgBtn, pngBtn, delBtn);

  const stage = el('div', 'mmd-stage');
  const error = el('pre', 'mmd-error');
  error.hidden = true;
  const hint = el('div', 'mmd-hint', 'Ctrl/⌘ + 滚轮或双指缩放，拖动平移');

  const editor = el('div', 'mmd-editor');
  editor.hidden = true;
  const area = el('textarea');
  area.spellcheck = false;
  area.setAttribute('aria-label', 'Mermaid 代码');
  const actions = el('div', 'mmd-actions');
  const tip = el('span', 'mmd-tip', 'Ctrl/⌘ + Enter 完成，Esc 取消');
  const doneBtn = button('完成', undefined, 'vbtn primary');
  const cancelBtn = button('取消');
  actions.append(tip, el('span', 'grow'), cancelBtn, doneBtn);
  editor.append(area, actions);
  dom.append(bar, stage, error, hint, editor);

  const diagram = createPeleDiagram(stage, { wheel: 'ctrl', onError: showError });

  function showError(err: unknown) {
    error.hidden = false;
    error.textContent = String((err as Error)?.message ?? err);
  }
  function render(code: string) {
    try {
      diagram.render(code);
      if (diagram.error) showError(diagram.error);
      else error.hidden = true;
    } catch (err) {
      showError(err);
    }
    const empty = !code.trim();
    dom.classList.toggle('empty', empty);
    if (empty) {
      error.hidden = false;
      error.textContent = '空图表：点「编辑」写 Mermaid 代码';
    }
  }

  function open() {
    if (editing) return;
    editing = true;
    dom.classList.add('editing');
    editor.hidden = false;
    area.value = node.attrs.code as string;
    autoGrow(area);
    area.focus();
  }
  function close(commit: boolean) {
    if (!editing) return;
    editing = false;
    clearTimeout(timer);
    dom.classList.remove('editing');
    editor.hidden = true;
    const code = area.value;
    const pos = getPos();
    if (commit && pos !== undefined && code !== node.attrs.code) {
      view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, code }));
    } else {
      render(node.attrs.code as string);
    }
    view.focus();
  }

  editBtn.addEventListener('click', open);
  fullBtn.addEventListener('click', () => openMermaidViewer(editing ? area.value : (node.attrs.code as string), fullBtn));
  resetBtn.addEventListener('click', () => diagram.resetView());
  svgBtn.addEventListener('click', () => {
    if (diagram.result) download(svgBlob(diagram.result), 'diagram.svg');
  });
  pngBtn.addEventListener('click', async () => {
    if (diagram.result) download(await pngBlob(diagram.result), 'diagram.png');
  });
  delBtn.addEventListener('click', () => deleteNode(view, getPos, node));
  label.addEventListener('mousedown', (e) => {
    e.preventDefault();
    selectNode(view, getPos);
  });
  stage.addEventListener('dblclick', open);
  doneBtn.addEventListener('click', () => close(true));
  cancelBtn.addEventListener('click', () => close(false));
  area.addEventListener('input', () => {
    autoGrow(area);
    clearTimeout(timer);
    timer = window.setTimeout(() => render(area.value), MERMAID_RENDER_MS);
  });
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close(false);
    else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) close(true);
    else return;
    e.preventDefault();
  });
  // 编辑时点到别处：保存（不丢改动）
  editor.addEventListener('focusout', (e) => {
    if (editing && !dom.contains(e.relatedTarget as Node | null)) close(true);
  });

  render(node.attrs.code as string);
  // 新插入的空图表直接打开编辑框
  if (!(node.attrs.code as string).trim()) queueMicrotask(open);

  const nv: NodeView = {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      if (!editing) render(node.attrs.code as string);
      return true;
    },
    selectNode: () => dom.classList.add('selected'),
    deselectNode: () => dom.classList.remove('selected'),
    // 图表区和按钮自己处理事件（拖动、缩放、悬停），不要让编辑器把它们当成选择
    stopEvent: (e) => dom.contains(e.target as Node),
    ignoreMutation: () => true,
    destroy() {
      clearTimeout(timer);
      diagram.destroy();
    },
  };
  return nv;
};

// ---- front matter ---------------------------------------------------------------
/** 文档开头的元数据：直接在文本框里改（库只认 value 这段文本，注释和格式原样保留） */
export function frontmatterView(formats: readonly string[]): NodeViewConstructor {
  return (initial, view, getPos) => {
    let node = initial;
    const dom = el('div', 'fm');
    dom.contentEditable = 'false';
    noNativeDrag(dom);
    const bar = el('div', 'fm-bar');
    const label = el('span', 'fm-label', '文档属性');
    const format = el('select');
    format.title = '格式（决定上下的分隔线）';
    for (const f of formats) format.append(new Option(f.toUpperCase(), f));
    const del = button('删除', '删除文档属性', 'vbtn danger');
    bar.append(label, format, el('span', 'grow'), del);
    const area = el('textarea', 'fm-text');
    area.spellcheck = false;
    area.rows = 1;
    area.setAttribute('aria-label', '文档属性');
    dom.append(bar, area);

    const set = (attrs: Record<string, unknown>) => {
      const pos = getPos();
      if (pos === undefined) return;
      view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs }));
    };
    area.addEventListener('input', () => {
      autoGrow(area);
      set({ value: area.value });
    });
    area.addEventListener('keydown', (e) => {
      // Esc / Ctrl+Enter 回到正文
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) {
        e.preventDefault();
        view.focus();
      }
    });
    format.addEventListener('change', () => set({ format: format.value }));
    del.addEventListener('click', () => deleteNode(view, getPos, node));
    label.addEventListener('mousedown', (e) => {
      e.preventDefault();
      selectNode(view, getPos);
    });

    function sync() {
      format.value = node.attrs.format as string;
      if (area.value !== node.attrs.value) {
        area.value = node.attrs.value as string;
        autoGrow(area);
      }
    }
    sync();
    requestAnimationFrame(() => autoGrow(area));

    return {
      dom,
      update(next) {
        if (next.type !== node.type) return false;
        node = next;
        sync();
        return true;
      },
      selectNode: () => dom.classList.add('selected'),
      deselectNode: () => dom.classList.remove('selected'),
      stopEvent: (e) => dom.contains(e.target as Node),
      ignoreMutation: () => true,
    };
  };
}

// ---- 代码块 -----------------------------------------------------------------------
/** 代码块：顶上可以改语言。语言改成 mermaid 时换成图表节点。 */
export const codeBlockView: NodeViewConstructor = (initial, view, getPos) => {
  let node = initial;
  const dom = el('div', 'cb');
  const bar = el('div', 'cb-bar');
  bar.contentEditable = 'false';
  const lang = el('input', 'cb-lang');
  lang.placeholder = '语言';
  lang.setAttribute('aria-label', '代码语言');
  lang.spellcheck = false;
  const copy = button('复制', '复制代码');
  bar.append(lang, el('span', 'grow'), copy);
  const pre = el('pre');
  const contentDOM = el('code');
  pre.append(contentDOM);
  dom.append(bar, pre);

  function sync() {
    const indented = node.attrs.style === 'indented';
    lang.hidden = indented;
    if (document.activeElement !== lang) lang.value = node.attrs.info as string;
  }
  sync();

  function commitLang() {
    const pos = getPos();
    const info = lang.value.trim();
    if (pos === undefined || info === node.attrs.info) return;
    const tr = view.state.tr;
    if (info.split(/\s/)[0]!.toLowerCase() === 'mermaid') {
      tr.replaceWith(pos, pos + node.nodeSize, nodes.mermaid!.create({ code: node.textContent }));
    } else {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, info });
    }
    view.dispatch(tr);
  }
  lang.addEventListener('change', commitLang);
  lang.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      if (e.key === 'Escape') lang.value = node.attrs.info as string;
      else commitLang();
      view.focus();
    }
  });
  copy.addEventListener('click', () => {
    void navigator.clipboard?.writeText(node.textContent).then(() => {
      copy.textContent = '已复制';
      setTimeout(() => (copy.textContent = '复制'), 1200);
    });
  });

  return {
    dom,
    contentDOM,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      sync();
      return true;
    },
    stopEvent: (e) => bar.contains(e.target as Node),
    ignoreMutation: (m) => m.type !== 'selection' && !contentDOM.contains(m.target),
  };
};

// ---- 原始 HTML、链接定义 ---------------------------------------------------------------
function chip(tag: 'div' | 'span', cls: string, labelText: string, text: string): HTMLElement {
  const e = el(tag, 'raw ' + cls);
  e.contentEditable = 'false';
  e.append(el('span', 'raw-label', labelText), el('code', undefined, text));
  return e;
}

/** 没有可视样子的节点显示成灰色小块，能看见、能选中、能删除（内容不会当 HTML 插进页面） */
export const rawViews: Record<string, NodeViewConstructor> = {
  html_block: (n) => ({ dom: chip('div', 'raw-block', 'HTML', n.attrs.value as string) }),
  html_inline: (n) => ({ dom: chip('span', 'raw-inline', 'HTML', n.attrs.value as string) }),
  definition: (n) => {
    const { label, identifier, url, title } = n.attrs as Record<string, string | null>;
    return { dom: chip('div', 'raw-block', '链接定义', `[${label || identifier}]: ${url}${title ? ` "${title}"` : ''}`) };
  },
  footnote_reference: (n) => {
    const s = el('sup', 'fn-ref', `[${(n.attrs.label as string) || (n.attrs.identifier as string)}]`);
    s.contentEditable = 'false';
    return { dom: s };
  },
};
