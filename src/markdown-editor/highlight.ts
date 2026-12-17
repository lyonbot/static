// 代码块语法高亮：用 CodeMirror 的解析器（lezer + 老的 stream 模式），可视化和源码两边共用一份。
// 只出 tok-* 类名（@lezer/highlight 的 classHighlighter），颜色写在 style.css 里，明暗主题各一套。
import { StreamLanguage, type StreamParser } from '@codemirror/language';
import { c, cpp, csharp, dart, java, kotlin, objectiveC, scala } from '@codemirror/legacy-modes/mode/clike';
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { go } from '@codemirror/legacy-modes/mode/go';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { perl } from '@codemirror/legacy-modes/mode/perl';
import { powerShell } from '@codemirror/legacy-modes/mode/powershell';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { protobuf } from '@codemirror/legacy-modes/mode/protobuf';
import { r } from '@codemirror/legacy-modes/mode/r';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { mySQL, pgSQL, sqlite, standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { swift } from '@codemirror/legacy-modes/mode/swift';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { xml } from '@codemirror/legacy-modes/mode/xml';
import type { Parser } from '@lezer/common';
import { parser as cssParser } from '@lezer/css';
import { classHighlighter, highlightTree } from '@lezer/highlight';
import { configureNesting, parser as htmlParser } from '@lezer/html';
import { parser as jsParser } from '@lezer/javascript';
import { parser as jsonParser } from '@lezer/json';
import { parser as pythonParser } from '@lezer/python';
import { parser as yamlParser } from '@lezer/yaml';

const stream = (mode: StreamParser<unknown>) => () => StreamLanguage.define(mode).parser;
const js = (dialect: string) => () => jsParser.configure({ dialect });

const factories: Record<string, () => Parser> = {
  javascript: js(''),
  jsx: js('jsx'),
  typescript: js('ts'),
  tsx: js('ts jsx'),
  json: () => jsonParser,
  css: () => cssParser,
  html: () =>
    htmlParser.configure({
      wrap: configureNesting([
        { tag: 'script', attrs: (a) => !a.type || /^(module|text\/javascript)$/i.test(a.type), parser: jsParser },
        { tag: 'style', parser: cssParser },
      ]),
    }),
  xml: stream(xml),
  python: () => pythonParser,
  yaml: () => yamlParser,
  shell: stream(shell),
  sql: stream(standardSQL),
  mysql: stream(mySQL),
  pgsql: stream(pgSQL),
  sqlite: stream(sqlite),
  go: stream(go),
  rust: stream(rust),
  c: stream(c),
  cpp: stream(cpp),
  java: stream(java),
  csharp: stream(csharp),
  kotlin: stream(kotlin),
  scala: stream(scala),
  dart: stream(dart),
  objc: stream(objectiveC),
  swift: stream(swift),
  ruby: stream(ruby),
  lua: stream(lua),
  perl: stream(perl),
  r: stream(r),
  powershell: stream(powerShell),
  diff: stream(diff),
  toml: stream(toml),
  ini: stream(properties),
  dockerfile: stream(dockerFile),
  nginx: stream(nginx),
  protobuf: stream(protobuf),
};

const aliases: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript',
  json5: 'json', jsonc: 'json', geojson: 'json',
  scss: 'css', less: 'css',
  htm: 'html', vue: 'html', svelte: 'html', xhtml: 'html',
  svg: 'xml', plist: 'xml',
  py: 'python', python3: 'python', py3: 'python',
  yml: 'yaml',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ksh: 'shell', console: 'shell', shellscript: 'shell', terminal: 'shell',
  postgres: 'pgsql', postgresql: 'pgsql', psql: 'pgsql', mariadb: 'mysql',
  golang: 'go', rs: 'rust',
  h: 'c', 'c++': 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp',
  cs: 'csharp', 'c#': 'csharp', kt: 'kotlin', kts: 'kotlin',
  'objective-c': 'objc', objectivec: 'objc', m: 'objc',
  rb: 'ruby', pl: 'perl', ps1: 'powershell', pwsh: 'powershell',
  patch: 'diff', properties: 'ini', conf: 'ini', cfg: 'ini', editorconfig: 'ini', env: 'ini', dotenv: 'ini',
  docker: 'dockerfile', containerfile: 'dockerfile', proto: 'protobuf',
};

const cache = new Map<string, Parser | null>();

/** 代码块 info（```ts title="x"）对应的语言名，认不出就是 null */
export function languageOf(info: string): string | null {
  const word = info.trim().split(/[\s{,]/)[0]!.toLowerCase().replace(/^\./, '');
  if (!word) return null;
  const name = aliases[word] ?? word;
  return name in factories ? name : null;
}

/** 代码块 info 对应的解析器；不支持的语言返回 null */
export function parserFor(info: string): Parser | null {
  const name = languageOf(info);
  if (!name) return null;
  let p = cache.get(name);
  if (p === undefined) {
    try {
      p = factories[name]!();
    } catch {
      p = null;
    }
    cache.set(name, p);
  }
  return p;
}

export interface Token {
  from: number;
  to: number;
  cls: string;
}

/** 太长的代码块不高亮，免得每敲一个字都卡 */
const MAX_LEN = 200_000;

/** 把一段代码切成带 tok-* 类名的区间 */
export function highlightCode(code: string, info: string): Token[] {
  const parser = code.length <= MAX_LEN ? parserFor(info) : null;
  if (!parser) return [];
  const out: Token[] = [];
  try {
    highlightTree(parser.parse(code), classHighlighter, (from, to, cls) => void out.push({ from, to, cls }));
  } catch {
    return [];
  }
  return out;
}
