// P1 模块：IndexNow / ads.txt / 自定义 404 / gone / .md 镜像 / verify 文件 / AI 爬虫放行 / 图标
// 纯函数为主，runtime / publish / check / tools 共用；无全局状态（Workers 隔离安全）
import type { Env, PageRow, SiteRow } from '../types';
import { nowIso, uid } from '../types';

// ---------------- IndexNow ----------------
export const INDEXNOW_ENDPOINTS: Record<string, string> = {
  bing: 'https://api.indexnow.org/indexnow',
  yandex: 'https://yandex.com/indexnow',
  naver: 'https://searchadvisor.naver.com/indexnow',
};

export interface IndexNowResult {
  engine: string;
  status: number;
  ok: boolean;
  message: string;
}

/** 逐家推送；202=已收到，200=已更新，其他按失败记录 */
export async function pushIndexNow(env: Env, host: string, urls: string[], key: string, keyLocation: string): Promise<IndexNowResult[]> {
  const f = env.__TEST_FETCH__ ?? fetch;
  const out: IndexNowResult[] = [];
  if (!urls.length) return out;
  // 单次最多 10000；按批推
  const payload = JSON.stringify({ host, key, keyLocation, urlList: urls.slice(0, 10000) });
  for (const [engine, endpoint] of Object.entries(INDEXNOW_ENDPOINTS)) {
    try {
      const res = await f(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: payload,
      });
      const status = res.status;
      const ok = status === 200 || status === 202;
      out.push({ engine, status, ok, message: ok ? (status === 202 ? '已收到，密钥待验证（正常）' : '已更新') : `HTTP ${status}` });
      if (status === 403 || status === 429) {
        // 403: 密钥问题/被拒；429: 限流 → 其余家不追加重推（共享同一批名单）
      }
    } catch (e) {
      out.push({ engine, status: 0, ok: false, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/** 生成/读取站点 IndexNow 密钥（host+key.txt） */
export async function siteIndexNowKey(env: Env, site: SiteRow): Promise<string> {
  const kvKey = `indexnow:key:${site.id}`;
  const cached = await env.KV.get(kvKey).catch(() => null);
  if (cached) return cached;
  const k = randomKey(32);
  await env.KV.put(kvKey, k).catch(() => {});
  return k;
}

function randomKey(len: number): string {
  const chars = 'abcdef0123456789';
  const arr = crypto.getRandomValues(new Uint8Array(len));
  return [...arr].map((b) => chars[b % chars.length]).join('');
}

/** 发布后把变更 URL 入队（KV 也存一份，D1 不可用时能恢复） */
export async function enqueueIndexNow(env: Env, site: SiteRow, urls: string[], host?: string): Promise<number> {
  if (!urls.length) return 0;
  const h = host || site.domain;
  const now = nowIso();
  const stmts = urls.map((u) =>
    env.DB.prepare(
      'INSERT INTO indexnow_queue (id, site_id, url, host, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(site_id, url, host) DO UPDATE SET status=\'pending\', updated_at=excluded.updated_at',
    ).bind(uid('ixn'), site.id, u, h, 'pending', now, now),
  );
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  await env.KV.put(`indexnow:queue:${site.id}`, JSON.stringify({ host: h, urls, at: now }), { expirationTtl: 86400 * 3 }).catch(() => {});
  return urls.length;
}

/** 推 IndexNow：设置开关 + 队列记录 + 逐家推送；幂等（同 URL 不重复 pending） */
export async function runIndexNow(env: Env, site: SiteRow, opts: { urls?: string[]; key_only?: boolean; force?: boolean } = {}): Promise<{ enabled: boolean; pushed: number; results: IndexNowResult[]; urls: string[] }> {
  const settings = parseJsonLite(site.settings);
  const enabled = opts.force === true || settings.indexnow === true;
  const key = await siteIndexNowKey(env, site);
  if (!enabled) return { enabled: false, pushed: 0, results: [], urls: [] };
  let urls = opts.urls?.filter(Boolean) ?? [];
  if (!urls.length) {
    const rows = await env.DB.prepare("SELECT url FROM indexnow_queue WHERE site_id = ? AND status IN ('pending','failed','throttled') ORDER BY created_at LIMIT 1000").bind(site.id).all<{ url: string }>();
    urls = (rows.results ?? []).map((r) => r.url);
  }
  urls = [...new Set(urls)];
  if (!urls.length) return { enabled: true, pushed: 0, results: [], urls: [] };
  const keyLocation = `https://${site.domain}/${key}.txt`;
  const results = await pushIndexNow(env, site.domain, urls, key, keyLocation);
  const now = nowIso();
  const anyOk = results.some((r) => r.ok);
  const throttled = results.some((r) => r.status === 429);
  const status = anyOk ? 'sent' : (throttled ? 'throttled' : 'failed');
  const engines = JSON.stringify(Object.fromEntries(results.map((r) => [r.engine.toLowerCase(), String(r.status)])));
  for (const u of urls) {
    await env.DB.prepare('UPDATE indexnow_queue SET status=?, attempts=attempts+1, engines=?, updated_at=? WHERE site_id=? AND url=? AND host=?')
      .bind(status, engines, now, site.id, u, site.domain).run().catch(() => {});
  }
  void (0 as unknown as PageRow);
  return { enabled: true, pushed: urls.length, results, urls };
}

function parseJsonLite(s: string): Record<string, unknown> {
  try { return JSON.parse(s || '{}'); } catch { return {}; }
}

// ---------------- verify_files（含 P1 的验证文件与 P7/P9/P12 兼容） ----------------
const VERIFY_FILE_ALLOW = [
  /^\/google[0-9a-f]{8,}\.html$/i,
  /^\/BingSiteAuth\.xml$/,
  /^\/yandex_[0-9a-f]+\.html$/i,
  /^\/naver[0-9a-zA-Z]+\.html$/,
  /^\/\.well-known\/security\.txt$/,
  /^\/\.well-known\/apple-developer-merchantid-domain-association$/,
  /^\/\.well-known\/apple-app-site-association$/,
  /^\/\.well-known\/assetlinks\.json$/,
  /^\/[a-z0-9._-]+\.txt$/i,
];

export function isAllowedVerifyFile(path: string): boolean {
  const p = path.startsWith('/') ? path : '/' + path;
  if (p.includes('..')) return false;
  if (VERIFY_FILE_ALLOW.some((re) => re.test(p))) return true;
  return false;
}

export function sanitizeVerifyContent(content: string): { ok: boolean; reason?: string } {
  if (content.length > 32 * 1024) return { ok: false, reason: '验证文件太大（最多 32KB）' };
  if (/<script\b|on\w+\s*=|javascript:/i.test(content)) return { ok: false, reason: '验证文件不能包含脚本或事件属性' };
  return { ok: true };
}

/** 按顺序返回值（CSP 沙箱保护），不存在 null */
export function lookupVerifyFile(path: string, verify: Record<string, string> | undefined): string | null {
  if (!verify) return null;
  const p = path.startsWith('/') ? path : '/' + path;
  if (verify[p] !== undefined) return verify[p];
  if (p === '/.well-known/assetlinks.json') return verify[p] ?? null;
  return null;
}

// ---------------- ads.txt ----------------
export function normalizeAdsTxt(text: string): { text: string; lines: number } {
  const t = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const lines = t ? t.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length : 0;
  return { text: t, lines };
}

export function getAdsTxt(settings: Record<string, unknown>): { text: string | null; redirect: string | null } {
  const redirect = typeof settings.ads_txt_redirect === 'string' && settings.ads_txt_redirect.trim() ? settings.ads_txt_redirect.trim() : null;
  const raw = typeof settings.ads_txt === 'string' && settings.ads_txt.trim() ? settings.ads_txt.trim() : null;
  return { text: raw, redirect };
}

// ---------------- 404 / gone ----------------
export function isGonePath(path: string, gone: string[] | undefined): boolean {
  if (!gone?.length) return false;
  const p = path || '/';
  for (const g of gone) {
    if (!g) continue;
    if (g.endsWith('/*')) {
      const prefix = g.slice(0, -1);
      if (p === prefix || p.startsWith(prefix)) return true;
    } else if (g === p || g === p.replace(/\/+$/, '') || g + '/' === p) {
      return true;
    }
  }
  return false;
}

export function normalizeGonePaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== 'string' || !v.trim()) continue;
    let p = v.trim().split('?')[0];
    if (!p.startsWith('/')) p = '/' + p;
    p = p.replace(/\/{2,}/g, '/');
    if (p.length > 1 && p.endsWith('/') && !p.endsWith('/*')) p = p.slice(0, -1);
    if (!out.includes(p)) out.push(p);
  }
  return out.slice(0, 500);
}

export function notFoundDescription(settings: Record<string, unknown>, pageDesc?: string): string {
  const raw = settings.not_found_description;
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 300);
  return pageDesc || (typeof settings.site_description === 'string' ? settings.site_description : '') || 'The page you are looking for does not exist.';
}

export function goneDescription(settings: Record<string, unknown>): string {
  return notFoundDescription(settings);
}

// ---------------- .md 镜像路由 ----------------
export function isMarkdownMirrorPath(path: string): boolean {
  if (path === '/index.md') return true;
  if (path.endsWith('//.md')) return true;
  if (path.length > 3 && path.endsWith('.md')) return true;
  // 首页 .md 镜像：/ 在 Accept: text/markdown 时由 runtime 处理；/index.md 也指首页
  return false;
}

/** 把 .md 镜像路径还原成页面路径 */
export function markdownMirrorToPagePath(path: string, siteLang?: string): string {
  if (path === '/index.md') return '/';
  let p = path.replace(/\.md$/, '');
  if (!p || p === '/') return '/';
  if (p.endsWith('/index')) p = p.slice(0, -'/index'.length) || '/';
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p || '/';
}

// ---------------- AI 爬虫放行检查 ----------------
export const AI_CRAWLERS = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-Web', 'PerplexityBot', 'Google-Extended', 'Applebot-Extended'];

export function aiCrawlersStatus(robotsTxt: string): { blocked: string[]; blocked_all: boolean } {
  const blocked: string[] = [];
  // 解析每个 User-agent 组的 Disallow
  const lines = robotsTxt.split(/\r?\n/);
  let currentAgents: string[] = [];
  let disallowAll = false;
  const flush = () => {
    if (disallowAll) for (const a of currentAgents) if (AI_CRAWLERS.some((c) => c.toLowerCase() === a.toLowerCase())) blocked.push(a);
    currentAgents = [];
    disallowAll = false;
  };
  for (const raw of lines) {
    const ln = raw.trim();
    if (!ln || ln.startsWith('#')) continue;
    const m = ln.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const v = m[2].trim();
    if (k === 'user-agent') {
      if (currentAgents.length && disallowAll) flush();
      currentAgents.push(v);
    } else if (k === 'disallow') {
      if (v === '/' || v === '/*') disallowAll = true;
    } else if (k === 'allow' && currentAgents.length) {
      // allow 某路径不影响整站判断
    }
  }
  flush();
  // User-agent: * Disallow: /
  const starBlock = /^\s*User-agent:\s*\*\s*$(?:(?!^\s*User-agent:)[\s\S])*?^\s*Disallow:\s*\/\s*$/m.test(robotsTxt);
  return { blocked, blocked_all: starBlock };
}

// ---------------- 图标链接输出（{{@icon}} / {{@head}}） ----------------
export function brandIconLinks(settings: Record<string, unknown>): string {
  const brand = (settings.brand ?? {}) as Record<string, unknown>;
  const icon = typeof settings.site_icon === 'string' ? settings.site_icon : '';
  const links: string[] = [];
  // v0.1 图标全集（brand_set 生成或默认）
  const hasBrand = brand && Object.keys(brand).length > 0;
  if (hasBrand) {
    links.push(`<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">`);
    links.push(`<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">`);
    links.push(`<link rel="icon" type="image/png" sizes="96x96" href="/favicon-96.png">`);
    links.push(`<link rel="icon" type="image/svg+xml" href="/favicon.svg">`);
    links.push(`<link rel="apple-touch-icon" href="/apple-touch-icon.png">`);
  } else if (icon) {
    const esc = icon.replace(/"/g, '&quot;');
    links.push(`<link rel="icon" href="${esc}">`);
    links.push(`<link rel="icon" type="image/svg+xml" href="${esc}">`);
  } else {
    links.push(`<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">`);
    links.push(`<link rel="icon" type="image/png" sizes="96x96" href="/favicon-96.png">`);
  }
  return links.join('\n');
}

export function brandOgImage(settings: Record<string, unknown>): { url: string; width?: number; height?: number; alt?: string } {
  const brand = (settings.brand ?? {}) as Record<string, unknown>;
  const logo = typeof settings.site_logo === 'string' ? settings.site_logo : '';
  const share = typeof brand.share_image === 'string' ? brand.share_image : '';
  const url = logo || share || '';
  const alt = typeof brand.share_alt === 'string' ? brand.share_alt : '';
  return { url, alt };
}

/** sitemap / 路由里的 favicon 相关路径 */
export const BRAND_PATH_TO_FILE: Record<string, string> = {
  '/favicon.ico': 'favicon.ico',
  '/favicon-32.png': 'favicon-32.png',
  '/favicon-96.png': 'favicon-96.png',
  '/favicon.svg': 'favicon.svg',
  '/apple-touch-icon.png': 'apple-touch-icon.png',
  '/og.png': 'og.png',
  '/manifest-icon-192.png': 'manifest-icon-192.png',
  '/manifest-icon-512.png': 'manifest-icon-512.png',
  '/icon-192.png': 'manifest-icon-192.png',
  '/icon-512.png': 'manifest-icon-512.png',
};

export type AnyRow = PageRow;
