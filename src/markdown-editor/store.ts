// 本地文档存储：IndexedDB，库名和表名沿用旧版编辑器，旧文档照样能打开。
export interface DocRecord {
  id?: number;
  title: string;
  ctime: number;
  /** 最后修改时间（旧版没有这个字段，用 ctime 代替） */
  mtime?: number;
  content: string;
}

const DB_NAME = 'markdown-editor';
const STORE = 'docs';

let dbPromise: Promise<IDBDatabase> | null = null;
function openDB(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  }));
}

/** 在一个事务里跑一个请求，事务提交后返回结果 */
function tx<T>(mode: IDBTransactionMode, make: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return openDB().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const req = make(t.objectStore(STORE));
        let result: T;
        req.onsuccess = () => {
          result = req.result as T;
        };
        t.oncomplete = () => resolve(result);
        t.onerror = t.onabort = () => reject(t.error ?? new Error('IndexedDB 事务失败'));
      }),
  );
}

export const allDocs = () => tx<DocRecord[]>('readonly', (s) => s.getAll());
export const putDoc = (doc: DocRecord) => tx<number>('readwrite', (s) => s.put(doc));
export const deleteDoc = (id: number) => tx<void>('readwrite', (s) => s.delete(id));

export const mtimeOf = (d: DocRecord) => d.mtime ?? d.ctime;

/** 标题：front matter 里的 title，否则第一行非空文字（去掉 # 号） */
export function titleOf(text: string): string {
  const fm = /^(?:---|\+\+\+)[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\+\+\+)[ \t]*(?:\r?\n|$)/.exec(text);
  let body = text;
  if (fm) {
    const t = /^title\s*[:=]\s*(.+)$/m.exec(fm[1]!);
    if (t) {
      const v = t[1]!.trim().replace(/^["']|["']$/g, '');
      if (v) return v;
    }
    body = text.slice(fm[0].length);
  }
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^(=+|-+|`{3,}.*|~{3,}.*)$/.test(line)) continue;
    const t = line
      .replace(/^#+\s*/, '')
      .replace(/^>\s*/, '')
      .replace(/^([-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, '')
      .replace(/[*_`~]/g, '')
      .trim();
    if (t) return t.length > 60 ? t.slice(0, 60) + '…' : t;
  }
  return '未命名';
}
