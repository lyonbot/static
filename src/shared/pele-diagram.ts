/**
 * 用 pele 渲染 Mermaid 图表，并带上 Mermaid 工具里的交互：
 * - 缩放 / 平移（pele 自带），默认缩放到比适配大一点，这样一打开就能拖动；
 * - 滚轮直接缩放（可选，见 wheel 选项）；
 * - 悬停节点高亮它的连线，悬停连线高亮它和两端节点；触屏上轻点代替悬停。
 *
 * 用法：
 *   import { createPeleDiagram } from './shared/pele-diagram';
 *   const d = createPeleDiagram(el, { onError: show });
 *   d.render(source);
 *
 * mermaid.html 和 markdown 编辑器（文档里的 mermaid 代码块）都在用。
 */
import { mount, parse, type Mounted, type MountOptions, type RenderResult } from 'pele';
import './pele-diagram.css';

export interface PeleDiagramOptions {
  /** 最小缩放（相对适配大小的倍数）。pele 只有放大到适配以上才能拖动，所以默认 1.05。设为 1 表示不限制。 */
  minZoom?: number;
  /** 最大缩放倍数，默认 6 */
  maxScale?: number;
  /**
   * 滚轮行为：
   * - 'zoom'（默认）：普通滚轮直接在光标处缩放，适合整块区域就是图表的页面；
   * - 'ctrl'：pele 默认行为，只有 Ctrl/⌘ + 滚轮（触控板双指捏合）才缩放，普通滚轮留给页面滚动，适合文档里嵌的图。
   */
  wheel?: 'zoom' | 'ctrl';
  /** 接收普通滚轮的元素，默认是 element 本身。可以给一个更大的外框，让外框上的滚轮也能缩放。 */
  wheelTarget?: HTMLElement;
  /** 悬停 / 轻点高亮，默认开 */
  highlight?: boolean;
  /** 渲染出错时调用（pele 的 onError） */
  onError?: (error: unknown) => void;
  /** 额外传给 pele.mount 的选项 */
  mountOptions?: MountOptions;
}

export interface PeleDiagram {
  /** pele 的挂载实例，还没渲染过时是 null */
  readonly mounted: Mounted | null;
  /** 上次渲染的错误，没有错误时是 undefined */
  readonly error: unknown;
  /** 上次成功渲染的结果（有错误时是 undefined），导出用 */
  readonly result: RenderResult | undefined;
  /** 渲染这段源码。和上次一样就什么都不做并返回 false。pele 抛出的异常会原样抛出。 */
  render(text: string): boolean;
  /** 回到默认缩放 */
  resetView(): void;
  /** 容器大小变了以后调用：重新适配并回到最小缩放 */
  refresh(): void;
  /** 清掉高亮 */
  clearHighlight(): void;
  /** 卸载：移除图表和所有事件监听 */
  destroy(): void;
}

/** 触屏上手指移动不超过这么多 px 才算轻点 */
const TAP_SLOP = 8;

export function createPeleDiagram(element: HTMLElement, options: PeleDiagramOptions = {}): PeleDiagram {
  const minZoom = options.minZoom ?? 1.05;
  const wheelMode = options.wheel ?? 'zoom';
  const wheelTarget = options.wheelTarget ?? element;
  const highlightOn = options.highlight ?? true;

  element.classList.add('pele-diagram');

  let mounted: Mounted | null = null;
  let lastRendered: string | null = null; // 上次交给 pele 的源码
  let resizeObserver: ResizeObserver | null = null;
  const cleanups: Array<() => void> = [];
  const listen = <K extends keyof HTMLElementEventMap>(
    target: HTMLElement | Window,
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
    opts?: AddEventListenerOptions,
  ) => {
    target.addEventListener(type, fn as EventListener, opts);
    cleanups.push(() => target.removeEventListener(type, fn as EventListener, opts));
  };

  // ---- 缩放 ---------------------------------------------------------------
  function applyDefaultZoom() {
    const z = mounted?.zoom;
    if (z && minZoom > 1) z.zoomTo(z.fit * minZoom);
  }
  // pele 缩小时（滚轮、捏合、按钮、按键）会弹回适配大小，那样就拖不动了。低于最小缩放就推回去。
  function keepMinZoom() {
    const z = mounted?.zoom;
    if (z && minZoom > 1 && z.scale < z.fit * minZoom) z.zoomTo(z.fit * minZoom);
  }
  if (minZoom > 1) {
    for (const type of ['wheel', 'pointerup', 'pointercancel', 'click', 'keydown'] as const) {
      // 冒泡到 window 时 pele 自己的处理已经跑完了
      listen(window, type, () => setTimeout(keepMinZoom, 0));
    }
  }

  // pele 只认 Ctrl/⌘ + 滚轮（触控板捏合的约定）。'zoom' 模式下把普通滚轮转成 Ctrl + 滚轮发给图表，
  // 这样在光标处缩放。转发的事件带 ctrlKey，所以不会被这里再处理一次。
  if (wheelMode === 'zoom') {
    listen(
      wheelTarget,
      'wheel',
      (e) => {
        if (e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        element.dispatchEvent(
          new WheelEvent('wheel', {
            deltaX: e.deltaX,
            deltaY: e.deltaY,
            deltaMode: e.deltaMode,
            clientX: e.clientX,
            clientY: e.clientY,
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      },
      { passive: false },
    );
  }

  // ---- 悬停高亮 -------------------------------------------------------------
  // 连线两端的节点从 pele.parse() 拿，因为渲染出的连线 id（L_<起点>_<终点>_<n> 或用户自定义 id）
  // 在节点 id 带下划线时有歧义。
  let edgeEnds = new Map<string, [string, string]>(); // 连线 id -> [起点, 终点]
  let edgeEndsFor: string | null = null; // edgeEnds 对应的源码
  let hlKey = ''; // 当前高亮的是什么，省掉重复工作

  function getEdgeEnds() {
    if (edgeEndsFor !== lastRendered) {
      edgeEnds = new Map();
      try {
        const edges = (parse(lastRendered ?? '') as unknown as { edges?: Array<{ id: string; start: string; end: string }> }).edges;
        for (const e of edges ?? []) edgeEnds.set(e.id, [e.start, e.end]);
      } catch {
        // 源码解析不了：没有端点信息，连线仍然可以单独高亮
      }
      edgeEndsFor = lastRendered;
    }
    return edgeEnds;
  }

  function setHighlight(nodeIds: string[], edgeIds: string[], key: string) {
    if (key === hlKey) return;
    hlKey = key;
    const svg = element.querySelector('svg.pele');
    if (!svg) return;
    svg.querySelectorAll('.hl-edge, .hl-node').forEach((el) => el.classList.remove('hl-edge', 'hl-node'));
    for (const id of edgeIds) {
      const sel = CSS.escape(id);
      svg
        .querySelectorAll(`.pele-edge[data-id="${sel}"], .pele-edge-label[data-id="${sel}"]`)
        .forEach((el) => el.classList.add('hl-edge'));
    }
    for (const id of nodeIds) {
      svg.querySelectorAll(`.pele-node[data-id="${CSS.escape(id)}"]`).forEach((el) => el.classList.add('hl-node'));
    }
  }

  function highlightAt(target: EventTarget | null) {
    const el = target instanceof Element ? target : null;
    const node = el?.closest<HTMLElement | SVGElement>('.pele-node');
    const edge = el?.closest<HTMLElement | SVGElement>('.pele-edge, .pele-edge-label');
    if (node) {
      const id = node.dataset.id ?? '';
      const edgeIds = [...getEdgeEnds()].filter(([, [s, t]]) => s === id || t === id).map(([eid]) => eid);
      setHighlight([id], edgeIds, 'n:' + id);
    } else if (edge) {
      const id = edge.dataset.id ?? '';
      setHighlight(getEdgeEnds().get(id) ?? [], [id], 'e:' + id);
    } else {
      setHighlight([], [], '');
    }
  }

  if (highlightOn) {
    // 鼠标：跟着指针走
    listen(element, 'pointerover', (e) => {
      if (e.pointerType === 'mouse') highlightAt(e.target);
    });
    listen(element, 'pointerleave', (e) => {
      if (e.pointerType === 'mouse') setHighlight([], [], '');
    });

    // 触屏没有悬停，轻点时高亮：手指不能移动，也不能有第二根手指按下，否则拖动、捏合不改高亮。
    const touches = new Map<number, { x: number; y: number }>(); // 还按着的手指 -> 起点
    let touchTarget: EventTarget | null = null; // 第一根手指按下时的元素
    let touchMoved = false;
    let touchMulti = false;

    listen(element, 'pointerdown', (e) => {
      if (e.pointerType === 'mouse') return;
      if (touches.size === 0) {
        touchTarget = e.target;
        touchMoved = false;
        touchMulti = false;
      } else {
        touchMulti = true;
      }
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    });
    listen(element, 'pointermove', (e) => {
      const start = touches.get(e.pointerId);
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_SLOP) touchMoved = true;
    });
    const endTouch = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' || !touches.delete(e.pointerId)) return;
      if (e.type === 'pointerup' && touches.size === 0 && !touchMoved && !touchMulti) {
        highlightAt(touchTarget); // 点空白处清掉高亮
      }
    };
    listen(element, 'pointerup', endTouch);
    listen(element, 'pointercancel', endTouch);
  }

  // ---- 渲染 ---------------------------------------------------------------
  function render(text: string): boolean {
    if (text === lastRendered) return false; // 和上次一样
    lastRendered = text;
    hlKey = ''; // SVG 要换掉了，旧的高亮状态作废
    if (!mounted) {
      // mount() 渲染到元素里，并接好缩放 / 平移（滚轮、捏合、拖动）
      mounted = mount(element, text, {
        zoom: { always: true, maxScale: options.maxScale ?? 6 },
        onError: options.onError,
        ...options.mountOptions,
      });
      // 在 mount() 之后创建，才会排在 pele 自己的 ResizeObserver（会把缩放重置成适配）后面执行
      resizeObserver = new ResizeObserver(applyDefaultZoom);
      resizeObserver.observe(element);
    } else {
      mounted.update(text);
    }
    applyDefaultZoom();
    return true;
  }

  return {
    get mounted() {
      return mounted;
    },
    get error() {
      return mounted?.error;
    },
    get result() {
      return mounted && !mounted.error ? mounted.result : undefined;
    },
    render,
    resetView() {
      if (mounted?.zoom) {
        mounted.zoom.reset();
        applyDefaultZoom();
      }
    },
    refresh() {
      mounted?.zoom?.refresh();
      applyDefaultZoom();
    },
    clearHighlight() {
      setHighlight([], [], '');
    },
    destroy() {
      for (const off of cleanups.splice(0)) off();
      resizeObserver?.disconnect();
      resizeObserver = null;
      mounted?.destroy();
      mounted = null;
      lastRendered = null;
      element.classList.remove('pele-diagram');
    },
  };
}

// ---- 导出 -----------------------------------------------------------------

/** 渲染结果的 SVG 文件 */
export function svgBlob(result: RenderResult): Blob {
  return new Blob([result.svg], { type: 'image/svg+xml' });
}

export interface PngOptions {
  /** 四周留白（px，未缩放），默认 24 */
  padding?: number;
  /** 像素密度，默认 2 */
  scale?: number;
  /** 背景色，默认白色（PNG 没有主题）；传 null 透明 */
  background?: string | null;
}

/** 渲染结果转 PNG，用未缩放的尺寸 */
export async function pngBlob(result: RenderResult, opts: PngOptions = {}): Promise<Blob> {
  const pad = opts.padding ?? 24;
  const scale = opts.scale ?? 2;
  const background = opts.background === undefined ? '#ffffff' : opts.background;
  const url = URL.createObjectURL(svgBlob(result));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = result.width + pad * 2;
    const h = result.height + pad * 2;
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(w * scale);
    canvas.height = Math.ceil(h * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas is not available');
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.scale(scale, scale);
    ctx.drawImage(img, pad, pad, result.width, result.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png');
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
