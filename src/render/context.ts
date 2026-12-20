// 渲染上下文与内置片段（{{@head}} / {{@body}} / {{@body_end}} / {{@icon}} 等）
import type { Env, PageRow, SiteRow } from '../types';
import { parseJson } from '../types';
import { jsonLdType } from '../paths';
import { htmlEscape, renderTemplate, stripTemplateSyntax, type Partials } from './template';
import { archiveIndex } from './archives';

export interface PageData {
  path: string;
  kind: string;
  slug: string;
  title: string;
  description: string;
  body_html: string;
  content: Record<string, unknown>;
  status: string;
  date: string;
  published: string;
  modified: string;
  url: string;
  canonical: string;
}

export interface PostItem {
  path: string;
  title: string;
  description: string;
  url: string;
  date: string;
  published: string;
  kind: string;
  tags: string[];
  category: string;
  lang?: string;
}

export interface RenderContext {
  site: Record<string, unknown>;
  page: PageData;
  pages: PostItem[];
  posts: PostItem[];
  /** 全部可发布页（不按当前语言过滤；hreflang 查找用） */
  allPages?: PostItem[];
  /** 归档索引（标签 / 分类 / 年份）：模板里 {{#each tags}} / {{#each categories}} / {{#each archive_years}} */
  tags?: Array<{ name: string; slug: string; url: string; count: number }>;
  categories?: Array<{ name: string; slug: string; url: string; count: number }>;
  archive_years?: Array<{ name: string; slug: string; url: string; count: number }>;
  year: number;
  lang: string;
  build: number | null;
  query?: Record<string, string>;
}

export function siteBaseUrl(site: SiteRow, settings: Record<string, unknown>): string {
  const www = settings.www === true;
  const host = www ? `www.${site.domain}` : site.domain;
  return `https://${host}`;
}

/** 规范网址：默认不带尾斜杠；settings.trailing_slash=true 时带 */
export function canonicalUrl(site: SiteRow, settings: Record<string, unknown>, path: string, kind?: string): string {
  const base = siteBaseUrl(site, settings);
  let p = path || '/';
  if (kind === 'post' && p.length > 1) p = p + '/';
  if (settings.trailing_slash === true && p.length > 1 && !p.endsWith('/')) p += '/';
  return base + (p === '/' ? '/' : p);
}

export function pageUrl(site: SiteRow, settings: Record<string, unknown>, path: string, kind?: string): string {
  return canonicalUrl(site, settings, path, kind);
}

export function pageToData(
  site: SiteRow,
  settings: Record<string, unknown>,
  p: PageRow,
): PageData {
  const content = parseJson<Record<string, unknown>>(p.content, {});
  const fullPath = normalizeSlashes(p.path);
  const slugParts = fullPath.split('/').filter(Boolean);
  const bodyHtml = content.html !== undefined && content.html !== null && content.html !== ''
    ? String(content.html)
    : p.body;
  const published = String(content.published ?? content.date ?? p.created_at ?? '');
  const modified = String(content.modified ?? p.updated_at ?? '');
  const canonical = content.canonical !== undefined && content.canonical !== null && content.canonical !== ''
    ? String(content.canonical)
    : pageUrl(site, settings, fullPath, p.kind);
  return {
    path: fullPath,
    kind: p.kind,
    slug: slugParts[slugParts.length - 1] ?? 'home',
    title: p.title,
    description: p.description,
    body_html: bodyHtml,
    content,
    status: p.status,
    date: (published || modified || '').slice(0, 10),
    published: published.slice(0, 10),
    modified: modified.slice(0, 10),
    url: pageUrl(site, settings, fullPath, p.kind),
    canonical,
  };
}

export function postToItem(site: SiteRow, settings: Record<string, unknown>, p: PageRow): PostItem {
  const content = parseJson<Record<string, unknown>>(p.content, {});
  const fullPath = normalizeSlashes(p.path);
  const published = String(content.published ?? content.date ?? p.created_at ?? '');
  return {
    path: fullPath,
    title: p.title,
    description: p.description || htmlToText(p.body).slice(0, 160),
    url: pageUrl(site, settings, fullPath, p.kind),
    date: (published || '').slice(0, 10),
    published: published.slice(0, 10),
    kind: p.kind,
    tags: Array.isArray(content.tags) ? content.tags.map(String) : [],
    category: String(content.category ?? ''),
    lang: content.lang !== undefined && content.lang !== null ? String(content.lang) : undefined,
  };
}

export function normalizeSlashes(p: string): string {
  let s = p || '/';
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** 把 {{ year }} / {{ site.name }} / {{ site.domain }} / {{ site.data.x }} 替换进标题/描述（标题描述认模板占位） */
export function resolveTextVars(text: string, ctx: { siteName: string; siteDomain: string; year: number; data?: Record<string, unknown> }): string {
  if (!text.includes('{{')) return text;
  return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, expr: string) => {
    if (expr === 'year') return String(ctx.year);
    if (expr === 'site.name') return ctx.siteName;
    if (expr === 'site.domain') return ctx.siteDomain;
    if (expr.startsWith('site.data.')) {
      const k = expr.slice('site.data.'.length);
      const v = ctx.data?.[k];
      return v === undefined || v === null ? '' : String(v);
    }
    return m;
  });
}

export function siteToRecord(site: SiteRow, settings: Record<string, unknown>, baseUrl: string, fileContent?: (p: string) => string | undefined): Record<string, unknown> {
  const icon = settings.site_icon ? String(settings.site_icon) : '';
  const iconUrl = icon ? (icon.startsWith('data:') ? '/favicon.svg' : icon) : '';
  return {
    id: site.id,
    domain: site.domain,
    name: site.name || site.domain,
    type: site.type,
    lang: site.lang,
    url: baseUrl,
    description: settings.site_description ? String(settings.site_description) : '',
    icon: { url: iconUrl, svg: iconUrl, png192: iconUrl, png512: iconUrl },
    logo: settings.site_logo ? String(settings.site_logo) : '',
    data: (settings.site_data as Record<string, unknown>) ?? {},
    settings,
  };
}

/** 内置片段实现（每次渲染时按当前页面生成） */
export function buildPartials(ctx: RenderContext, site: SiteRow, settings: Record<string, unknown>, baseUrl: string, opts: { preview?: boolean; theme?: Record<string, string> } = {}): Partials {
  const { page, site: siteObj } = ctx;
  const pageMeta = page.content;
  const robots = pageMeta.noindex ? 'noindex, nofollow' : (settings.noindex ? 'noindex, follow' : '');
  const canonical = pageMeta.canonical === 'none' ? '' : page.canonical;
  const brand = (settings.brand ?? {}) as Record<string, unknown>;
  const ogImage = (pageMeta.image ? String(pageMeta.image) : '') || (settings.site_logo ? String(settings.site_logo) : '') || (typeof brand.share_image === 'string' ? brand.share_image : '');
  const ogImageAlt = String(pageMeta.image_alt ?? brand.share_alt ?? page.title ?? '');
  const pwaRaw = settings.pwa;
  const pwa = (pwaRaw !== null && pwaRaw !== undefined && typeof pwaRaw === 'object') ? (pwaRaw as Record<string, unknown>) : undefined;
  const manifestOn = pwaRaw === true || Boolean(pwa);
  const themeColor = (pwa && pwa.theme_color) ? String(pwa.theme_color) : '#ffffff';
  const head: string[] = [];
  head.push(`<meta charset="utf-8">`);
  // P13/P4: viewport_fit / safe-area
  const viewportFit = settings.viewport_fit === 'cover' || settings.viewport_fit === 'auto' || settings.viewport_fit === 'contain';
  head.push(`<meta name="viewport" content="width=device-width, initial-scale=1${viewportFit ? ', viewport-fit=' + String(settings.viewport_fit) : ''}">`);
  if (settings.head_html_top) head.push(String(settings.head_html_top));
  const titleText = resolveTextVars(page.title, { siteName: site.name || site.domain, siteDomain: site.domain, year: ctx.year, data: (settings.site_data as Record<string, unknown>) ?? {} });
  head.push(`<title>${htmlEscape(titleText)}</title>`);
  const desc = resolveTextVars(page.description, { siteName: site.name || site.domain, siteDomain: site.domain, year: ctx.year, data: (settings.site_data as Record<string, unknown>) ?? {} });
  if (desc) {
    head.push(`<meta name="description" content="${htmlEscape(desc)}">`);
    head.push(`<meta property="og:description" content="${htmlEscape(desc)}">`);
    head.push(`<meta name="twitter:description" content="${htmlEscape(desc)}">`);
  }
  // canonical：content.canonical='none' 不输出；否则输出 canonical
  if (canonical) head.push(`<link rel="canonical" href="${htmlEscape(canonical)}">`);
  head.push(`<meta property="og:title" content="${htmlEscape(titleText)}">`);
  head.push(`<meta name="twitter:title" content="${htmlEscape(titleText)}">`);
  head.push(`<meta property="og:type" content="${page.kind === 'post' ? 'article' : 'website'}">`);
  head.push(`<meta property="og:url" content="${htmlEscape((pageMeta.canonical && pageMeta.canonical !== 'none' ? String(pageMeta.canonical) : '') || canonical || page.url)}">`);
  head.push(`<meta name="twitter:card" content="${ogImage ? 'summary_large_image' : 'summary'}">`);
  if (ogImage) {
    const resolved = resolveTextVars(ogImage, { siteName: site.name || site.domain, siteDomain: site.domain, year: ctx.year });
    head.push(`<meta property="og:image" content="${htmlEscape(resolved)}">`);
    head.push(`<meta name="twitter:image" content="${htmlEscape(resolved)}">`);
    head.push(`<meta property="og:image:alt" content="${htmlEscape(ogImageAlt)}">`);
    head.push(`<meta name="twitter:image:alt" content="${htmlEscape(ogImageAlt)}">`);
  }
  head.push(`<meta name="theme-color" content="${htmlEscape(themeColor)}">`);
  if (robots) head.push(`<meta name="robots" content="${htmlEscape(robots)}">`);
  // P1/P3/P4: 图标链接（brand_set 生成全套；无 brand 时用默认 favicon + site_icon）
  const icon2 = settings.site_icon ? String(settings.site_icon) : '';
  const iconUrl = icon2 ? (icon2.startsWith('data:') ? '/favicon.svg' : icon2) : '';
  if (Object.keys(brand).length > 0) {
    head.push(`<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">`);
    head.push(`<link rel="icon" type="image/png" sizes="96x96" href="/favicon-96.png">`);
    head.push(`<link rel="icon" type="image/svg+xml" href="/favicon.svg">`);
    head.push(`<link rel="apple-touch-icon" href="/apple-touch-icon.png">`);
  } else if (iconUrl) {
    // 没有 brand 时只有 site_icon 这一份图标：输出一个可用链接，不再引用不存在的 favicon-96.png
    head.push(`<link rel="icon" href="${htmlEscape(iconUrl)}"${iconUrl.endsWith('.svg') ? ' type="image/svg+xml"' : ''}>`);
  } else {
    head.push(`<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">`);
  }
  if (settings.rss === true) head.push(`<link rel="alternate" type="application/rss+xml" title="${htmlEscape(site.name || site.domain)}" href="/rss.xml">`);
  // hreflang：只写该页真有的语言 + x-default。
  // 1) content.languages 明确写法优先；2) 站点 settings.languages 配置 + 当前页 content.lang（P4）
  const pageLangs: Array<{ lang: string; url: string }> = [];
  if (Array.isArray(pageMeta.languages)) {
    for (const l of pageMeta.languages as Array<{ lang: string; url: string }>) pageLangs.push(l);
  } else if (Array.isArray(settings.languages) && settings.languages.length) {
    const langs = settings.languages as Array<{ code?: string; mode?: string; host?: string; path?: string; default?: boolean }>;
    // 默认语言：显式 default 优先；否则以站点主语言 site.lang 为准（可能未登记在 languages 里）；再否则 langs[0]
    const defEntryCfg = langs.find((l) => l.default);
    const def = defEntryCfg ?? { code: site.lang || langs[0]?.code || 'en' };
    const pageLang = String(pageMeta.lang ?? '');
    const basePath = removeLangPrefix(page.path, langs);
    // 当前页归属语言：content.lang 优先，其次 path 前缀，否则默认语言
    const curLang = pageLang || (langPrefixMatches(page.path, langs) ? (langs.find((l) => { const p = String(l.path ?? '/' + l.code).replace(/\/+$/, ''); return page.path === p || page.path.startsWith(p + '/'); })?.code ?? '') : (def?.code ?? ''));
    const hasLangVersion = (l: { code?: string; mode?: string; path?: string; host?: string }): { url: string } | null => {
      const code = String(l.code ?? '');
      // 本页自己的语言
      if (code === curLang) return { url: ctx.page.url };
      // 查找同逻辑路径、带该语言标记的页面
      const prefix = String(l.path ?? '/' + code).replace(/\/+$/, '');
      const targetPath = l.mode === 'subdomain' || l.mode === 'domain' ? basePath : (basePath === '/' ? prefix + '/' : prefix + basePath);
      const allList = ctx.allPages ?? ctx.pages;
      const found = allList.some((p) => p.path === targetPath.replace(/\/+$/, '') || p.path === targetPath);
      const langMarked = allList.some((p) => p.path === targetPath.replace(/\/+$/, ''));
      if (found && (langMarked || (curLang && code !== def?.code))) {
        return { url: siteBaseUrl(site, settings) + (targetPath === '/' ? '/' : targetPath) };
      }
      return null;
    };
    for (const l of langs) {
      const hit = hasLangVersion(l);
      if (!hit) continue;
      if (l.code === def?.code) {
        const base = curLang === def?.code ? ctx.page.url : siteBaseUrl(site, settings) + (basePath === '/' ? '/' : basePath);
        pageLangs.push({ lang: String(l.code), url: base });
      } else {
        pageLangs.push({ lang: String(l.code), url: hit.url });
      }
    }
    // 默认语言（site.lang）没登记进 languages 时：默认版本就是无前缀的路径本身
    if (def && !langs.some((l) => l.code === def.code)) {
      const base = curLang === def.code ? ctx.page.url : siteBaseUrl(site, settings) + (basePath === '/' ? '/' : basePath);
      pageLangs.unshift({ lang: String(def.code), url: base });
    }
    // x-default 指向默认语言版本（若该页存在默认语言版本）
    const defEntry = pageLangs.find((x) => x.lang === def?.code);
    if (defEntry) pageLangs.push({ lang: 'x-default', url: defEntry.url });
  }
  for (const l of pageLangs) {
    head.push(`<link rel="alternate" hreflang="${htmlEscape(l.lang)}" href="${htmlEscape(l.url)}">`);
  }
  if (manifestOn) head.push(`<link rel="manifest" href="/manifest.webmanifest">`);
  if (settings.head_html) head.push(String(settings.head_html));
  // P5/P7: 统计脚本注入（预览不执行）— 自托管内置统计脚本走站点同源 /_gf/stats.js
  const stats = settings.stats as Record<string, unknown> | undefined;
  if (stats && stats.enabled !== false && !opts.preview) head.push(`<script defer src="/_gf/stats.js" data-site="${htmlEscape(site.id)}"></script>`);
  if (opts.preview) head.push(`<!-- preview: 第三方统计脚本在预览中不执行 -->`);

  // JSON-LD
  const ld: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': jsonLdType(page.kind),
    name: titleText,
    url: page.url,
    description: desc || undefined,
  };
  if (page.kind === 'post') {
    ld.headline = titleText;
    ld.datePublished = page.published || undefined;
    ld.dateModified = page.modified || undefined;
    ld.mainEntityOfPage = { '@type': 'WebPage', '@id': canonical || page.url };
  }
  const toolJsonLd = pageMeta.tool_jsonld;
  if (toolJsonLd && toolJsonLd !== 'off') {
    if (toolJsonLd === 'auto' || toolJsonLd === undefined) {
      if (page.kind === 'tool' || page.kind === 'game') {
        ld.applicationCategory = page.kind === 'game' ? 'GameApplication' : 'UtilitiesApplication';
        ld.operatingSystem = 'Any';
        ld.offers = { '@type': 'Offer', price: '0', priceCurrency: 'USD' };
      }
    } else if (toolJsonLd && typeof toolJsonLd === 'object') {
      Object.assign(ld, toolJsonLd);
    }
  }
  if (Array.isArray(pageMeta.faq) && pageMeta.faq.length) {
    ld['@type'] = 'FAQPage';
    ld.mainEntity = (pageMeta.faq as Array<{ q?: string; a?: string; question?: string; answer?: string }>).map((f) => ({
      '@type': 'Question',
      name: f.q ?? f.question ?? '',
      acceptedAnswer: { '@type': 'Answer', text: f.a ?? f.answer ?? '' },
    }));
  }
  const jsonld = `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;
  const meta = head.join('\n');
  const icon = settings.site_icon && !Object.keys(brand).length
    ? `<link rel="icon" href="${htmlEscape(String(settings.site_icon))}">`
    : Object.keys(brand).length
      ? `<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">\n<link rel="icon" type="image/png" sizes="96x96" href="/favicon-96.png">\n<link rel="icon" type="image/svg+xml" href="/favicon.svg">\n<link rel="apple-touch-icon" href="/apple-touch-icon.png">`
      : `<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">`;
  const bodyEnd: string[] = [];
  const hasScript = Boolean(opts.theme?.['script.js']);
  if (settings.footer_html) bodyEnd.push(String(settings.footer_html));
  // P7: 前端 SDK 注入（window.GF / data-zl-*）；只在需要时注入，避免影响老的简单站
  const sdkNeeded = (() => {
    const s = settings as Record<string, unknown>;
    return Boolean(
      (Array.isArray(s.products) && s.products.length) || (Array.isArray(s.plans) && s.plans.length) ||
      (s.pwa && typeof s.pwa === 'object') || s.stats || settings.accounts || s.newsletter ||
      (Array.isArray(s.notify) && s.notify.length) || settings.gf_global === true || s.feature_flags,
    );
  })();
  return {
    head: () => meta,
    meta: () => meta,
    jsonld: () => jsonld,
    icon: () => icon,
    hreflang: () => pageLangs.map((l) => `<link rel="alternate" hreflang="${htmlEscape(l.lang)}" href="${htmlEscape(l.url)}">`).join('\n'),
    // page.languages 通过 renderPage 已放到 page 对象上；这里不额外输出 fragment（Partial 只支持字符串）
    languages: () => pageLangs.filter((l) => l.lang !== 'x-default').map((l) => `<link rel="alternate" hreflang="${htmlEscape(l.lang)}" href="${htmlEscape(l.url)}">`).join('\n'),
    body: () => page.body_html,
    body_end: () => (hasScript ? `<script src="/_theme/script.js" defer></script>\n` : '') + (sdkNeeded ? `<script src="/_gf/sdk.js" defer data-site="${htmlEscape(site.id)}"></script>\n` : '') + bodyEnd.join('\n'),
  };
}

function detectLangFromPath(path: string, langs: Array<{ code?: string; mode?: string; path?: string }>): string {
  for (const l of langs) {
    if (l.mode && l.mode !== 'subdir' && l.mode !== 'path') continue;
    const prefix = String(l.path ?? (l.code ? '/' + l.code : '')).replace(/\/+$/, '');
    if (prefix && (path === prefix || path.startsWith(prefix + '/'))) return String(l.code ?? '');
  }
  return '';
}

/** 判断 path 是否带某个语言子目录前缀（含大小写精确匹配） */
export function langPrefixMatches(path: string, langs: Array<{ code?: string; mode?: string; path?: string }>): string | null {
  for (const l of langs) {
    if (l.mode && l.mode !== 'subdir' && l.mode !== 'path') continue;
    const prefix = String(l.path ?? (l.code ? '/' + l.code : '')).replace(/\/+$/, '');
    if (!prefix) continue;
    if (path === prefix || path.startsWith(prefix + '/')) return prefix;
  }
  return null;
}

export function removeLangPrefix(path: string, langs: Array<{ code?: string; mode?: string; path?: string }>): string {
  for (const l of langs) {
    if (l.mode && l.mode !== 'subdir' && l.mode !== 'path') continue;
    const prefix = String(l.path ?? (l.code ? '/' + l.code : '')).replace(/\/+$/, '');
    if (!prefix) continue;
    if (path === prefix) return '/';
    if (path.startsWith(prefix + '/')) return path.slice(prefix.length) || '/';
  }
  return path;
}

/** 把 layout.html 里的片段渲染为完整 HTML。没有 layout 用兜底骨架 */
export function renderPage(opts: {
  site: SiteRow;
  settings: Record<string, unknown>;
  baseUrl: string;
  page: PageRow;
  allPages: PageRow[];
  theme: Record<string, string>;
  lang?: string;
  build?: number | null;
  preview?: boolean;
}): string {
  const { site, settings, page, allPages, theme } = opts;
  const pageData = pageToData(site, settings, page);
  // P4: 多语言 — posts/pages 列表按当前语言过滤（有语言前缀时只列该语言版本，落回默认语言）
  const languages = Array.isArray(settings.languages) ? (settings.languages as Array<{ code?: string; mode?: string; path?: string; host?: string; default?: boolean; name?: string }>) : [];
  const pageLang = String(pageData.content.lang ?? '');
  const currentLang = pageLang || detectLangFromPath(pageData.path, languages) || (site.lang ?? 'en');
  void pageLang;
  const allPosts: PostItem[] = allPages
    .filter((p) => p.status === 'ready' || (p.status as string) === 'published')
    // 自动生成的归档页不进入 pages/posts 列表（避免出现在导航里；它们用 tags/categories/archive_years 索引访问）
    .filter((p) => !parseJson<Record<string, unknown>>(p.content, {}).archive)
    .map((p) => ({ ...postToItem(site, settings, p), lang: String(parseJson<Record<string, unknown>>(p.content, {}).lang ?? '') }));
  const posts: PostItem[] = allPosts.filter((p) => (languages.length ? (p.lang === '' || p.lang === currentLang) : true));
  // 全部页面（用于 hreflang 查找其它语言版本；不受当前语言过滤影响）
  const allPagesList: PostItem[] = allPosts;
  const postItems = posts.filter((p) => p.kind === 'post');
  const archiveIdx = archiveIndex(settings, postItems.map((p) => ({ tags: p.tags, category: p.category, date: p.date })));
  const ctx: RenderContext = {
    site: siteToRecord(site, settings, opts.baseUrl),
    page: pageData,
    pages: languages.length ? posts : allPosts,
    posts: postItems,
    allPages: allPagesList,
    tags: archiveIdx.tags,
    categories: archiveIdx.categories,
    archive_years: archiveIdx.years,
    year: new Date().getFullYear(),
    lang: opts.lang ?? currentLang ?? site.lang ?? 'en',
    build: opts.build ?? null,
  };
  // P4: page.languages — 该页有的语言版本（可用来做语言切换）
  if (languages.length) {
    const pageLangs: Array<{ lang: string; url: string; code: string; name?: string }> = [];
    const def = languages.find((l) => l.default) ?? languages[0];
    for (const l of languages) {
      const lname = String((l as { name?: string }).name ?? l.code);
      if (l.code === currentLang) pageLangs.push({ lang: String(l.code), url: pageData.url, code: String(l.code), name: lname });
      else if (l.code === def?.code) {
        const base = removeLangPrefix(pageData.path, languages);
        pageLangs.push({ lang: String(l.code), url: siteBaseUrl(site, settings) + (base === '/' ? '/' : base), code: String(l.code), name: lname });
      }
    }
    (pageData as unknown as Record<string, unknown>).languages = pageLangs;
  }
  const layout = theme['layout.html'] ?? DEFAULT_LAYOUT;
  const partials = buildPartials(ctx, site, settings, opts.baseUrl, { preview: opts.preview, theme });
  for (const [k, v] of Object.entries(theme)) {
    if (k.startsWith('partials/')) {
      const name = k.slice('partials/'.length).replace(/\.html$/, '');
      if (!(name in partials)) partials[name] = v;
    }
  }
  // 页面自己的 content.head 追加进 head 末尾？按字段注入到片段里太复杂，改为在 head 片段后拼接
  let out = renderTemplate(layout, ctx as unknown as Record<string, unknown>, { partials });
  // 兜底注入 JSON-LD：layout 只写了 {{@head}} 没写 {{@jsonld}} 时也要输出
  if (!out.includes('application/ld+json')) {
    const j = partials.jsonld;
    const jsonldHtml = typeof j === 'function' ? j({}) : (j ?? '');
    out = out.replace('</head>', `${jsonldHtml}\n</head>`);
  }
  if (typeof pageData.content.head === 'string' && pageData.content.head) {
    out = out.replace('</head>', `${pageData.content.head}\n</head>`);
  }
  // style.css 以 /_theme/style.css 外链；如果 layout 没引用，在 </head> 前补
  if (theme['style.css'] !== undefined && !out.includes('/_theme/style.css')) {
    out = out.replace('</head>', `<link rel="stylesheet" href="/_theme/style.css">\n</head>`);
  }
  return out;
}

export const DEFAULT_LAYOUT = `<!doctype html>
<html lang="{{ lang }}">
<head>
{{@head}}
</head>
<body>
<main>
{{@body}}
</main>
{{@body_end}}
</body>
</html>
`;

/** 模板里必须出现的片段检查（body_end_missing 等） */
export function hasFragment(tpl: string, name: string): boolean {
  return new RegExp(`\\{\\{@${name}(\\s|\\})`).test(tpl);
}

export function stripTpl(tpl: string): string {
  return stripTemplateSyntax(tpl);
}
