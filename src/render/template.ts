// 模板引擎：{{ expr | filter }}、{{{ expr }}}（不转义）、{{@fragment}}、{{#each}}/{{#if}}/{{else}}/{{/each}}/{{/if}}
// 错误处理：`{{` 未配对 `}}` 抛出 TemplateSyntaxError（带行号），保存时直接拒收

export class TemplateSyntaxError extends Error {
  line: number;
  constructor(line: number, message: string) {
    super(`模板语法错误（第 ${line} 行）：${message}`);
    this.line = line;
  }
}

export interface TplToken {
  type: 'text' | 'var' | 'include' | 'block';
  raw: string;
  expr?: string;
  triple?: boolean;
  line: number;
}

/** 扫描模板，校验花括号配对 */
export function tokenize(tpl: string): TplToken[] {
  const tokens: TplToken[] = [];
  const n = tpl.length;
  let i = 0;
  let line = 1;
  const lines: number[] = [0]; // 每行起始 pos
  for (let k = 0; k < n; k++) if (tpl[k] === '\n') lines.push(k + 1);
  const lineAt = (pos: number): number => {
    let lo = 0, hi = lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lines[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
  let textStart = 0;
  while (i < n) {
    const j = tpl.indexOf('{{', i);
    if (j < 0) break;
    const triple = tpl.startsWith('{{{', j);
    const close = triple ? '}}}' : '}}';
    const end = tpl.indexOf(close, j + (triple ? 3 : 2));
    if (end < 0) {
      throw new TemplateSyntaxError(lineAt(j), `从这里开始少了 ${close}：${tpl.slice(j, j + 40).replace(/\n/g, ' ')}…`);
    }
    const inner = tpl.slice(j + (triple ? 3 : 2), end).trim();
    if (textStart < j) tokens.push({ type: 'text', raw: tpl.slice(textStart, j), line: lineAt(textStart) });
    if (inner.startsWith('@')) tokens.push({ type: 'include', raw: tpl.slice(j, end + close.length), expr: inner.slice(1).trim(), line: lineAt(j) });
    else if (inner.startsWith('#') || inner === 'else' || inner === '/each' || inner === '/if' || inner === '/with') {
      tokens.push({ type: 'block', raw: tpl.slice(j, end + close.length), expr: inner, line: lineAt(j) });
    } else if (inner.includes('{{') || inner.includes('}}')) {
      throw new TemplateSyntaxError(lineAt(j), `花括号嵌套不对：${tpl.slice(j, j + 40)}`);
    } else if (inner.length === 0) {
      throw new TemplateSyntaxError(lineAt(j), '空的 {{ }}');
    } else {
      tokens.push({ type: 'var', raw: tpl.slice(j, end + close.length), expr: inner, triple, line: lineAt(j) });
    }
    i = end + close.length;
    textStart = i;
  }
  if (textStart < n) tokens.push({ type: 'text', raw: tpl.slice(textStart), line: lineAt(textStart) });
  return tokens;
}

/** 校验模板语法（保存前调用）：花括号配对 + 块标签配平 */
export function validateTemplate(tpl: string): void {
  const tokens = tokenize(tpl);
  const stack: string[] = [];
  for (const t of tokens) {
    if (t.type !== 'block') continue;
    const e = t.expr!;
    if (e.startsWith('#')) {
      const name = e.slice(1).split(/\s+/)[0];
      if (!['each', 'if', 'with'].includes(name)) throw new TemplateSyntaxError(t.line, `未知的块标签 {{#${name}}}`);
      if (name !== 'else' && (e.length <= name.length + 1)) throw new TemplateSyntaxError(t.line, `{{#${name}}} 缺少表达式`);
      stack.push(name);
    } else if (e === 'else') {
      if (stack[stack.length - 1] !== 'if') throw new TemplateSyntaxError(t.line, '{{else}} 只能写在 {{#if}} 里');
    } else {
      const want = e.slice(1);
      const top = stack.pop();
      if (top !== want) throw new TemplateSyntaxError(t.line, `{{/${want}}} 与前面的 {{#${top ?? '?'}}} 不配对`);
    }
  }
  if (stack.length) throw new TemplateSyntaxError(tokens[tokens.length - 1]?.line ?? 1, `有未闭合的 {{#${stack[stack.length - 1]}}}`);
}

export function htmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toStr(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try { return JSON.stringify(v); } catch { return ''; }
}

function getPath(obj: unknown, path: string): unknown {
  if (obj === null || obj === undefined) return undefined;
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    if (part === 'length' && (Array.isArray(cur) || typeof cur === 'string')) return (cur as { length: number }).length;
    if (typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

type FilterFn = (v: unknown, arg?: string) => unknown;

const FILTERS: Record<string, FilterFn> = {
  json: (v) => JSON.stringify(v ?? null),
  upper: (v) => toStr(v).toUpperCase(),
  lower: (v) => toStr(v).toLowerCase(),
  esc: (v) => htmlEscape(toStr(v)),
  url: (v) => encodeURIComponent(toStr(v)),
  length: (v) => (Array.isArray(v) || typeof v === 'string' ? v.length : 0),
  strip_html: (v) => toStr(v).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
  truncate: (v, arg) => {
    const max = Number(arg) || 120;
    const s = toStr(v);
    return s.length > max ? s.slice(0, max) + '…' : s;
  },
  default: (v, arg) => (v === undefined || v === null || v === '' ? arg ?? '' : v),
  date: (v) => {
    const s = toStr(v);
    const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : s;
  },
  year: () => new Date().getFullYear(),
  // ---- 列表查询（内容站文章筛选 / 排序 / 分页）：{{#each posts | where:tags=seo | sort:-date | limit:10 | offset:10}} ----
  where: (v, arg) => {
    if (!Array.isArray(v) || !arg) return v;
    const eq = arg.indexOf('=');
    if (eq < 0) return v;
    const field = arg.slice(0, eq).trim();
    const want = arg.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '').toLowerCase();
    if (!field) return v;
    return v.filter((item) => {
      const got = getPath(item, field);
      if (Array.isArray(got)) return got.some((x) => toStr(x).toLowerCase() === want);
      return toStr(got).toLowerCase() === want;
    });
  },
  sort: (v, arg) => {
    if (!Array.isArray(v) || !arg) return v;
    const desc = arg.startsWith('-');
    const field = desc ? arg.slice(1) : arg;
    if (!field) return v;
    const cmp = (a: unknown, b: unknown): number => {
      if (typeof a === 'number' && typeof b === 'number') return a - b;
      const sa = toStr(a), sb = toStr(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    };
    return [...v].sort((a, b) => cmp(getPath(a, field), getPath(b, field)) * (desc ? -1 : 1));
  },
  limit: (v, arg) => (Array.isArray(v) ? v.slice(0, Math.max(0, Number(arg) || 0)) : v),
  offset: (v, arg) => (Array.isArray(v) ? v.slice(Math.max(0, Number(arg) || 0)) : v),
  reverse: (v) => (Array.isArray(v) ? [...v].reverse() : v),
};

export type PartialValue = string | ((ctx: Record<string, unknown>) => string);
export type Partials = Record<string, PartialValue>;

export interface RenderOptions {
  partials?: Partials;
  depth?: number;
}

interface EvalCtx {
  scopes: Record<string, unknown>[];
  partials: Partials;
  depth: number;
}

function lookup(scopes: Record<string, unknown>[], path: string): unknown {
  const p = path.trim();
  for (let s = scopes.length - 1; s >= 0; s--) {
    const v = getPath(scopes[s], p);
    if (v !== undefined) return v;
  }
  return undefined;
}

function evalExpr(expr: string, evalCtx: EvalCtx): unknown {
  const parts = expr.split('|').map((x) => x.trim()).filter(Boolean);
  const main = parts[0] ?? '';
  let value: unknown;
  if (main === 'true') value = true;
  else if (main === 'false') value = false;
  else if (main === 'null') value = null;
  else if (/^-?\d+(\.\d+)?$/.test(main)) value = Number(main);
  else if (/^'(.*)'$/.test(main) || /^"(.*)"$/.test(main)) value = main.slice(1, -1);
  else value = lookup(evalCtx.scopes, main);
  for (const f of parts.slice(1)) {
    const idx = f.indexOf(':');
    const name = (idx >= 0 ? f.slice(0, idx) : f).trim();
    const arg = idx >= 0 ? f.slice(idx + 1).trim() : undefined;
    const fn = FILTERS[name];
    if (fn) value = fn(value, arg);
  }
  return value;
}

function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'string') return v.length > 0;
  if (typeof v === 'number') return v !== 0;
  return Boolean(v);
}

/** 校验并取块：返回 { body, elseBody, nextIndex } */
function readBlock(tokens: TplToken[], start: number, open: string): { body: TplToken[]; elseBody: TplToken[]; next: number } {
  const body: TplToken[] = [];
  const elseBody: TplToken[] = [];
  let inElse = false;
  let nesting = 0;
  let i = start;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === 'block') {
      const e = t.expr!;
      if (e.startsWith('#')) { nesting++; }
      else if (e.startsWith('/')) {
        if (nesting === 0) {
          if (e !== `/${open}`) throw new TemplateSyntaxError(t.line, `{{${e}}} 与 {{#${open}}} 不配对`);
          return { body, elseBody, next: i + 1 };
        }
        if (e === `/${open}`) nesting--; else nesting--;
      } else if (e === 'else' && nesting === 0) {
        inElse = true; i++; continue;
      }
    }
    (inElse ? elseBody : body).push(t);
    i++;
  }
  throw new TemplateSyntaxError(tokens[start - 1]?.line ?? 1, `{{#${open}}} 没有配对的 {{/${open}}}`);
}

function renderTokens(tokens: TplToken[], evalCtx: EvalCtx): string {
  let out = '';
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === 'text') { out += t.raw; i++; continue; }
    if (t.type === 'include') {
      const [name, ...args] = t.expr!.split(/\s+/);
      const frag = evalCtx.partials[name];
      if (typeof frag === 'function') {
        out += frag({ ...evalCtx.scopes[0], _args: args, _scope: evalCtx.scopes[evalCtx.scopes.length - 1] });
      } else if (typeof frag === 'string') {
        out += renderTemplateInternal(frag, {
          ...evalCtx,
          scopes: [...evalCtx.scopes, { _args: args }],
          depth: evalCtx.depth + 1,
        });
      }
      // 未知片段 → 空串
      i++; continue;
    }
    if (t.type === 'block') {
      const e = t.expr!;
      if (e.startsWith('#each ')) {
        const expr = e.slice(6).trim();
        const arrVal = evalExpr(expr, evalCtx);
        const arr = Array.isArray(arrVal) ? arrVal : [];
        const { body, next } = readBlock(tokens, i + 1, 'each');
        arr.forEach((item, idx) => {
          const local = item && typeof item === 'object'
            ? { this: item, ...(item as Record<string, unknown>), '@index': idx, '@first': idx === 0, '@last': idx === arr.length - 1 }
            : { this: item, '@index': idx, '@first': idx === 0, '@last': idx === arr.length - 1 };
          evalCtx.scopes.push(local);
          out += renderTokens(body, evalCtx);
          evalCtx.scopes.pop();
        });
        i = next; continue;
      }
      if (e.startsWith('#with ')) {
        const expr = e.slice(6).trim();
        const val = evalExpr(expr, evalCtx);
        const { body, next } = readBlock(tokens, i + 1, 'with');
        if (val && typeof val === 'object') {
          evalCtx.scopes.push(val as Record<string, unknown>);
          out += renderTokens(body, evalCtx);
          evalCtx.scopes.pop();
        }
        i = next; continue;
      }
      if (e.startsWith('#if ')) {
        const cond = e.slice(4).trim();
        const { body, elseBody, next } = readBlock(tokens, i + 1, 'if');
        out += renderTokens(truthy(evalExpr(cond, evalCtx)) ? body : elseBody, evalCtx);
        i = next; continue;
      }
      // 孤立的 else / 闭合标签：忽略
      i++; continue;
    }
    // var
    const value = evalExpr(t.expr!, evalCtx);
    const s = toStr(value);
    out += t.triple ? s : htmlEscape(s);
    i++;
  }
  return out;
}

function renderTemplateInternal(tpl: string, evalCtx: EvalCtx): string {
  if (evalCtx.depth > 16) return '';
  return renderTokens(tokenize(tpl), evalCtx);
}

/** 渲染模板字符串 */
export function renderTemplate(tpl: string, ctx: Record<string, unknown>, opts: RenderOptions = {}): string {
  return renderTemplateInternal(tpl, {
    scopes: [ctx],
    partials: opts.partials ?? {},
    depth: opts.depth ?? 0,
  });
}

/** 从模板中移除 {{ ... }} 与块标签后的纯文本（用于体检统计字数） */
export function stripTemplateSyntax(tpl: string): string {
  return tpl
    .replace(/\{\{\{?[\s\S]*?\}\}\}?/g, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
