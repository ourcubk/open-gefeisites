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

export async function resetDb(): Promise<void> {
  for (const t of ['sites', 'pages', 'theme_files', 'versions', 'published_pages', 'published_meta', 'issues', 'tokens', 'trash', 'audit_log']) {
    await E.DB.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  }
  for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) {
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
  return handleSiteRequest(new Request(url.toString(), init), E, { url });
}
