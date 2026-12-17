// 「改动」面板用的逐行比较：显示当前文本相对打开时改了哪些行。
export interface DiffLine {
  kind: 'same' | 'add' | 'del';
  text: string;
  /** 旧文本里的行号（新增行没有） */
  a?: number;
  /** 新文本里的行号（删除行没有） */
  b?: number;
}

/** 按行切开，保留行尾（CRLF 改成 LF 也算改动） */
export function splitLines(s: string): string[] {
  return s.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
}

/** 中间部分太大时不做 LCS，整块算替换 */
const MAX_CELLS = 4_000_000;

export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const x = splitLines(oldText);
  const y = splitLines(newText);
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let ex = x.length;
  let ey = y.length;
  while (ex > start && ey > start && x[ex - 1] === y[ey - 1]) {
    ex--;
    ey--;
  }
  const out: DiffLine[] = [];
  for (let i = 0; i < start; i++) out.push({ kind: 'same', text: x[i]!, a: i + 1, b: i + 1 });
  const mx = x.slice(start, ex);
  const my = y.slice(start, ey);
  const n = mx.length;
  const m = my.length;
  if (n * m > MAX_CELLS) {
    mx.forEach((text, i) => out.push({ kind: 'del', text, a: start + i + 1 }));
    my.forEach((text, j) => out.push({ kind: 'add', text, b: start + j + 1 }));
  } else {
    // LCS 表（从后往前），再顺着走一遍
    const w = m + 1;
    const t = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        t[i * w + j] = mx[i] === my[j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && mx[i] === my[j]) {
        out.push({ kind: 'same', text: mx[i]!, a: start + i + 1, b: start + j + 1 });
        i++;
        j++;
      } else if (j < m && (i === n || t[i * w + j + 1]! >= t[(i + 1) * w + j]!)) {
        out.push({ kind: 'add', text: my[j]!, b: start + j + 1 });
        j++;
      } else {
        out.push({ kind: 'del', text: mx[i]!, a: start + i + 1 });
        i++;
      }
    }
  }
  for (let k = ex; k < x.length; k++) out.push({ kind: 'same', text: x[k]!, a: k + 1, b: k - ex + ey + 1 });
  return out;
}

export interface DiffStats {
  added: number;
  removed: number;
}

export function diffStats(lines: DiffLine[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.kind === 'add') added++;
    else if (l.kind === 'del') removed++;
  }
  return { added, removed };
}

/** 行尾字符显示出来，让看不见的改动（空格、换行符）也能看到 */
function visible(text: string): string {
  return text
    .replace(/\r\n$/, '␍␊')
    .replace(/\r$/, '␍')
    .replace(/\n$/, '')
    .replace(/[ \t]+(?=␍|$)/, (s) => s.replace(/ /g, '·').replace(/\t/g, '→'));
}

/** 只画改动的地方，上下各带 context 行 */
export function renderDiff(parent: HTMLElement, lines: DiffLine[], context = 2): void {
  parent.replaceChildren();
  const changed = lines.map((l) => l.kind !== 'same');
  const show = lines.map((_, i) => {
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) if (changed[k]) return true;
    return false;
  });
  let skipped = 0;
  const flushSkip = () => {
    if (!skipped) return;
    const row = document.createElement('div');
    row.className = 'dl dl-skip';
    row.textContent = `⋯ ${skipped} 行没变`;
    parent.append(row);
    skipped = 0;
  };
  lines.forEach((l, i) => {
    if (!show[i]) {
      skipped++;
      return;
    }
    flushSkip();
    const row = document.createElement('div');
    row.className = 'dl dl-' + l.kind;
    const na = document.createElement('span');
    na.className = 'dl-n';
    na.textContent = l.a ? String(l.a) : '';
    const nb = document.createElement('span');
    nb.className = 'dl-n';
    nb.textContent = l.b ? String(l.b) : '';
    const sign = document.createElement('span');
    sign.className = 'dl-s';
    sign.textContent = l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' ';
    const code = document.createElement('span');
    code.className = 'dl-t';
    code.textContent = visible(l.text);
    row.append(na, nb, sign, code);
    parent.append(row);
  });
  flushSkip();
  if (!changed.some(Boolean)) {
    const empty = document.createElement('p');
    empty.className = 'dl-empty';
    empty.textContent = '没有改动，和打开时一字不差。';
    parent.append(empty);
  }
}
