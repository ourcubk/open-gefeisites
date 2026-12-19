// 渲染上下文与内置片段（{{@head}} / {{@body}} / {{@body_end}} / {{@icon}} 等）
import type { Env, PageRow, SiteRow } from '../types';
import { parseJson } from '../types';
import { jsonLdType } from '../paths';
import { htmlEscape, renderTemplate, stripTemplateSyntax, type Partials } from './template';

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
}

export interface RenderContext {
  site: Record<string, unknown>;
  page: PageData;
  pages: PostItem[];
  posts: PostItem[];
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
  const ogImage = (pageMeta.image ? String(pageMeta.image) : '') || (settings.site_logo ? String(settings.site_logo) : '');
  const head: string[] = [];
  head.push(`<meta charset="utf-8">`);
  head.push(`<meta name="viewport" content="width=device-width, initial-scale=1">`);
  if (settings.head_html_top) head.push(String(settings.head_html_top));
  const titleText = resolveTextVars(page.title, { siteName: site.name || site.domain, siteDomain: site.domain, year: ctx.year, data: (settings.site_data as Record<string, unknown>) ?? {} });
  head.push(`<title>${htmlEscape(titleText)}</title>`);
  const desc = resolveTextVars(page.description, { siteName: site.name || site.domain, siteDomain: site.domain, year: ctx.year, data: (settings.site_data as Record<string, unknown>) ?? {} });
  if (desc) {
    head.push(`<meta name="description" content="${htmlEscape(desc)}">`);
    head.push(`<meta property="og:description" content="${htmlEscape(desc)}">`);
    head.push(`<meta name="twitter:description" content="${htmlEscape(desc)}">`);
  }
  head.push(`<meta property="og:title" content="${htmlEscape(titleText)}">`);
  head.push(`<meta name="twitter:title" content="${htmlEscape(titleText)}">`);
  head.push(`<meta property="og:type" content="${page.kind === 'post' ? 'article' : 'website'}">`);
  head.push(`<meta property="og:url" content="${htmlEscape(canonical || page.url)}">`);
  head.push(`<meta name="twitter:card" content="${ogImage ? 'summary_large_image' : 'summary'}">`);
  if (ogImage) head.push(`<meta property="og:image" content="${htmlEscape(resolveTextVars(ogImage, { siteName: site.name || site.domain, siteDomain: site.domain, year: ctx.year }))}">`);
  head.push(`<meta name="theme-color" content="#ffffff">`);
  if (robots) head.push(`<meta name="robots" content="${htmlEscape(robots)}">`);
  head.push(`<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">`);
  head.push(`<link rel="icon" type="image/png" sizes="96x96" href="/favicon-96.png">`);
  head.push(`<link rel="alternate" type="application/rss+xml" title="${htmlEscape(site.name || site.domain)}" href="/rss.xml">`);
  head.push(`<meta name="theme-color" content="#ffffff">`);
  // hreflang：只写该页真有的语言 + x-default（v0.1 单语言，占位）
  if (Array.isArray(pageMeta.languages)) {
    for (const l of pageMeta.languages as Array<{ lang: string; url: string }>) {
      head.push(`<link rel="alternate" hreflang="${htmlEscape(l.lang)}" href="${htmlEscape(l.url)}">`);
    }
    const def = (pageMeta.languages as Array<{ lang: string; url: string }>).find((l) => l.lang === String(pageMeta.default_lang ?? 'en')) ?? (pageMeta.languages as Array<{ lang: string; url: string }>)[0];
    if (def) head.push(`<link rel="alternate" hreflang="x-default" href="${htmlEscape(def.url)}">`);
  }
  if (settings.head_html) head.push(String(settings.head_html));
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
  const icon = settings.site_icon
    ? `<link rel="icon" href="${htmlEscape(String(settings.site_icon))}">`
    : `<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">`;
  const bodyEnd: string[] = [];
  const hasScript = Boolean(opts.theme?.['script.js']);
  if (hasScript) {
    // 脚本以 /_theme/script.js 外链形式由 layout 引用（见 renderPage），这里不内联
  }
  if (settings.footer_html) bodyEnd.push(String(settings.footer_html));
  return {
    head: () => meta,
    meta: () => meta,
    jsonld: () => jsonld,
    icon: () => icon,
    body: () => page.body_html,
    body_end: () => (hasScript ? `<script src="/_theme/script.js" defer></script>\n` : '') + bodyEnd.join('\n'),
  };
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
  const posts: PostItem[] = allPages
    .filter((p) => p.status === 'ready' || (p.status as string) === 'published')
    .map((p) => postToItem(site, settings, p));
  const ctx: RenderContext = {
    site: siteToRecord(site, settings, opts.baseUrl),
    page: pageData,
    pages: posts,
    posts: posts.filter((p) => p.kind === 'post'),
    year: new Date().getFullYear(),
    lang: opts.lang ?? site.lang ?? 'en',
    build: opts.build ?? null,
  };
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
