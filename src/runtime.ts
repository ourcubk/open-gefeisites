// 站点运行时：按 Host 路由（优先线上已发布版本）→ 渲染主题 → 输出页面/内置文件/资源
import type { Env, PageRow, SiteRow } from './types';
import { parseJson } from './types';
import { getSettings } from './db';
import { renderPage, DEFAULT_LAYOUT } from './render/context';
import { buildAll, isFileLikePath } from './render/builtin';
import { THEME_PREFIX } from './paths';
import { verifyPreview, PREVIEW_TTL_MS } from './publish';

interface PublishedMeta {
  version: number;
  published_at: string;
  builtin: { robots?: string; sitemap?: string; llms?: string; llms_full?: string; rss?: string; verify?: Record<string, string> };
  redirects: Record<string, { status: number; to: string }>;
  gone: string[];
}

const HTML_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'cache-control': 'public, max-age=0, must-revalidate',
};

function notFound(description: string, preview = false): Response {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, follow"><title>404 Not Found</title><meta name="description" content="${escapeAttr(description)}"></head><body><h1>404 Not Found</h1><p>${escapeAttr(description)}</p><p><a href="/">Back to home</a></p></body></html>`;
  return new Response(body, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', ...(preview ? { 'x-preview': '1' } : {}) } });
}
function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function handleSiteRequest(request: Request, env: Env, opts: { preview?: boolean; site?: SiteRow; url: URL }): Promise<Response> {
  const url = opts.url;
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  // 找站点：预览走 ?site= / 由 preview 路由传入；线上按 Host
  let site = opts.site ?? null;
  let preview = opts.preview ?? false;
  if (!preview && path.startsWith('/__preview/')) preview = true;
  if (!site) {
    site = await env.DB.prepare('SELECT * FROM sites WHERE domain = ? OR domain = ? LIMIT 1').bind(host, host.replace(/^www\./, '')).first<SiteRow>();
  }
  if (!site) {
    return new Response('Not Found: no site for host ' + host, { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  const settings = getSettings(site);

  // 预览：/__preview/<siteId>/<path>?exp=...&sig=...
  if (preview) {
    const m = path.match(/^\/__preview\/([^/]+)(\/.*)?$/);
    if (!m) return new Response('Not Found', { status: 404 });
    const siteId = m[1];
    const innerPath = m[2] || '/';
    const exp = Number(url.searchParams.get('exp') ?? 0);
    const sig = url.searchParams.get('sig') ?? '';
    const secret = previewSecret(env);
    const v = await verifyPreview(secret, siteId, innerPath, exp, sig);
    if (!v.ok) {
      const msg = v.reason === 'expired' ? '预览链接已过期（有效期 1 小时），请重新调用 preview 获取' : '预览链接签名无效';
      return new Response(msg, { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (site.id !== siteId) return new Response('预览站点不匹配', { status: 403 });
    return servePreviewPage(env, site, settings, innerPath, url);
  }

  // 线上：取已发布版本
  const meta = await readPublishedMeta(env, site.id);
  if (!meta || !meta.version) return notFound('This site has not been published yet.', false);

  // 带签名的页内链接（仅预览模式）；线上直接读 published_pages

  // 主题静态资源：/_theme/style.css、/_theme/script.js（读已发布版本快照里的主题）
  if (path.startsWith(THEME_PREFIX)) {
    const file = path.slice(THEME_PREFIX.length);
    if (file === 'style.css' || file === 'script.js') {
      const theme = await readPublishedTheme(env, meta.version, site.id);
      const content = theme[file];
      if (content === undefined) return notFound('Theme file not found', false);
      const ct = file.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8';
      return new Response(content, { status: 200, headers: { 'content-type': ct, 'cache-control': 'public, max-age=300' } });
    }
    return notFound('Theme file not found', false);
  }

  // 内置文件
  if (path === '/robots.txt') return new Response(meta.builtin.robots ?? '', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (path === '/sitemap.xml') return new Response(meta.builtin.sitemap ?? '', { status: 200, headers: { 'content-type': 'application/xml; charset=utf-8' } });
  if (path === '/llms.txt') return new Response(meta.builtin.llms ?? '', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (path === '/llms-full.txt') {
    if (!meta.builtin.llms_full) return notFound('llms-full.txt 未开启', false);
    return new Response(meta.builtin.llms_full, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  if (path === '/rss.xml') {
    if (!meta.builtin.rss) return notFound('RSS 未开启', false);
    return new Response(meta.builtin.rss, { status: 200, headers: { 'content-type': 'application/rss+xml; charset=utf-8' } });
  }
  const verify = meta.builtin.verify ?? {};
  if (verify[path] !== undefined) return new Response(verify[path], { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (path === '/favicon.ico') return new Response(null, { status: 404 });
  if (path === '/favicon.svg' || path === '/favicon.png' || path === '/favicon-96.png') {
    const icon = settings.site_icon;
    if (typeof icon === 'string' && icon) {
      if (icon.startsWith('data:')) {
        const m = icon.match(/^data:([^;]+);base64,(.*)$/);
        if (m) return new Response(base64ToBytes(m[2]), { status: 200, headers: { 'content-type': m[1], 'cache-control': 'public, max-age=86400' } });
      }
      return new Response(null, { status: 302, headers: { location: icon } });
    }
    return new Response(null, { status: 404 });
  }
  if (path === '/manifest.webmanifest') {
    return new Response(JSON.stringify({ name: site.name || site.domain, short_name: site.name || site.domain, start_url: '/', display: 'standalone', icons: [] }), { status: 200, headers: { 'content-type': 'application/manifest+json' } });
  }
  // 重定向 / gone
  const cleanPath = normalizePathLite(path);
  for (const key of [cleanPath, cleanPath + '/']) {
    const r = meta.redirects?.[key];
    if (r) return new Response(null, { status: r.status, headers: { location: r.to } });
  }
  if ((meta.gone ?? []).includes(cleanPath)) return new Response('410 Gone', { status: 410, headers: { 'content-type': 'text/plain; charset=utf-8' } });

  // 页面（精确匹配，去掉尾斜杠再找）
  const page = await env.DB.prepare('SELECT * FROM published_pages WHERE site_id = ? AND path = ? AND version > 0').bind(site.id, cleanPath).first<PageRow>();
  if (!page) return notFound(String(settings.not_found_description ?? 'The page you are looking for does not exist.'), false);
  // .md 镜像（?format=md 或 路径.md 的约定）：v0.1 仅返回纯文本
  if (url.searchParams.get('format') === 'md') {
    return new Response(pageToMarkdown(page), { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' } });
  }
  const theme = await readPublishedTheme(env, meta.version, site.id);
  const html = renderPage({
    site, settings, baseUrl: `https://${site.domain}`, page, allPages: await readPublishedPages(env, site.id, meta.version),
    theme, lang: site.lang, build: meta.version, preview: false,
  });
  return new Response(html, { status: 200, headers: HTML_HEADERS });
}

function normalizePathLite(p: string): string {
  let s = p || '/';
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s || '/';
}

function previewSecret(env: Env): string {
  return env.ADMIN_PASSWORD || 'open-gefeisites-dev-secret';
}

async function servePreviewPage(env: Env, site: SiteRow, settings: Record<string, unknown>, innerPath: string, url: URL): Promise<Response> {
  const clean = normalizePathLite(innerPath);
  const exp = url.searchParams.get('exp') ?? '';
  const sig = url.searchParams.get('sig') ?? '';
  const qs = `?exp=${encodeURIComponent(exp)}&sig=${encodeURIComponent(sig)}`;
  if (innerPath.endsWith('/style.css') || innerPath === '/style.css') {
    const f = await env.DB.prepare("SELECT content FROM theme_files WHERE site_id = ? AND path = 'style.css'").bind(site.id).first<{ content: string }>();
    if (!f) return new Response('', { status: 404 });
    return new Response(interpolateCss(f.content, site, settings), { status: 200, headers: { 'content-type': 'text/css; charset=utf-8', 'x-preview': '1' } });
  }
  if (innerPath.endsWith('/script.js') || innerPath === '/script.js') {
    const f = await env.DB.prepare("SELECT content FROM theme_files WHERE site_id = ? AND path = 'script.js'").bind(site.id).first<{ content: string }>();
    if (!f) return new Response('', { status: 404 });
    return new Response(f.content, { status: 200, headers: { 'content-type': 'application/javascript; charset=utf-8', 'x-preview': '1' } });
  }
  const pages = await readWorkingPages(env, site.id);
  const theme = await readWorkingTheme(env, site.id);
  const page = pages.find((p) => p.path === clean);
  if (!page) {
    return notFound(String(settings.not_found_description ?? 'The page you are looking for does not exist.'), true);
  }
  let html = renderPage({
    site, settings, baseUrl: '', page, allPages: pages.map((p) => ({ ...p, status: 'ready' })), theme, lang: site.lang, build: null, preview: true,
  });
  // 预览内资源路径改写：/_theme/style.css → /__preview/<id>/style.css?exp&sig
  const prefix = `${url.origin}/__preview/${site.id}`;
  html = html
    .replace(/(["'(])\/_theme\/(style\.css|script\.js)(["')])/g, (_m, a, f, b) => `${a}${prefix}/${f}${qs.replace('?', '?')}${b}`)
    .replace(/href="\/(?!#|__|\/)/g, `href="${prefix}/`)
    .replace(/src="\/(?!#|__|\/)/g, `src="${prefix}/`);
  // 把相对链接里的 query 参数带上：href="/__preview/id/about" → href="/__preview/id/about?exp&sig"
  html = html.replace(new RegExp(`(href|src)="(${escapeRegExp(prefix)}/[^"?#]*)(")`, 'g'), (_m, attr, u, end) => `${attr}="${u}${qs.replace('?', '?')}"${end.replace('"', '')}`);
  return new Response(html, { status: 200, headers: { ...HTML_HEADERS, 'cache-control': 'no-store', 'x-preview': '1' } });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 预览里 style.css 可能写成 /_theme/style.css 或内联；此处只做简单变量替换（style.css 不需要模板变量） */
function interpolateCss(css: string, _site: SiteRow, _settings: Record<string, unknown>): string {
  return css;
}

/** 读线上 meta（KV 缓存 60s，发布时会删缓存） */
export async function readPublishedMeta(env: Env, siteId: string): Promise<PublishedMeta | null> {
  const cacheKey = `pubmeta:${siteId}`;
  try {
    const cached = await env.KV.get(cacheKey, 'json');
    if (cached) return cached as PublishedMeta;
  } catch { /* ignore */ }
  const row = await env.DB.prepare('SELECT version, published_at, builtin, redirects, gone FROM published_meta WHERE site_id = ?').bind(siteId).first<{ version: number; published_at: string; builtin: string; redirects: string; gone: string }>();
  if (!row) return null;
  const meta: PublishedMeta = {
    version: row.version,
    published_at: row.published_at,
    builtin: parseJson(row.builtin, {}),
    redirects: parseJson(row.redirects, {}),
    gone: parseJson(row.gone, []),
  };
  await env.KV.put(cacheKey, JSON.stringify(meta), { expirationTtl: 60 }).catch(() => {});
  return meta;
}

export async function readPublishedPages(env: Env, siteId: string, _version?: number): Promise<PageRow[]> {
  const res = await env.DB.prepare('SELECT * FROM published_pages WHERE site_id = ? AND version > 0 ORDER BY path').bind(siteId).all<PageRow>();
  // published_pages 无 status 列，线上页面一律视为 published（否则模板里的 pages/posts 列表会被 status 过滤掉）
  return (res.results ?? []).map((r) => ({ ...r, status: 'ready' as PageRow['status'] }));
}

/** 线上主题：从指定版本快照取（version 不传时取 published_meta.version） */
export async function readPublishedTheme(env: Env, version: number, siteId: string): Promise<Record<string, string>> {
  const v = await env.DB.prepare('SELECT * FROM versions WHERE site_id = ? AND number = ?').bind(siteId, version).first<{ id: string; site_id: string; number: number; drive: string; snapshot: string | null; chunk_count: number; kv_key: string }>();
  if (!v) return { 'layout.html': DEFAULT_LAYOUT };
  const { loadSnapshot } = await import('./publish');
  const snap = await loadSnapshot(env, { ...v, byte_size: 0, pages_count: 0, summary: '', diff: '', created_at: '', created_by: '' });
  return snap.theme ?? { 'layout.html': DEFAULT_LAYOUT };
}

export async function readWorkingPages(env: Env, siteId: string): Promise<PageRow[]> {
  const res = await env.DB.prepare('SELECT * FROM pages WHERE site_id = ? AND deleted_at IS NULL ORDER BY path').bind(siteId).all<PageRow>();
  return res.results ?? [];
}
export async function readWorkingTheme(env: Env, siteId: string): Promise<Record<string, string>> {
  const res = await env.DB.prepare('SELECT path, content FROM theme_files WHERE site_id = ?').bind(siteId).all<{ path: string; content: string }>();
  const out: Record<string, string> = {};
  for (const r of res.results ?? []) out[r.path] = r.content;
  if (!out['layout.html']) out['layout.html'] = DEFAULT_LAYOUT;
  return out;
}

/** 页面 markdown 镜像（?format=md） */
export function pageToMarkdown(page: PageRow): string {
  const content = parseJson<Record<string, unknown>>(page.content, {});
  const lines: string[] = [];
  lines.push(`# ${page.title}`);
  if (page.description) lines.push('', `> ${page.description}`);
  const bodyHtml = content.html !== undefined && content.html !== '' ? String(content.html) : page.body;
  lines.push('', htmlToMarkdownish(bodyHtml));
  return lines.join('\n').trim() + '\n';
}

function htmlToMarkdownish(html: string): string {
  return html
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n')
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n')
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
    .replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, '\n$1\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export { THEME_PREFIX, PREVIEW_TTL_MS, isFileLikePath, buildAll };

