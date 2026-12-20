// 共享类型与常量

export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  R2?: R2Bucket;
  ADMIN_PATH?: string;
  PREVIEW_ORIGIN?: string;
  DEFAULT_DOMAIN?: string;
  ENGINE_VERSION?: string;
  ADMIN_PASSWORD?: string; // 后台登录密码（不在仓库里；wrangler secret 或 .dev.vars）
  ALLOW_DEV_TOKEN?: string;
  /** 引擎名体检开关：默认 'true'（校验页面/主题/llms/settings 是否出现引擎名）；'false' 关闭全部引擎名检测 */
  ENGINE_NAME_CHECK?: string;
  /** 资源绑定：可选 SiteStore Durable Object（P10）；测试环境通常没有 */
  SITE_STORE?: DurableObjectNamespace;
  /** 测试用可注入 fetch（mock 通知/上游） */
  __TEST_FETCH__?: typeof fetch;
  [k: string]: unknown;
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
  'ads_txt',          // /ads.txt 内容（最多 512KB）
  'ads_txt_redirect', // /ads.txt 301 到联盟托管地址
  'indexnow',         // true 时发布后自动推送 IndexNow
  'indexnow_visitor', // false 时不在访客浏览器补推（默认 true）
  'languages',        // [{ code, mode: subdir|subdomain|domain, host?, path?, default?, name? }]
  'pwa',              // { name, short_name, theme_color, background_color, icons } 或 true
  'notify',           // [{ type:'feishu'|'dingtalk'|'wecom'|'slack'|'discord'|'telegram'|'bark'|'webhook', url|token, events? }]
  'security_headers', // { path: "*", headers: { ... } } 或数组
  'response_headers', // 同 security_headers（别名，兼容旧配置）
  'vapid_public',     // 浏览器推送 VAPID 公钥
  'vapid_private',    // 浏览器推送 VAPID 私钥（仅服务端）
  'media_host',       // 图片桶 img.<domain> 开关
  'other_domains',    // 其它域名数组（最多 5）
  'other_domains_redirect', // all | move
  'www_policy',       // 可选：www 相关补充
  'stealth',          // off | normal | strict
  'gf_global',        // false 时不再暴露 window.GF 旧名
  'maintenance',      // 维护模式提示
  'stats',            // { enabled, provider: 'builtin'|'ga4'|'umami'|'plausible' }
  'newsletter',       // { enabled, provider: 'log'|'resend'|'postmark' }
  'mail',             // { from, provider, key, reply_to, topics }
  'comments',         // open | moderated | off
  'share',            // { title, text }
  'payments',         // ['stripe','paypal','custom']
  'stripe',           // { secret_key, webhook_secret, test_mode, locale }
  'paypal',           // { client_id, client_secret, sandbox }
  'custom_pay',       // { endpoint, api_key, webhook_secret }
  'plans',            // 订阅套餐 [{ key, name, price_cents, currency, credits, period }]
  'products',         // 积分包 [{ key, name, credits, price_cents, currency, expire_days? }]
  'credits',          // { free_per_day, signup_bonus, order: ['free','pack','plan'] }
  'free_per_day',     // 兼容旧写法：每日免费积分
  'free_block_countries', // ['IN','BD'] 停发免费额度的国家
  'ai',               // 全局 AI 配置（provider、endpoint、key、model、moderation、concurrency）
  'accounts',         // 访客账号开关 { google, email }
  'members',          // 会员配置补充
  'promo',            // 站内互推 { slots: { key: { target: domain, text, image } } }
  'share_record',     // 分享预览按访客记录换文案/图
  'analytics',        // 统计适配器
  'growth',           // 增长开关
  'feature_flags',    // 任意布尔开关
  'launch_checklist', // 上线清单打勾状态 { itemKey: true }
  'robots_mode',      // 'default' | 'managed'
  'mail_domain',      // 邮件域名状态
  'mail_auto',        // 自动开通发信状态
  'experiments',      // 实验开关/默认
  'share_record_defaults',
  'member_daily_checked_at',
  'tickets',          // { email_notify }
  'inbox',            // 收件箱配置
  'contact_email',
  'domain_change',    // { from, to, at } 换域名记录
  'sticky_notes',     // 内部备注
  'archives',         // 内容站归档页 { enabled?, page_size?, tag_base?, category_base?, archive_base?, items? }；false 关闭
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

/**
 * P2: 纯 JS 语法校验（不依赖 `new Function` / eval）。
 * Workers 运行时禁止对字符串做代码生成（EvalError: Code generation from strings disallowed），
 * 所以不能用 `new Function(code)` 做解析；这里用括号/引号/模板字符串配平 + 常见结构粗检，
 * 语法级错误（未闭合字符串、括号、注释）能拦住；运行时类型错误由浏览器 devtool 报。
 */
export function jsSyntaxError(code: string): string | null {
  const src = String(code ?? '');
  if (!src.trim()) return null;
  const stack: string[] = [];
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const msg = (line: number, text: string) => `语法错误（第 ${line} 行）：${text}`;
  const lineOf = (i: number) => src.slice(0, i).split('\n').length;
  let i = 0;
  let prev = '';
  // 扫描一遍：字符串 / 模板字符串 / 正则 / 注释 都跳过，只跟踪括号
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    // 行注释
    if (ch === '/' && next === '/') { const e = src.indexOf('\n', i); i = e < 0 ? src.length : e + 1; continue; }
    // 块注释
    if (ch === '/' && next === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) return msg(lineOf(i), '块注释 /* 未闭合'); i = e + 2; continue; }
    // 字符串
    if (ch === '"' || ch === "'") {
      const q = ch; i++;
      while (i < src.length && src[i] !== q) { if (src[i] === '\\') i += 2; else i++; }
      if (i >= src.length) return msg(lineOf(i), `字符串 ${q} 未闭合`);
      i++; prev = 'str'; continue;
    }
    // 模板字符串（含 ${} 内嵌表达式，简单按括号配对）
    if (ch === '`') {
      const start = i; i++;
      let depth = 0;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '$' && src[i + 1] === '{') { depth++; i += 2; continue; }
        if (src[i] === '}' && depth > 0) { depth--; i++; continue; }
        if (src[i] === '`' && depth === 0) { i++; break; }
        i++;
      }
      if (i >= src.length && src.slice(-1) !== '`') return msg(lineOf(start), '模板字符串 ` 未闭合');
      prev = 'str'; continue;
    }
    // 正则字面量：仅在前一个 token 不是标识符/右括号时（否则是除号），简单判定避免误判
    if (ch === '/' && !/[A-Za-z0-9_$)\]]/.test(prev)) {
      i++;
      while (i < src.length && src[i] !== '/') { if (src[i] === '\\') i += 2; else if (src[i] === '\n') return msg(lineOf(i), '正则字面量 / 未闭合'); else i++; }
      i++;
      while (i < src.length && /[a-z]/i.test(src[i])) i++;
      prev = 'regex'; continue;
    }
    if (ch in pairs) { stack.push(ch); prev = ch; i++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') {
      const top = stack.pop();
      if (!top || pairs[top] !== ch) return msg(lineOf(i), `括号不配对：多了一个 ${ch}`);
      prev = ch; i++; continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) { prev = 'id'; i++; continue; }
    if (!/\s/.test(ch)) prev = ch;
    i++;
  }
  if (stack.length) return msg(lineOf(src.length), `括号未闭合：缺少 ${stack[stack.length - 1] === '(' ? ')' : stack[stack.length - 1] === '[' ? ']' : '}'}`);
  return null;
}

export function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}
