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
  ALLOW_DEV_TOKEN?: string;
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
