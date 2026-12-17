// Mermaid Playground（mermaid.html）的页面逻辑。
// 渲染、缩放和悬停高亮在共用组件 src/shared/pele-diagram.ts 里。
import { createPeleDiagram, pngBlob, svgBlob } from '../shared/pele-diagram';

const SAMPLE = `flowchart LR
  A[Write Mermaid] --> B{Render with pele}
  B -->|mouse wheel| C[Zoom]
  B -->|drag / touch| D[Pan]
  C --> E((Done))
  D --> E`;

// Live render waits this long after the last keystroke before re-rendering.
const RENDER_DEBOUNCE_MS = 400;
const MIN_PANE = 120; // smallest source / preview size in px
const KEY_STEP = 16; // px per arrow key on the splitter

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const source = $<HTMLTextAreaElement>('#source');
const stage = $<HTMLDivElement>('#stage');
const previewEl = $<HTMLDivElement>('.preview');
const errorBox = $<HTMLPreElement>('#error');
const live = $<HTMLInputElement>('#live');
const main = $<HTMLElement>('main');
const splitter = $<HTMLDivElement>('#splitter');
const narrow = matchMedia('(max-width: 760px)');

let timer = 0;

function showError(err: unknown) {
  errorBox.textContent = String(err && (err as Error).message ? (err as Error).message : err);
  errorBox.classList.add('show');
}
function clearError() {
  errorBox.textContent = '';
  errorBox.classList.remove('show');
}

// The whole preview box zooms on a plain wheel, not just the stage inside its padding.
const diagram = createPeleDiagram(stage, { wheelTarget: previewEl, onError: showError });

function render() {
  clearTimeout(timer);
  try {
    if (!diagram.render(source.value)) return; // nothing changed since last render
    if (diagram.error) showError(diagram.error);
    else clearError();
  } catch (err) {
    showError(err);
  }
}

function scheduleRender() {
  clearTimeout(timer);
  timer = window.setTimeout(render, RENDER_DEBOUNCE_MS);
}

source.addEventListener('input', () => {
  if (live.checked) scheduleRender();
});
source.addEventListener('keydown', (e) => {
  // Insert two spaces on Tab instead of leaving the textarea
  if (e.key === 'Tab') {
    e.preventDefault();
    const { selectionStart: s, selectionEnd: t } = source;
    source.setRangeText('  ', s, t, 'end');
    source.dispatchEvent(new Event('input'));
  }
  // Ctrl/Cmd + Enter renders immediately
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    render();
  }
});

$('#render').addEventListener('click', render);
$('#reset').addEventListener('click', () => diagram.resetView());

// ---- Paste ------------------------------------------------------------
// Replace the source with clipboard text and render it at once.
function loadSource(text: string) {
  source.value = text;
  render();
}

const pasteBtn = $<HTMLButtonElement>('#paste');
pasteBtn.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (!text) return flash(pasteBtn, 'Clipboard empty');
    loadSource(text);
    flash(pasteBtn, 'Pasted!');
  } catch (err) {
    showError(err);
  }
});

// Ctrl/⌘ + V or the browser's Paste command, when no text field has focus.
// Pasting into the source box is left to the textarea itself.
document.addEventListener('paste', (e) => {
  if (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable]')) return;
  const text = e.clipboardData?.getData('text/plain');
  if (!text) return;
  e.preventDefault();
  loadSource(text);
});

// ---- Export -----------------------------------------------------------
// Exports use the un-zoomed render result and the same 24px margin as the preview.
function renderedResult() {
  const r = diagram.result;
  if (!r) throw new Error('Nothing to export: fix the diagram source first.');
  return r;
}
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const flashTimers = new WeakMap<HTMLElement, number>();
function flash(button: HTMLButtonElement, text: string) {
  const label = button.dataset.label || (button.dataset.label = button.textContent ?? '');
  button.textContent = text;
  clearTimeout(flashTimers.get(button));
  flashTimers.set(button, window.setTimeout(() => (button.textContent = label), 1500));
}

const copyBtn = $<HTMLButtonElement>('#copy-png');
const exportBtn = $<HTMLButtonElement>('#export-svg');

copyBtn.addEventListener('click', async () => {
  try {
    const blob = await pngBlob(renderedResult(), { padding: 24, scale: 2 });
    if (navigator.clipboard && window.ClipboardItem) {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      flash(copyBtn, 'Copied!');
    } else {
      // Clipboard images are not available in this browser: save the file instead.
      download(blob, 'diagram.png');
      flash(copyBtn, 'Saved PNG');
    }
  } catch (err) {
    showError(err);
  }
});

exportBtn.addEventListener('click', () => {
  try {
    download(svgBlob(renderedResult()), 'diagram.svg');
    flash(exportBtn, 'Exported!');
  } catch (err) {
    showError(err);
  }
});

// ---- Splitter ---------------------------------------------------------
// --src-size is the source pane's width (desktop) or height (narrow).
// Pointer events cover mouse, touch and pen.
const SPLIT_PX = 12; // width of the splitter track (see main --split)
// Space available to the source + preview panes along the split axis.
const axisSize = () => (narrow.matches ? main.clientHeight : main.clientWidth) - SPLIT_PX;
const defaultSize = () => (narrow.matches ? 240 : Math.round(axisSize() / 3));
let srcPx = 0;

function setSrcSize(px: number) {
  const max = Math.max(MIN_PANE, axisSize() - MIN_PANE);
  srcPx = Math.round(Math.min(max, Math.max(MIN_PANE, px)));
  main.style.setProperty('--src-size', srcPx + 'px');
  splitter.setAttribute('aria-valuenow', String(srcPx));
  splitter.setAttribute('aria-valuemax', String(max));
  splitter.setAttribute('aria-orientation', narrow.matches ? 'horizontal' : 'vertical');
}
function resetLayoutSize() {
  // Each layout gets its own default: recompute on breakpoint change.
  setSrcSize(defaultSize());
}

let drag: { pos: number; start: number } | null = null;
splitter.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  drag = { pos: narrow.matches ? e.clientY : e.clientX, start: srcPx };
  splitter.setPointerCapture(e.pointerId);
  splitter.classList.add('dragging');
  document.body.classList.add('resizing');
  e.preventDefault();
});
splitter.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const pos = narrow.matches ? e.clientY : e.clientX;
  setSrcSize(drag.start + (pos - drag.pos));
});
const endDrag = () => {
  if (!drag) return;
  drag = null;
  splitter.classList.remove('dragging');
  document.body.classList.remove('resizing');
  diagram.refresh();
};
splitter.addEventListener('pointerup', endDrag);
splitter.addEventListener('pointercancel', endDrag);
splitter.addEventListener('dblclick', () => resetLayoutSize());

splitter.addEventListener('keydown', (e) => {
  const grow = narrow.matches ? 'ArrowDown' : 'ArrowRight';
  const shrink = narrow.matches ? 'ArrowUp' : 'ArrowLeft';
  if (e.key === grow) setSrcSize(srcPx + KEY_STEP);
  else if (e.key === shrink) setSrcSize(srcPx - KEY_STEP);
  else if (e.key === 'Home') setSrcSize(MIN_PANE);
  else if (e.key === 'End') setSrcSize(axisSize());
  else return;
  e.preventDefault();
});

narrow.addEventListener('change', resetLayoutSize);
window.addEventListener('resize', () => {
  // Keep the source pane inside the window when it shrinks.
  setSrcSize(srcPx);
  diagram.refresh();
});

source.value = SAMPLE;
resetLayoutSize();
render();
