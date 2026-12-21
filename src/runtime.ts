// 站点运行时：按 Host 路由（优先线上已发布版本）→ 渲染主题 → 输出页面/内置文件/资源
import type { Env, PageRow, SiteRow } from './types';
import { parseJson, sha256Hex, nowIso } from './types';
import { getSettings } from './db';
import { renderPage, DEFAULT_LAYOUT } from './render/context';
import { buildArchivePages } from './render/archives';
import { buildAll, isFileLikePath } from './render/builtin';
import { THEME_PREFIX } from './paths';
import { verifyPreview, PREVIEW_TTL_MS } from './publish';
import {
  getAdsTxt, isGonePath, notFoundDescription, markdownMirrorToPagePath, isMarkdownMirrorPath, lookupVerifyFile,
  siteIndexNowKey, normalizeGonePaths, BRAND_PATH_TO_FILE,
} from './feat/seo';
import { normalizeLanguages, caseFixRedirect, defaultLangRootRedirect, matchLangPrefix } from './feat/lang';

interface PublishedMeta {
  version: number;
  published_at: string;
  builtin: {
    robots?: string; sitemap?: string; llms?: string; llms_full?: string; rss?: string;
    verify?: Record<string, string>;
    langs?: Record<string, { sitemap?: string; rss?: string }>;
  };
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
function gonePage(description: string, preview = false): Response {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex, follow"><title>410 Gone</title></head><body><h1>410 Gone</h1><p>${escapeAttr(description)}</p><p><a href="/">Back to home</a></p></body></html>`, { status: 410, headers: { 'content-type': 'text/html; charset=utf-8', ...(preview ? { 'x-preview': '1' } : {}) } });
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

function isHtmlRequest(request: Request): boolean {
  const a = request.headers.get('accept') ?? '';
  return !a || a.includes('text/html') || a.includes('*/*');
}

/** 线上主入口：按 Host 找站（主域名/other_domains/语言域名/图片桶 img.<domain>） */
export async function findSiteByHost(env: Env, host: string): Promise<{ site: SiteRow; role: 'main' | 'other' | 'lang' | 'img' } | null> {
  const h = host.toLowerCase();
  const bare = h.replace(/^www\./, '');
  const exact = await env.DB.prepare('SELECT * FROM sites WHERE domain = ? OR domain = ? LIMIT 1').bind(h, bare).first<SiteRow>();
  if (exact) return { site: exact, role: 'main' };
  // other_domains
  const others = await env.DB.prepare("SELECT * FROM site_domains WHERE domain = ? OR domain = ? LIMIT 1").bind(h, bare).first<{ site_id: string; role: string }>();
  if (others) {
    const s = await env.DB.prepare('SELECT * FROM sites WHERE id = ?').bind(others.site_id).first<SiteRow & { settings?: string }>();
    // site_domains 里 role=main 的域名作为主域名别名直接服务（如 workers.dev 预览域 + 已绑定自定义域），不 301
    if (s) return { site: s, role: (others.role === 'lang' ? 'lang' : others.role === 'main' ? 'main' : 'other') };
  }
  // settings.other_domains / languages（兼容未写 site_domains 表的）
  const all = await env.DB.prepare('SELECT * FROM sites').all<SiteRow>();
  for (const s of all.results ?? []) {
    const st = getSettings(s);
    const od = Array.isArray(st.other_domains) ? st.other_domains.map((x) => String(x).toLowerCase()) : [];
    if (od.includes(bare) || od.includes(h)) return { site: s, role: 'other' };
    const langs = Array.isArray(st.languages) ? (st.languages as Array<{ host?: string; mode?: string }>) : [];
    for (const l of langs) {
      if (l.host && l.host.toLowerCase() === bare) return { site: s, role: 'lang' };
    }
    if (bare.startsWith('img.')) {
      const base = bare.slice(4);
      if (s.domain === base) return { site: s, role: 'img' };
    }
  }
  const img = bare.startsWith('img.') ? await env.DB.prepare('SELECT * FROM sites WHERE domain = ?').bind(bare.slice(4)).first<SiteRow>() : null;
  if (img) return { site: img, role: 'img' };
  return null;
}

/** 资源（R2）直出：/_assets/<key>；cache-control 长缓存 */
export async function serveAsset(env: Env, siteId: string, key: string): Promise<Response> {
  try {
    if (!env.R2) return new Response('Not Found', { status: 404 });
    // 兼容两种 key：site_assets.key（brand/… 或 assets/<siteId>/<path>）与原样 key
    let obj = await env.R2.get(key);
    if (!obj && !key.startsWith('assets/') && !key.startsWith('brand/')) obj = await env.R2.get(assetR2Key(siteId, '/' + key));
    if (!obj) return new Response('Not Found', { status: 404 });
    const ct = obj.httpMetadata?.contentType || guessAssetType(key);
    const headers: Record<string, string> = {
      'content-type': ct,
      'cache-control': 'public, max-age=86400, immutable',
      'etag': obj.httpEtag,
      'x-content-type-options': 'nosniff',
    };
    if (ct.startsWith('image/svg')) headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'";
    void siteId;
    return new Response(obj.body, { status: 200, headers });
  } catch {
    return new Response('Not Found', { status: 404 });
  }
}

/** 图片桶：img.<domain>/<key> → R2 直接发（site_assets 或 assets/ 前缀下） */
async function serveImgBucket(env: Env, site: SiteRow, path: string): Promise<Response> {
  const key = assetR2Key(site.id, path);
  return serveAsset(env, site.id, key);
}

function assetR2Key(siteId: string, path: string): string {
  const p = path.startsWith('/') ? path : '/' + path;
  return `assets/${siteId}${p}`;
}

export async function handleSiteRequest(request: Request, env: Env, opts: { preview?: boolean; site?: SiteRow; url: URL; role?: string }): Promise<Response> {
  const url = opts.url;
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  // 找站点：预览走 ?site= / 由 preview 路由传入；线上按 Host
  let site = opts.site ?? null;
  let preview = opts.preview ?? false;
  let role = opts.role ?? 'main';
  if (!preview && path.startsWith('/__preview/')) preview = true;
  if (!site) {
    const found = await findSiteByHost(env, host);
    if (found) { site = found.site; role = found.role; }
  }
  if (!site) {
    return new Response('Not Found: no site for host ' + host, { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  const settings = getSettings(site);
  void request;

  // 预览：/__preview/<siteId>/<path>?exp=...&sig=...
  if (preview) {
    const m = path.match(/^\/__preview\/([^/]+)(\/.*)?$/);
    if (!m) return new Response('Not Found', { status: 404 });
    const siteId = m[1];
    const innerPath = m[2] || '/';
    const exp = Number(url.searchParams.get('exp') ?? 0);
    const sig = url.searchParams.get('sig') ?? '';
    const secret = env.ADMIN_PASSWORD;
    if (!secret) {
      return new Response('预览不可用：未配置 ADMIN_PASSWORD', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    const v = await verifyPreview(secret, siteId, innerPath, exp, sig);
    if (!v.ok) {
      const msg = v.reason === 'expired' ? '预览链接已过期（有效期 1 小时），请重新调用 preview 获取' : '预览链接签名无效';
      return new Response(msg, { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (site.id !== siteId) return new Response('预览站点不匹配', { status: 403 });
    return servePreviewPage(env, site, settings, innerPath, url);
  }

  // 图片桶：img.<domain>（P3）
  if (role === 'img') return serveImgBucket(env, site, path);

  // P3: 一次性素材上传（asset_upload_url 生成 token；PUT 文件到 /_assets/upload?token=…）
  if (path === '/_assets/upload') {
    if (request.method !== 'PUT' && request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    const token = url.searchParams.get('token') ?? '';
    const raw = await env.KV.get(`upload:${token}`);
    if (!raw) return new Response('Upload token invalid or expired', { status: 403 });
    const spec = JSON.parse(raw) as { site_id: string; path: string; content_type?: string; count?: number };
    if (spec.site_id !== site.id) return new Response('Token site mismatch', { status: 403 });
    const body = await request.arrayBuffer();
    const bytes = new Uint8Array(body);
    const ct = request.headers.get('content-type') || spec.content_type || guessAssetType(spec.path);
    const now = nowIso();
    if (!env.R2) return new Response(JSON.stringify({ error: 'R2 not bound', hint: '在 Cloudflare 开通 R2 并在 wrangler.toml 绑定 R2 bucket 后重试' }), { status: 503, headers: { 'content-type': 'application/json' } });
    // key 约定：assets/<siteId>/<path>（与 asset_put 一致），upload 的 path 不带前导 / 时归一化
    await env.R2.put(assetR2Key(site.id, spec.path.startsWith('/') ? spec.path : '/' + spec.path), bytes, { httpMetadata: { contentType: ct } });
    const pth = spec.path.startsWith('/') ? spec.path : '/' + spec.path;
    await env.DB.prepare('INSERT INTO site_assets (id, site_id, path, key, content_type, bytes, meta, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(site_id, path) DO UPDATE SET key=excluded.key, bytes=excluded.bytes, content_type=excluded.content_type, updated_at=excluded.updated_at').bind('ast_' + Date.now().toString(36), site.id, pth, assetR2Key(site.id, pth), ct, bytes.length, '{}', now, now).run().catch(() => {});
    return new Response(JSON.stringify({ ok: true, path: pth, bytes: bytes.length }), { status: 200, headers: { 'content-type': 'application/json' } });
  }

  // P3: 素材 /_assets/<key>（R2 直出）；/<key> 相对路径也映射到 assets/<siteId>/<key>
  if (path.startsWith('/_assets/')) {
    const key = decodeURIComponent(path.slice('/_assets/'.length)).replace(/^\/+/, '');
    if (key.includes('..')) return notFound(notFoundDescription(settings, String(settings.site_description ?? '')), false);
    const r = await serveAsset(env, site.id, key);
    if (r.status === 200) return r;
    const key2 = assetR2Key(site.id, '/' + key);
    const r2 = await serveAsset(env, site.id, key2);
    if (r2.status === 200) return r2;
    try {
      const row = await env.DB.prepare('SELECT key FROM site_assets WHERE site_id = ? AND (path = ? OR key = ?) LIMIT 1').bind(site.id, '/' + key, key).first<{ key: string }>();
      if (row) return serveAsset(env, site.id, row.key);
    } catch { /* ignore */ }
    return notFound(notFoundDescription(settings, String(settings.site_description ?? '')), false);
  }
  // P7/P12: 运行时 SDK / 统计脚本 / 前端接口（window.GF / data-zl-*）
  // P11: stealth 开启后替换成每站别名目录（/_<rand>/rt.js、/_<rand>/<stats_file>），两套路径都认
  if (path === '/_gf/sdk.js') {
    return new Response(GF_SDK_JS, { status: 200, headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' } });
  }
  if (path === '/_gf/stats.js') {
    return new Response(STATS_JS, { status: 200, headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' } });
  }
  {
    const settingsStealth = settings.stealth as string | undefined;
    if (settingsStealth && settingsStealth !== 'off') {
      try {
        const { inspectStealth } = await import('./feat/stealth');
        const st = await inspectStealth(env, site);
        if (st.active) {
          const dir = st.aliases.script_dir.replace(/\/+$/, '');
          if (path === `${dir}/rt.js`) return new Response(GF_SDK_JS, { status: 200, headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' } });
          if (path === `${dir}/${st.aliases.stats_file}`) return new Response(STATS_JS, { status: 200, headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' } });
        }
      } catch { /* ignore */ }
    }
  }
  if (path === '/_gf/unsub') {
    // 邮件退订（P7）
    const tok = url.searchParams.get('t') ?? '';
    try {
      const { newsletterUnsubscribe } = await import('./feat/growth');
      const ok = await newsletterUnsubscribe(env, site.id, tok);
      return new Response(ok ? 'You have been unsubscribed.' : 'Invalid or expired unsubscribe link.', { status: ok ? 200 : 400, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    } catch { return new Response('Invalid link', { status: 400 }); }
  }
  // P7/P8/P12 前端 API（POST JSON；同源）
  if (path.startsWith('/_gf/')) {
    return handleGrowthApi(request, env, site, settings, path, url);
  }
  // P8: 请求拦截规则（在缓存之前判，命中返回 403 等）
  {
    try {
      const { checkRequestRules } = await import('./feat/ops');
      const hit = await checkRequestRules(env, site.id, {
        ua: request.headers.get('user-agent') ?? '', referer: request.headers.get('referer') ?? '',
        origin: request.headers.get('origin') ?? '', ip: request.headers.get('cf-connecting-ip') ?? '', path,
      });
      if (hit.blocked) return new Response('Blocked', { status: hit.status ?? 403, headers: { 'content-type': 'text/plain' } });
    } catch { /* ignore */ }
  }

  // P9: 换域名 / other_domains 301 到主域名
  const od = Array.isArray(settings.other_domains) ? settings.other_domains.map((x) => String(x).toLowerCase()) : [];
  const bareHost = host.replace(/^www\./, '');
  if (role === 'other' && od.includes(bareHost)) {
    const target = `https://${settings.www === true ? 'www.' : ''}${site.domain}${url.pathname === '/' ? '/' : url.pathname}${url.search}`;
    return new Response(null, { status: 301, headers: { location: target, 'x-ogf-redirect': 'other_domain' } });
  }
  // 语言域名（subdomain / domain 模式）→ 直接在该 host 渲染，路径无前缀也能定位语言
  const langHost = role === 'lang' ? (Array.isArray(settings.languages) ? (settings.languages as Array<{ host?: string; code?: string; default?: boolean; mode?: string }>).find((l) => (l.host ?? '').toLowerCase() === bareHost && (l.mode === 'subdomain' || l.mode === 'domain')) : undefined) : undefined;
  if (langHost) role = 'lang';

  // 线上：取已发布版本
  const meta = await readPublishedMeta(env, site.id);
  if (!meta || !meta.version) return notFound('This site has not been published yet.', false);

  // 主题静态资源：/_theme/style.css、/_theme/script.js（读已发布版本快照里的主题）
  if (path.startsWith(THEME_PREFIX)) {
    const file = path.slice(THEME_PREFIX.length);
    if (file === 'style.css' || file === 'script.js' || file.endsWith('.css') || file.endsWith('.js')) {
      const theme = await readPublishedTheme(env, meta.version, site.id);
      const base = file.replace(/\/[^/]*$/, '') || '';
      let content = /^[a-z0-9_.-]+\.(css|js)$/.test(file) ? theme[file] : (base && theme[base + '/style.css']) || undefined;
      if (!content && file.startsWith('style') && file.endsWith('.css')) content = theme['style.css'];
      if (!content && file.startsWith('script') && file.endsWith('.js')) content = theme['script.js'];
      if (content === undefined) return notFound('Theme file not found', false);
      // P11: stealth — 脚本内容里的 window.GF / GF.xxx / data-zl-* 也按每站别名替换（与主题源码写法一致，不用改主题）
      if (file.endsWith('.js')) {
        try {
          const { applyStealth } = await import('./feat/stealth');
          content = await applyStealth(env, site, settings, `<script>${content}</script>`, path)
            .then((h) => h.replace(/^<script>/, '').replace(/<\/script>$/, ''));
        } catch { /* ignore */ }
      }
      const ct = file.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8';
      return new Response(content, { status: 200, headers: { 'content-type': ct, 'cache-control': 'public, max-age=300' } });
    }
    return notFound('Theme file not found', false);
  }

  // IndexNow 密钥文件（P1）：/<key>.txt
  if (/^\/[a-z0-9]{16,64}\.txt$/i.test(path)) {
    const k = await siteIndexNowKey(env, site);
    if (path === `/${k}.txt`) return new Response(k, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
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
  // P4: 语言级 sitemap / rss：/zh/sitemap.xml
  const langSitemap = path.match(/^\/([^/]+)\/(sitemap\.xml|rss\.xml)$/);
  if (langSitemap && meta.builtin.langs) {
    const code = langSitemap[1];
    const entry = meta.builtin.langs[code];
    if (entry) {
      const xml = langSitemap[2] === 'sitemap.xml' ? entry.sitemap : entry.rss;
      if (xml) return new Response(xml, { status: 200, headers: { 'content-type': langSitemap[2] === 'sitemap.xml' ? 'application/xml; charset=utf-8' : 'application/rss+xml; charset=utf-8' } });
    }
  }
  // P1: verify_files
  const vf = lookupVerifyFile(path, meta.builtin.verify);
  if (vf !== null) {
    const ct = path.endsWith('.json') ? 'application/json; charset=utf-8' : path.endsWith('.xml') ? 'application/xml; charset=utf-8' : 'text/plain; charset=utf-8';
    return new Response(vf, { status: 200, headers: { 'content-type': ct, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" } });
  }
  // P1: ads.txt（直写或 301）
  if (path === '/ads.txt') {
    const ads = getAdsTxt(settings);
    if (ads.text) return new Response(ads.text, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=600' } });
    if (ads.redirect && /^https?:\/\//.test(ads.redirect)) return new Response(null, { status: 301, headers: { location: ads.redirect } });
    return notFound(notFoundDescription(settings, String(settings.site_description ?? '')), false);
  }
  // P7: PWA manifest（settings.pwa 或默认最小 manifest）
  if (path === '/manifest.webmanifest') {
    const pwa = settings.pwa;
    if (pwa && typeof pwa === 'object') {
      const p = pwa as Record<string, unknown>;
      const manifest = {
        name: String(p.name ?? site.name ?? site.domain),
        short_name: String(p.short_name ?? p.name ?? site.name ?? site.domain),
        start_url: '/',
        display: 'standalone',
        theme_color: String(p.theme_color ?? '#ffffff'),
        background_color: String(p.background_color ?? '#ffffff'),
        icons: [
          { src: '/favicon-96.png', sizes: '96x96', type: 'image/png' },
          { src: '/manifest-icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/manifest-icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      };
      return new Response(JSON.stringify(manifest), { status: 200, headers: { 'content-type': 'application/manifest+json; charset=utf-8' } });
    }
    return new Response(JSON.stringify({ name: site.name || site.domain, short_name: site.name || site.domain, start_url: '/', display: 'standalone', icons: [] }), { status: 200, headers: { 'content-type': 'application/manifest+json' } });
  }

  // P1: 图标文件（brand_set 生成后存 R2：site_assets 或 brand 里记录的 key）
  if (BRAND_PATH_TO_FILE[path] || /^\/apple-touch-icon(-\d+x\d+)?(-precomposed)?\.png$/.test(path)) {
    const brand = (settings.brand ?? {}) as Record<string, unknown>;
    const tryKeys: string[] = [];
    // brand 里存的都是 key（brand/<siteId>/<文件名>）；按文件名匹配
    const fileForPath = BRAND_PATH_TO_FILE[path] || 'apple-touch-icon.png';
    const brandFiles = (brand.files && typeof brand.files === 'object') ? (brand.files as Record<string, string>) : null;
    if (brandFiles && brandFiles[fileForPath]) tryKeys.push(brandFiles[fileForPath]);
    for (const v of Object.values(brand)) {
      if (typeof v === 'string' && v.startsWith('brand/') && v.endsWith('/' + fileForPath)) tryKeys.push(v);
    }
    // favicon.ico → brand.ico；favicon.svg → brand.svg；尺寸 PNG → 对应 key
    if (fileForPath === 'favicon.ico' && typeof brand.ico === 'string') tryKeys.push(brand.ico);
    if (fileForPath === 'favicon.svg' && typeof brand.svg === 'string') tryKeys.push(brand.svg);
    if (fileForPath === 'favicon-32.png' && typeof brand.png32 === 'string') tryKeys.push(brand.png32);
    if (fileForPath === 'favicon-96.png' && typeof brand.png96 === 'string') tryKeys.push(brand.png96);
    if (fileForPath === 'apple-touch-icon.png' && typeof brand.apple_touch === 'string') tryKeys.push(brand.apple_touch);
    if (fileForPath === 'og.png' && typeof brand.share_image === 'string') tryKeys.push(brand.share_image);
    if (fileForPath === 'manifest-icon-192.png' && typeof brand.png192 === 'string') tryKeys.push(brand.png192);
    if (fileForPath === 'manifest-icon-512.png' && typeof brand.png512 === 'string') tryKeys.push(brand.png512);
    // brand.* 路径映射到 R2 key
    const icon = settings.site_icon;
    if (path === '/favicon.svg' && typeof icon === 'string' && icon.startsWith('data:')) {
      const m = icon.match(/^data:([^;]+);base64,(.*)$/);
      if (m) return new Response(base64ToBytes(m[2]), { status: 200, headers: { 'content-type': m[1], 'cache-control': 'public, max-age=86400' } });
    }
    if (typeof icon === 'string' && icon && !tryKeys.length && (path === '/favicon.svg' || path === '/favicon.ico' || path === '/favicon-96.png') && !icon.startsWith('data:')) {
      return new Response(null, { status: 302, headers: { location: icon } });
    }
    for (const k of tryKeys) {
      const r = await serveAsset(env, site.id, k);
      if (r.status === 200) return r;
    }
    // 线上素材库 site_assets 表查一次（path 存的是 '/' + 文件名）
    try {
      const row = await env.DB.prepare('SELECT key FROM site_assets WHERE site_id = ? AND path = ?').bind(site.id, '/' + fileForPath).first<{ key: string }>();
      if (row) {
        const r = await serveAsset(env, site.id, row.key);
        if (r.status === 200) return r;
      }
    } catch { /* ignore */ }
    return new Response(null, { status: 404 });
  }

  // 路径大小写 / 尾斜杠规范化（301）：非规范斜杠（//）与尾斜杠
  const cleanPath = normalizePathLite(path);
  // P4: 语言前缀大小写规范化（/zh-hant → /zh-Hant 301）；默认语言子目录 / → /zh
  const langsCfg = normalizeLanguages(settings.languages);
  {
    const fix = caseFixRedirect(path, langsCfg);
    if (fix) return new Response(null, { status: 301, headers: { location: fix + url.search } });
    const rootTo = defaultLangRootRedirect(path, site, langsCfg);
    if (rootTo) return new Response(null, { status: 301, headers: { location: rootTo + url.search } });
  }
  // 重定向 / gone
  for (const key of [cleanPath, cleanPath + '/']) {
    const r = meta.redirects?.[key];
    if (r) return new Response(null, { status: r.status, headers: { location: r.to } });
  }
  const goneList = [...(meta.gone ?? []), ...normalizeGonePaths(settings.gone_paths)];
  if (isGonePath(cleanPath, goneList)) return gonePage(notFoundDescription(settings, String(settings.site_description ?? '')), false);
  // P4: path 语言前缀映射：/zh/about → 页面 /zh/about（或 /about 带 content.lang=zh）
  const langHit = langHost?.code ? { lang: langHost, prefix: '', rest: cleanPath } : matchLangPrefix(cleanPath, langsCfg);
  const lookupPaths = [cleanPath];
  if (langHit && !langHost) lookupPaths.push(langHit.rest);

  // 页面（精确匹配，去掉尾斜杠再找）
  let page: PageRow | null = null;
  // P1: .md 镜像路由优先（/index.md → 首页；/about.md → /about 的 markdown）
  const wantsMd = path.endsWith('.md');
  if (wantsMd && settings.markdown_pages !== false) {
    const mirror = markdownMirrorToPagePath(path);
    const p2 = await env.DB.prepare('SELECT * FROM published_pages WHERE site_id = ? AND path = ? AND version > 0').bind(site.id, mirror).first<PageRow>();
    if (p2) return new Response(pageToMarkdown(p2), { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8', 'x-robots-tag': 'noindex' } });
  }
  for (const lp of lookupPaths) {
    page = await env.DB.prepare('SELECT * FROM published_pages WHERE site_id = ? AND path = ? AND version > 0').bind(site.id, lp).first<PageRow>();
    if (page) break;
  }
  // 多语言：优先匹配带对应语言标记的页面（/about 有多个语言版本时）
  if (langHit && page) {
    const sameLang = await env.DB.prepare("SELECT * FROM published_pages WHERE site_id = ? AND version > 0 AND json_extract(content, '$.lang') = ? AND path = ?").bind(site.id, langHit.lang.code, langHit.rest).first<PageRow>();
    if (sameLang) page = sameLang;
  }
  if (!page) {
    const desc = notFoundDescription(settings, String(settings.site_description ?? ''));
    return notFound(desc, false);
  }
  // .md 镜像（?format=md 或 Accept: text/markdown）
  if (url.searchParams.get('format') === 'md' || (request.headers.get('accept') ?? '').includes('text/markdown')) {
    return new Response(pageToMarkdown(page), { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' } });
  }
  // 安全响应头（P10/P12: settings.security_headers / response_headers）
  const secHeaders: Record<string, string> = {};
  const secs = settings.security_headers ?? settings.response_headers;
  if (secs) {
    const arr = Array.isArray(secs) ? secs : [secs];
    for (const r of arr) {
      if (!r || typeof r !== 'object') continue;
      const o = r as { path?: string; headers?: Record<string, string> };
      const matchPath = o.path === '*' || !o.path || o.path === cleanPath;
      if (matchPath && o.headers) for (const [k, v] of Object.entries(o.headers)) secHeaders[k.toLowerCase()] = String(v);
    }
  }
  const theme = await readPublishedTheme(env, meta.version, site.id);
  // 安全响应头（P10/P12）在渲染之前取值，渲染后一起返回
  let html = renderPage({
    site, settings, baseUrl: `https://${settings.www === true ? 'www.' : ''}${site.domain}`, page, allPages: await readPublishedPages(env, site.id, meta.version),
    theme, lang: (langHost?.code) ?? langHit?.lang.code ?? (pageLangOf(page) || site.lang), build: meta.version, preview: false,
  });
  // P11: stealth 名称映射层（渲染后替换引擎特征名）
  try {
    const { applyStealth } = await import('./feat/stealth');
    html = await applyStealth(env, site, settings, html, path);
  } catch { /* 模块缺失时忽略 */ }
  // 页面级响应头 / ETag / 304（P10） — 用任意 HTML 指纹算 ETag（浏览器 GET 带 If-None-Match 命中返回 304）
  const headers: Record<string, string> = { ...HTML_HEADERS, ...secHeaders };
  if (/<meta[^>]+name=["']robots["'][^>]+noindex/i.test(html)) headers['x-robots-tag'] = 'noindex, follow';
  // ETag / 304：页面内容指纹
  const etagRaw = await sha256Hex(html);
  const etag = `"${etagRaw.slice(0, 24)}"`;
  headers['etag'] = etag;
  const inm = request.headers.get('if-none-match');
  if (inm && inm.split(',').map((s) => s.trim()).includes(etag)) {
    return new Response(null, { status: 304, headers });
  }
  // P10: 页面缓存头（发布后刷新，浏览器缓存 1 分钟）
  headers['cache-control'] = 'public, max-age=60, must-revalidate';
  // P7: 实验分组 / 统计埋点（非阻塞，轻量）：把站点实验暴露给前端 SDK
  try {
    const exps = await env.DB.prepare("SELECT key, variants, status FROM experiments WHERE site_id = ? AND status = 'running'").bind(site.id).all<{ key: string; variants: string; status: string }>();
    if ((exps.results ?? []).length) {
      const cfg = (exps.results ?? []).map((e) => ({ key: e.key, variants: parseJson<string[]>(e.variants, ['A', 'B']) }));
      html = html.replace('</body>', `<script>window.__GF_EXPERIMENTS=${JSON.stringify(cfg)};</script>\n</body>`);
    }
  } catch { /* 表不存在时忽略 */ }
  return new Response(html, { status: 200, headers });
}

function pageLangOf(p: PageRow): string {
  const c = parseJson<Record<string, unknown>>(p.content, {});
  return typeof c.lang === 'string' ? c.lang : '';
}

/** 导出给测试与工具：内联入口（不影响主流程） */
export { isMarkdownMirrorPath };

function normalizePathLite(p: string): string {
  let s = p || '/';
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s || '/';
}

// 素材 content-type 推断（运行时与工具共用）
function guessAssetType(path: string): string {
  const p = path.toLowerCase();
  if (p.endsWith('.svg')) return 'image/svg+xml';
  if (p.endsWith('.png')) return 'image/png';
  if (p.endsWith('.jpg') || p.endsWith('.jpeg')) return 'image/jpeg';
  if (p.endsWith('.webp')) return 'image/webp';
  if (p.endsWith('.gif')) return 'image/gif';
  if (p.endsWith('.ico')) return 'image/x-icon';
  if (p.endsWith('.pdf')) return 'application/pdf';
  if (p.endsWith('.css')) return 'text/css; charset=utf-8';
  if (p.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (p.endsWith('.json')) return 'application/json; charset=utf-8';
  if (p.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (p.endsWith('.html')) return 'text/html; charset=utf-8';
  if (p.endsWith('.mp3')) return 'audio/mpeg';
  if (p.endsWith('.mp4')) return 'video/mp4';
  return 'application/octet-stream';
}

// ---------------- P6/P7 前端脚本与同源 API ----------------
export const GF_SDK_JS = `/* window.GF frontend SDK (P6/P7): me / pay / checkin / credits / ai / orders / comments / share / newsletter / geo / deleteAccount */
(function () {
  var api = function (path, body) {
    return fetch('/_gf' + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) { var e = new Error(j.error || ('HTTP ' + r.status)); e.code = j.code || 'error'; throw e; } return j; }); });
  };
  var GF = {
    me: function () { return api('/me'); },
    geo: function () { return api('/geo'); },
    pay: {
      products: function () { return api('/products'); },
      plans: function () { return api('/plans'); },
      buy: function (key, opts) { return api('/pay/buy', Object.assign({ key: key }, opts || {})); },
      subscribe: function (key, opts) { return api('/pay/buy', Object.assign({ key: key, kind: 'plan' }, opts || {})); },
      status: function (orderId) { return api('/pay/status?id=' + encodeURIComponent(orderId)); },
    },
    checkin: function () { return api('/checkin', {}); },
    orders: function () { return api('/orders'); },
    credits: {
      spend: function (key, n) { return api('/credits/spend', { key: key, amount: n }); },
      unlocked: function () { return api('/credits/unlocked'); },
      status: function (key) { return api('/credits/status?key=' + encodeURIComponent(key)); },
    },
    ai: {
      run: function (tool, inputs, opts) { return api('/ai/run', Object.assign({ tool: tool, inputs: inputs || {} }, opts || {})); },
      jobs: function (tool) { return api('/ai/jobs' + (tool ? ('?tool=' + encodeURIComponent(tool)) : '')); },
    },
    comment: { list: function (path) { return api('/comments?path=' + encodeURIComponent(path || location.pathname)); }, post: function (author, body) { return api('/comments', { author: author, body: body }); } },
    share: function (channel) { return api('/share', { path: location.pathname, channel: channel || 'link' }); },
    newsletter: { subscribe: function (email, topic) { return api('/newsletter/subscribe', { email: email, topic: topic || 'daily' }); } },
    deleteAccount: function (confirm) { return api('/account/delete', { confirm: confirm === true ? 'DELETE' : confirm }); },
  };
  if (typeof window !== 'undefined') {
    window.GF = GF;
    // 登录后给统计报一次会员（P7: identify）
    GF.me().then(function (m) { if (m && m.member && typeof window._rxno === 'function') { try { window._rxno('identify', m.member.id); } catch (e) {} } }).catch(function () {});
  }
})();
`;
const STATS_JS = `/* builtin self-hosted stats: same-origin /_gf/api/stat */ (function () {
  var send = function (metric, extra) { try { navigator.sendBeacon && navigator.sendBeacon('/_gf/api/stat', new Blob([JSON.stringify(Object.assign({ metric: metric, path: location.pathname }, extra || {}))], { type: 'application/json' })); } catch (e) {} };
  if (location.search.indexOf('hwpkci=1') >= 0) return;
  send('pageview');
  window._rxno = function (ev, v) { send('event', { event: ev, value: v || '' }); };
})();
`;

/** 同源前端 API：会员 / 积分 / 订单 / 评论 / 分享 / 订阅 / 统计 */
async function handleGrowthApi(request: Request, env: Env, site: SiteRow, settings: Record<string, unknown>, path: string, url: URL): Promise<Response> {
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  const authHeader = request.headers.get('cookie') ?? '';
  const token = (authHeader.match(/(?:^|;\s*)gf_session=([^;]+)/) ?? [])[1] ?? '';
  const visitorId = (authHeader.match(/(?:^|;\s*)gf_vid=([^;]+)/) ?? [])[1] ?? (request.headers.get('x-visitor-id') ?? '');
  try {
    const commerce = await import('./feat/commerce');
    const growth = await import('./feat/growth');
    const ops = await import('./feat/ops');
    let member: { id: string; email: string; name: string } | null = null;
    if (token && path !== '/account/delete') {
      const m = await commerce.memberFromToken(env, site, decodeURIComponent(token));
      if (m) member = { id: m.id, email: m.email, name: m.name };
    }
    const body: Record<string, unknown> = request.method === 'POST' ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
    // 前端 API 路由是 /_gf/<route>；切到 /<route> 统一判断
    const route = path.replace(/^\/_gf/, '') || '/';
    switch (route) {
      case '/api/stat': {
        const metric = body.metric === 'event' ? 'event' : 'pageview';
        await growth.recordStat(env, site.id, metric, 1);
        if (metric === 'pageview') await growth.recordStat(env, site.id, 'visitor', 1).catch(() => {});
        return json({ ok: true });
      }
      case '/geo':
        return json({ country: request.headers.get('cf-ipcountry') ?? 'XX', eu: ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'].includes((request.headers.get('cf-ipcountry') ?? '').toUpperCase()) });
      case '/me': {
        const j: Record<string, unknown> = { member: member ? { id: member.id, email: member.email, name: member.name } : null };
        if (member) {
          const bal = await commerce.creditBalance(env, site.id, member.id);
          j.credits = bal; j.credits_unit = ((settings.credits as Record<string, unknown> | undefined)?.unit) ?? { singular: 'credit', plural: 'credits' };
          j.paid = await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE site_id=? AND member_id=? AND status='paid'").bind(site.id, member.id).first<{ n: number }>().then((r) => (r?.n ?? 0) > 0).catch(() => false);
        }
        return json(j);
      }
      case '/signup': {
        const r = await commerce.signupMember(env, site, String(body.email ?? ''), body.password ? String(body.password) : undefined, body.name ? String(body.name) : undefined);
        const tok = await commerce.createSession(env, site, r.member);
        return new Response(JSON.stringify({ member: r.member }), { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': `gf_session=${encodeURIComponent(tok)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` } });
      }
      case '/login': {
        const r = await commerce.loginMember(env, site, String(body.email ?? ''), String(body.password ?? ''));
        return new Response(JSON.stringify({ member: r.member }), { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': `gf_session=${encodeURIComponent(r.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` } });
      }
      case '/products': return json({ products: commerce.planList(settings, 'product').filter((p) => p.active !== false) });
      case '/plans': return json({ plans: commerce.planList(settings, 'plan').filter((p) => p.active !== false) });
      case '/pay/buy': {
        const role = body.kind === 'plan' ? 'plan' : 'product';
        const key = String(body.key ?? '');
        const provider = String(body.provider ?? (Array.isArray(settings.payments) ? (settings.payments as string[])[0] : '') ?? 'custom');
        const r = await commerce.createOrder(env, site, { memberId: member?.id, email: String(body.email ?? member?.email ?? ''), role, key, provider, test: body.test === true });
        await growth.experimentConvert(env, site, 'purchase', visitorId, r.order.amount_cents).catch(() => {});
        return json({ order: r.order, checkout_url: r.checkout_url });
      }
      case '/pay/status': {
        const id = url.searchParams.get('id') ?? '';
        const o = await env.DB.prepare('SELECT id, status, amount_cents, currency, provider FROM orders WHERE id=? AND site_id=?').bind(id, site.id).first();
        return json({ order: o ?? null });
      }
      case '/checkin': {
        if (!member) return json({ error: '请先登录', code: 'login_required' }, 401);
        return json(await commerce.checkin(env, site, member.id));
      }
      case '/orders': {
        if (!member) return json({ error: '请先登录', code: 'login_required' }, 401);
        const rows = await env.DB.prepare('SELECT id, kind, key, provider, amount_cents, currency, status, paid_at, created_at FROM orders WHERE site_id=? AND member_id=? ORDER BY created_at DESC LIMIT 50').bind(site.id, member.id).all();
        return json({ orders: rows.results ?? [] });
      }
      case '/credits/spend': {
        if (!member) return json({ error: '请先登录', code: 'login_required' }, 401);
        const bal = await commerce.spendCredits(env, site, member.id, Number(body.amount ?? 0), String(body.key ?? 'unlock'));
        return json({ ok: true, balance: bal });
      }
      case '/credits/unlocked': return json({ keys: [] });
      case '/ai/run': {
        const r = await commerce.runAiJob(env, site, { toolKey: String(body.tool ?? ''), memberId: member?.id, visitorId: visitorId || undefined, inputs: (body.inputs as Record<string, unknown>) ?? {} });
        return json(r.job);
      }
      case '/ai/jobs': {
        if (!member) return json({ error: '请先登录', code: 'login_required' }, 401);
        const jobs = await commerce.listAiJobs(env, site.id, { memberId: member.id, toolKey: url.searchParams.get('tool') ?? undefined });
        return json({ jobs });
      }
      case '/account/delete': {
        if (!member) return json({ error: '请先登录', code: 'login_required' }, 401);
        if (String(body.confirm) !== 'DELETE') return json({ error: '需要二次确认（传 confirm:"DELETE"）', code: 'bad_input' }, 400);
        await commerce.deleteMember(env, site, member.id);
        return json({ deleted: true });
      }
      case '/comments': {
        if (request.method === 'GET') return json({ comments: await growth.listComments(env, site.id, url.searchParams.get('path') ?? undefined) });
        const r = await growth.addComment(env, site, { path: String(body.path ?? '/'), author: String(body.author ?? ''), body: String(body.body ?? '') });
        return json(r);
      }
      case '/share': return json(await growth.recordShare(env, site, { path: String(body.path ?? '/'), channel: String(body.channel ?? ''), visitorId }));
      case '/newsletter/subscribe': {
        const r = await growth.newsletterSubscribe(env, site, String(body.email ?? ''), String(body.topic ?? 'daily'));
        return json(r);
      }
      case '/newsletter/confirm': return json({ ok: await growth.newsletterConfirm(env, site.id, String(body.token ?? '')) });
      case '/push/subscribe': {
        if (!body.endpoint) return json({ error: '缺少 endpoint', code: 'bad_input' }, 400);
        return json(await growth.subscribePush(env, site, { topic: String(body.topic ?? 'daily'), endpoint: String(body.endpoint), p256dh: String(body.p256dh ?? ''), auth: String(body.auth ?? ''), tzOffset: Number(body.tzOffset ?? 0) }));
      }
      case '/ticket': {
        const r = await ops.createTicket(env, site, { email: String(body.email ?? ''), name: String(body.name ?? ''), subject: String(body.subject ?? ''), body: String(body.body ?? '') });
        return json(r);
      }
      default:
        return json({ error: 'Unknown API', code: 'not_found' }, 404);
    }
  } catch (e) {
    const status = (e as { code?: string }).code === 'forbidden' ? 403 : (e as { code?: string }).code === 'bad_input' ? 400 : 500;
    return json({ error: e instanceof Error ? e.message : String(e), code: (e as { code?: string }).code ?? 'error' }, status);
  }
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
  // 预览也能看到发布时自动生成的归档页（标签 / 分类 / 年份 / 分页）
  const allWorking = [...pages, ...buildArchivePages(site, settings, pages)];
  const page = allWorking.find((p) => p.path === clean);
  if (!page) {
    return notFound(String(settings.not_found_description ?? 'The page you are looking for does not exist.'), true);
  }
  let html = renderPage({
    site, settings, baseUrl: '', page, allPages: allWorking.map((p) => ({ ...p, status: 'ready' })), theme, lang: site.lang, build: null, preview: true,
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
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export { THEME_PREFIX, PREVIEW_TTL_MS, isFileLikePath, buildAll };

