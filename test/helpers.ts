// 测试公共工具：建表、直接调 JSON-RPC（MCP）与便捷包装
/// <reference types="@cloudflare/vitest-pool-workers" />
import { env } from 'cloudflare:test';
import type { Env } from '../src/types';
import type { ToolCallContext } from '../src/tools/base';

declare module 'cloudflare:test' {
  interface ProvidedEnv extends Env {
    ALLOW_DEV_TOKEN: string;
    ADMIN_PASSWORD: string;
  }
}

export const E = env as unknown as Env;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sites (id TEXT PRIMARY KEY, domain TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'content', lang TEXT NOT NULL DEFAULT 'en', status TEXT NOT NULL DEFAULT 'draft', settings TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sites_domain ON sites(domain);
CREATE TABLE IF NOT EXISTS pages (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'page', title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', format TEXT NOT NULL DEFAULT 'html', content TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'draft', version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL DEFAULT 'tool', created_at TEXT NOT NULL, deleted_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pages_site_path ON pages(site_id, path);
CREATE TABLE IF NOT EXISTS theme_files (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL, sha TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL DEFAULT 'tool');
CREATE UNIQUE INDEX IF NOT EXISTS idx_theme_site_path ON theme_files(site_id, path);
CREATE TABLE IF NOT EXISTS versions (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, number INTEGER NOT NULL, drive TEXT NOT NULL DEFAULT 'd1', snapshot TEXT, chunk_count INTEGER NOT NULL DEFAULT 0, kv_key TEXT NOT NULL DEFAULT '', byte_size INTEGER NOT NULL DEFAULT 0, pages_count INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL DEFAULT '', diff TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, created_by TEXT NOT NULL DEFAULT 'tool');
CREATE UNIQUE INDEX IF NOT EXISTS idx_versions_site_number ON versions(site_id, number);
CREATE TABLE IF NOT EXISTS published_pages (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, path TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'page', title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', format TEXT NOT NULL DEFAULT 'html', content TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_published_site_path ON published_pages(site_id, path);
CREATE TABLE IF NOT EXISTS published_meta (site_id TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0, published_at TEXT NOT NULL DEFAULT '', builtin TEXT NOT NULL DEFAULT '{}', redirects TEXT NOT NULL DEFAULT '{}', gone TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS issues (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, rule TEXT NOT NULL, level TEXT NOT NULL, path TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', "where" TEXT NOT NULL DEFAULT '', why TEXT NOT NULL DEFAULT '', how TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', fingerprint TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_issues_site_fp ON issues(site_id, fingerprint);
CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL, prefix TEXT NOT NULL DEFAULT '', permission TEXT NOT NULL DEFAULT 'read', created_at TEXT NOT NULL, last_used_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tokens_hash ON tokens(hash);
CREATE TABLE IF NOT EXISTS trash (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'page', ref_id TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '{}', deleted_by TEXT NOT NULL DEFAULT 'admin', deleted_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log (id TEXT PRIMARY KEY, site_id TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL DEFAULT 'admin', created_at TEXT NOT NULL);
`;

// v0.2 起：额外表结构（与 migrations/0002_v02.sql 同步；测试环境直接从文件尾巴读不到，所以内联核心表）
const SCHEMA_V02 = `
CREATE TABLE IF NOT EXISTS indexnow_queue (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, url TEXT NOT NULL, host TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, engines TEXT NOT NULL DEFAULT '{}', last_error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_indexnow_site_url ON indexnow_queue(site_id, url, host);
CREATE TABLE IF NOT EXISTS site_assets (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, path TEXT NOT NULL, key TEXT NOT NULL, sha TEXT NOT NULL DEFAULT '', content_type TEXT NOT NULL DEFAULT 'application/octet-stream', bytes INTEGER NOT NULL DEFAULT 0, meta TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_site_assets_path ON site_assets(site_id, path);
CREATE TABLE IF NOT EXISTS page_fp (site_id TEXT NOT NULL, path TEXT NOT NULL, created_at TEXT NOT NULL, event TEXT NOT NULL DEFAULT 'created', is_id INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (site_id, path));
CREATE TABLE IF NOT EXISTS page_fp_log (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, path TEXT NOT NULL, fp TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lang_codes (site_id TEXT NOT NULL, code TEXT NOT NULL, PRIMARY KEY (site_id, code));
CREATE TABLE IF NOT EXISTS lang_paths (site_id TEXT NOT NULL, code TEXT NOT NULL, path TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'subdir', name TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, PRIMARY KEY (site_id, code));
CREATE TABLE IF NOT EXISTS confirmations (id TEXT PRIMARY KEY, site_id TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}', actor TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', result TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, decided_at TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS locks (site_id TEXT NOT NULL, resource TEXT NOT NULL, holder TEXT NOT NULL DEFAULT '', matched TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL, PRIMARY KEY (site_id, resource));
CREATE TABLE IF NOT EXISTS notify_log (id TEXT PRIMARY KEY, site_id TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL, event TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL DEFAULT '', google_sub TEXT NOT NULL DEFAULT '', email_verified INTEGER NOT NULL DEFAULT 0, visitor_id TEXT NOT NULL DEFAULT '', banned INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, login_at TEXT NOT NULL DEFAULT '', deleted_at TEXT);
CREATE TABLE IF NOT EXISTS member_sessions (token TEXT PRIMARY KEY, site_id TEXT NOT NULL, member_id TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS plans (site_id TEXT NOT NULL, key TEXT NOT NULL, role TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', price_cents INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'usd', credits INTEGER NOT NULL DEFAULT 0, period TEXT NOT NULL DEFAULT '', expire_days INTEGER NOT NULL DEFAULT 0, grants TEXT NOT NULL DEFAULT '[]', guest INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, provider_price_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, PRIMARY KEY (site_id, key));
CREATE TABLE IF NOT EXISTS credit_ledger (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, member_id TEXT NOT NULL, delta INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS checkin_days (site_id TEXT NOT NULL, member_id TEXT NOT NULL, day TEXT NOT NULL, streak INTEGER NOT NULL DEFAULT 1, credits INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, PRIMARY KEY (site_id, member_id, day));
CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, member_id TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'pack', key TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '', provider_order_id TEXT NOT NULL DEFAULT '', amount_cents INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'usd', credits_given INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', test INTEGER NOT NULL DEFAULT 0, refunded_cents INTEGER NOT NULL DEFAULT 0, paid_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, member_id TEXT NOT NULL, plan_key TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '', provider_sub_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', current_period_end TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ai_tools (site_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, config TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (site_id, key));
CREATE TABLE IF NOT EXISTS ai_jobs (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, member_id TEXT NOT NULL DEFAULT '', visitor_id TEXT NOT NULL DEFAULT '', tool_key TEXT NOT NULL, variant TEXT NOT NULL DEFAULT '', inputs TEXT NOT NULL DEFAULT '{}', outputs TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'queued', error_code TEXT NOT NULL DEFAULT '', error_reason TEXT NOT NULL DEFAULT '', credits_cost INTEGER NOT NULL DEFAULT 0, job_token TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS stats_daily (site_id TEXT NOT NULL, day TEXT NOT NULL, metric TEXT NOT NULL, value INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (site_id, day, metric));
CREATE TABLE IF NOT EXISTS experiments (site_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', goal TEXT NOT NULL DEFAULT 'purchase', metric TEXT NOT NULL DEFAULT 'conversion', variants TEXT NOT NULL DEFAULT '["A","B"]', min_exposures INTEGER NOT NULL DEFAULT 50, status TEXT NOT NULL DEFAULT 'running', split TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (site_id, key));
CREATE TABLE IF NOT EXISTS experiment_exposures (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, key TEXT NOT NULL, variant TEXT NOT NULL, visitor_id TEXT NOT NULL DEFAULT '', converted INTEGER NOT NULL DEFAULT 0, revenue_cents INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS push_subscriptions (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, topic TEXT NOT NULL DEFAULT 'daily', endpoint TEXT NOT NULL, p256dh TEXT NOT NULL DEFAULT '', auth TEXT NOT NULL DEFAULT '', tz_offset INTEGER NOT NULL DEFAULT 0, last_ok_at TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_endpoint ON push_subscriptions(site_id, endpoint, topic);
CREATE TABLE IF NOT EXISTS reminders (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, topic TEXT NOT NULL, hour INTEGER NOT NULL DEFAULT 9, minute INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '/', channel TEXT NOT NULL DEFAULT 'push', active INTEGER NOT NULL DEFAULT 1, last_run_day TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS newsletter_subs (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, email TEXT NOT NULL, topic TEXT NOT NULL DEFAULT 'daily', status TEXT NOT NULL DEFAULT 'pending', confirm_token TEXT NOT NULL DEFAULT '', unsub_token TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, confirmed_at TEXT NOT NULL DEFAULT '', unsubscribed_at TEXT NOT NULL DEFAULT '');
CREATE UNIQUE INDEX IF NOT EXISTS idx_newsletter_email ON newsletter_subs(site_id, email, topic);
CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, path TEXT NOT NULL, author TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'visible', like_count INTEGER NOT NULL DEFAULT 0, reply_to TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS share_records (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, path TEXT NOT NULL DEFAULT '/', channel TEXT NOT NULL DEFAULT '', visitor_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', page TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ticket_messages (id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, site_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'visitor', body TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS request_rules (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', rule TEXT NOT NULL, action TEXT NOT NULL DEFAULT '403', active INTEGER NOT NULL DEFAULT 1, hits INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS site_domains (site_id TEXT NOT NULL, domain TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'main', status TEXT NOT NULL DEFAULT 'bound', created_at TEXT NOT NULL, PRIMARY KEY (site_id, domain));
CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, site_id TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '{}', result TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS site_store_state (site_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, shards INTEGER NOT NULL DEFAULT 1, note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS site_store_shards (site_id TEXT NOT NULL, shard INTEGER NOT NULL, rows INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (site_id, shard));
CREATE TABLE IF NOT EXISTS stealth_map (site_id TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'off', aliases TEXT NOT NULL DEFAULT '{}', old_aliases TEXT NOT NULL DEFAULT '[]', seed TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS game_sources (site_id TEXT NOT NULL, game TEXT NOT NULL, sources TEXT NOT NULL DEFAULT '[]', meta TEXT NOT NULL DEFAULT '{}', board TEXT NOT NULL DEFAULT '{}', records TEXT NOT NULL DEFAULT '[]', playable INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (site_id, game));
CREATE TABLE IF NOT EXISTS game_scores (site_id TEXT NOT NULL, game TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'all', visitor_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', score INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (site_id, game, scope, visitor_id));
CREATE TABLE IF NOT EXISTS game_saves (site_id TEXT NOT NULL, game TEXT NOT NULL, visitor_id TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL, PRIMARY KEY (site_id, game, visitor_id));
CREATE TABLE IF NOT EXISTS game_records (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, game TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', owner_key TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS engines (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', token TEXT NOT NULL DEFAULT '', permission TEXT NOT NULL DEFAULT 'publish', created_at TEXT NOT NULL);
`;

const ALL_TABLES = ['sites', 'pages', 'theme_files', 'versions', 'published_pages', 'published_meta', 'issues', 'tokens', 'trash', 'audit_log',
  'indexnow_queue', 'site_assets', 'page_fp', 'page_fp_log', 'lang_codes', 'lang_paths', 'confirmations', 'locks', 'notify_log',
  'members', 'member_sessions', 'plans', 'credit_ledger', 'checkin_days', 'orders', 'subscriptions', 'ai_tools', 'ai_jobs',
  'stats_daily', 'experiments', 'experiment_exposures', 'push_subscriptions', 'reminders', 'newsletter_subs', 'comments', 'share_records',
  'tickets', 'ticket_messages', 'request_rules', 'site_domains', 'migrations', 'site_store_state', 'site_store_shards', 'stealth_map',
  'game_sources', 'game_scores', 'game_saves', 'game_records', 'engines'];

export async function resetDb(): Promise<void> {
  for (const t of ALL_TABLES) {
    await E.DB.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  for (const stmt of [...SCHEMA.split(';'), ...SCHEMA_V02.split(';')].map((s) => s.trim()).filter(Boolean)) {
    await E.DB.prepare(stmt).run();
  }
  // KV 清空（按前缀列不全，v0.1 忽略；测试用唯一站点 id/域名）
  void E.KV.list({ limit: 1 });
}

/** 调 MCP JSON-RPC：返回 { status, body } */
export async function rpc(method: string, params: Record<string, unknown> = {}, token: string | null = null, fetcher?: Fetcher): Promise<{ status: number; body: any }> {
  const f = fetcher ?? (await import('cloudflare:test')).SELF;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await f.fetch('https://engine.local/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const text = await res.text();
  let body: any = text;
  try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { status: res.status, body };
}

/** 调工具：返回 { ok, data, text } */
export async function callTool(name: string, args: Record<string, unknown> = {}, token = 'dev-token', fetcher?: Fetcher): Promise<{ ok: boolean; data: any; text: string }> {
  const r = await rpc('tools/call', { name, arguments: args }, token, fetcher);
  if (r.status !== 200) return { ok: false, data: r.body, text: JSON.stringify(r.body) };
  const result = r.body?.result;
  const text = result?.content?.[0]?.text ?? '';
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* keep text */ }
  return { ok: !result?.isError, data, text };
}

export function directCtx(permission: ToolCallContext['permission'] = 'publish', actor = 'test'): ToolCallContext {
  return { env: E, permission, actor };
}

/** 从错误结果里取 code */
export function errCode(res: { data: any }): string {
  return String(res.data?.code ?? '');
}

/** 站点请求（按 Host 路由） */
export async function siteFetch(domain: string, path = '/', init: RequestInit = {}): Promise<Response> {
  const { SELF } = await import('cloudflare:test');
  const headers = new Headers(init.headers ?? {});
  // 用自定义头传 Host 不可靠（Workers 下 host 由 URL 决定）：用 URL host + 读不到站点时回落
  const url = `https://${domain}${path}`;
  return SELF.fetch(url, { ...init, headers });
}

/** 直接按 host 调 handleSiteRequest（绕开测试夹具的域名路由限制） */
export async function siteRequest(domain: string, path = '/', init: RequestInit = {}): Promise<Response> {
  const { handleSiteRequest } = await import('../src/runtime');
  const url = new URL(`https://${domain}${path}`);
  const req = new Request(url.toString(), init);
  // 让 request.url 与 url（带查询串）一致：Request(url) 已包含 search
  return handleSiteRequest(req, E, { url });
}
