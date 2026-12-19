// 共享类型与常量

export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  R2: R2Bucket;
  ADMIN_PATH?: string;
  PREVIEW_ORIGIN?: string;
  DEFAULT_DOMAIN?: string;
  ENGINE_VERSION?: string;
  ADMIN_PASSWORD?: string; // 后台登录密码（不在仓库里；wrangler secret 或 .dev.vars）
}

export type Permission = 'read' | 'draft' | 'publish';

export interface SiteRow {
  id: string;
  domain: string;
  name: string;
  type: string;
  lang: string;
  status: 'draft' | 'published' | 'offline';
  settings: string;
  created_at: string;
  updated_at: string;
}

export interface PageRow {
  id: string;
  site_id: string;
  path: string;
  kind: string;
  title: string;
  description: string;
  body: string;
  format: 'html' | 'md';
  content: string;
  status: 'draft' | 'ready' | 'offline';
  version: number;
  updated_at: string;
  updated_by: string;
  created_at: string;
  deleted_at: string | null;
}

export interface ThemeFileRow {
  id: string;
  site_id: string;
  path: string;
  content: string;
  sha: string;
  version: number;
  updated_at: string;
  updated_by: string;
}

export interface VersionRow {
  id: string;
  site_id: string;
  number: number;
  drive: string;
  snapshot: string | null;
  chunk_count: number;
  kv_key: string;
  byte_size: number;
  pages_count: number;
  summary: string;
  diff: string;
  created_at: string;
  created_by: string;
}

export interface IssueRow {
  id: string;
  site_id: string;
  rule: string;
  level: 'error' | 'warn' | 'info';
  path: string;
  title: string;
  where: string;
  why: string;
  how: string;
  status: 'open' | 'done' | 'verified' | 'dismissed';
  fingerprint: string;
  created_at: string;
  updated_at: string;
}

export interface TokenRow {
  id: string;
  name: string;
  hash: string;
  prefix: string;
  permission: Permission;
  created_at: string;
  last_used_at: string | null;
}

export interface TrashRow {
  id: string;
  site_id: string;
  kind: string;
  ref_id: string;
  label: string;
  payload: string;
  deleted_by: string;
  deleted_at: string;
}

export interface AuditRow {
  id: string;
  site_id: string;
  action: string;
  detail: string;
  actor: string;
  created_at: string;
}

/** 站点设置（settings JSON）的合法键；新增键必须同步到 docs/guide（守卫测试会查） */
export const SETTINGS_KEYS = [
  'head_html',        // 追加在 </head> 前的自定义 HTML
  'head_html_top',    // 紧跟 <meta charset> 的 HTML
  'footer_html',      // 追加在 </body> 前的 HTML
  'rss',              // true 时输出 /rss.xml
  'www',              // true 时主域名带 www
  'trailing_slash',   // true 时规范网址带尾斜杠
  'noindex',          // 整站 noindex
  'llms_txt',         // 整份自定义 /llms.txt
  'llms_txt_extra',   // 插在 /llms.txt 首页描述后的额外 Markdown
  'llms_full_txt',    // /llms-full.txt 内容
  'robots_extra',     // 追加到 robots.txt 的规则
  'verify_files',     // { "/googlexxx.html": "内容" }
  'redirects',        // { "/old": "/new" | {"status":301,"to":"/new"} }
  'gone_paths',       // ["/old"] → 410
  'not_found_description', // 404 页描述
  'site_description', // 站点默认描述（首页没写时兜底）
  'site_icon',        // 图标 URL 或 data URL（{{@icon}} 用）
  'site_logo',        // 默认分享图/og:image
  'site_data',        // 任意 JSON 对象，模板里用 {{ site.data.<key> }} 读取
] as const;

export type SiteSettings = Partial<Record<(typeof SETTINGS_KEYS)[number], unknown>>;

/** 体检三级 */
export const LEVEL_LABEL: Record<string, string> = {
  error: '必须改',
  warn: '建议',
  info: '提醒',
};

/** 工具错误码 */
export type ToolErrorCode =
  | 'bad_input'
  | 'not_found'
  | 'conflict'
  | 'stale'
  | 'forbidden'
  | 'upstream_error'
  | 'internal_error';

export class ToolError extends Error {
  code: ToolErrorCode;
  hint?: string;
  constructor(code: ToolErrorCode, message: string, hint?: string) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
  toJSON() {
    return { error: this.message, code: this.code, ...(this.hint ? { hint: this.hint } : {}) };
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function uid(prefix: string): string {
  const rand = crypto.getRandomValues(new Uint8Array(8));
  const hex = [...rand].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${Date.now().toString(36)}${hex}`;
}

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 主题文件 sha：前 16 位足够比对 */
export async function fileSha(content: string): Promise<string> {
  return (await sha256Hex(content)).slice(0, 16);
}

export function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}
