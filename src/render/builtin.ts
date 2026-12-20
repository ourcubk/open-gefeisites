// 发布产物生成：sitemap.xml / robots.txt / llms.txt / llms-full.txt / rss.xml / verify_files
import type { PageRow, SiteRow } from '../types';
import { parseJson } from '../types';
import { canonicalUrl, htmlToText, pageToData, resolveTextVars, siteBaseUrl } from './context';
import { isArchivePage } from './archives';

export interface BuiltinFiles {
  robots: string;
  sitemap: string;
  llms: string;
  llms_full: string;
  rss: string;
  verify: Record<string, string>;
  /** 语言前缀（多语言站）→ { sitemap, rss } */
  langs?: Record<string, { sitemap?: string; rss?: string }>;
}

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** 可发布、可进 sitemap 的页面：status=ready（或 published），且不是 noindex，且 content.canonical 未写别的地址 */
export function indexablePages(site: SiteRow, settings: Record<string, unknown>, pages: PageRow[]): PageRow[] {
  const out: PageRow[] = [];
  for (const p of pages) {
    if (p.deleted_at) continue;
    if (p.status !== 'ready' && (p.status as string) !== 'published') continue;
    if (isFileLikePath(p.path)) continue;
    const c = parseJson<Record<string, unknown>>(p.content, {});
    if (c.noindex === true) continue;
    if (c.canonical && c.canonical !== pageToData(site, settings, p).url) continue;
    out.push(p);
  }
  return out;
}

export function isFileLikePath(p: string): boolean {
  const s = p.toLowerCase();
  return /\.(txt|xml|json|md|html\.gz|ico|png|jpg|jpeg|svg|webp|js|css|pdf)$/.test(s);
}

/** sitemap：只列可发布页；lastmod 用内容日期（content.modified / published / updated_at，P2 增量：content.modified 缺省时用 updated_at 但仅内容变化）；草稿/offline 不出现；gone/langs 互指 */
export function buildSitemap(site: SiteRow, settings: Record<string, unknown>, pages: PageRow[]): string {
  const items = indexablePages(site, settings, pages);
  const gone: string[] = Array.isArray(settings.gone_paths) ? (settings.gone_paths as string[]).map((x) => String(x)) : [];
  const goneSet = new Set(gone);
  const filtered = items.filter((p) => !goneSet.has(p.path) && !gone.some((g: string) => g.endsWith('/*') && p.path.startsWith(g.slice(0, -1))));
  const languages = Array.isArray(settings.languages) ? (settings.languages as Array<{ code?: string; mode?: string; path?: string; host?: string; default?: boolean }>) : [];
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">'];
  for (const p of filtered) {
    const data = pageToData(site, settings, p);
    const loc = canonicalUrl(site, settings, p.path, p.kind);
    const content = parseJson<Record<string, unknown>>(p.content, {});
    const lastmod = String(content.modified ?? data.modified ?? content.published ?? data.published ?? '').slice(0, 10);
    lines.push('  <url>');
    lines.push(`    <loc>${xmlEscape(loc)}</loc>`);
    if (lastmod) lines.push(`    <lastmod>${lastmod}</lastmod>`);
    // 多语言互指：只写该页真有对应版本的语言（按 content.lang 或同 path 的语言版本）
    if (languages.length) {
      const pLang = String(content.lang ?? '');
      const variants: Array<{ lang: string; href: string }> = [];
      if (pLang) {
        // 该页属于某个语言版本：找同一逻辑路径的其它语言版本（path 去掉语言前缀）
        variants.push({ lang: pLang, href: loc });
        const basePath = stripLangPrefix(p.path, languages);
        const def = languages.find((l) => l.default) ?? languages[0];
        if (def && def.code !== pLang && !p.path.endsWith('.md')) {
          const defPath = basePath;
          const defPage = items.find((x) => x.path === defPath && !String(parseJson<Record<string, unknown>>(x.content, {}).lang ?? ''));
          if (defPage) variants.push({ lang: String(def.code), href: canonicalUrl(site, settings, defPage.path, defPage.kind) });
          variants.push({ lang: 'x-default', href: defPage ? canonicalUrl(site, settings, defPage.path, defPage.kind) : loc });
        }
      }
      for (const v of variants) lines.push(`    <xhtml:link rel="alternate" hreflang="${xmlEscape(v.lang)}" href="${xmlEscape(v.href)}"/>`);
    }
    lines.push('  </url>');
  }
  lines.push('</urlset>');
  return lines.join('\n') + '\n';
}

function stripLangPrefix(path: string, languages: Array<{ code?: string; mode?: string; path?: string }>): string {
  for (const l of languages) {
    const prefix = l.path || (l.code ? '/' + l.code : '');
    if (!prefix) continue;
    if (path === prefix) return '/';
    if (path.startsWith(prefix + '/')) return path.slice(prefix.length);
  }
  return path;
}

/** robots.txt：内置规则 + settings.robots_extra；不允许给所有爬虫整站封禁 */
export function buildRobots(site: SiteRow, settings: Record<string, unknown>): { text: string; errors: string[] } {
  const errors: string[] = [];
  const base = siteBaseUrl(site, settings);
  const lines: string[] = ['User-agent: *', 'Allow: /'];
  const extra = typeof settings.robots_extra === 'string' ? settings.robots_extra : '';
  const custom: string[] = [];
  if (extra.trim()) {
    const rawLines = extra.split(/\r?\n/);
    let inGroup = false;
    for (let i = 0; i < rawLines.length; i++) {
      const ln = rawLines[i].trim();
      if (!ln || ln.startsWith('#')) { custom.push(rawLines[i]); continue; }
      const m = ln.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
      if (!m) { errors.push(`robots_extra 第 ${i + 1} 行写法不对：${ln}`); continue; }
      const key = m[1].toLowerCase();
      const val = m[2].trim();
      if (key === 'user-agent') { inGroup = true; }
      if (key === 'disallow' && (val === '/' ) && !inGroup) errors.push(`robots_extra 第 ${i + 1} 行：不能给所有爬虫禁全站`);
      if (!['user-agent', 'allow', 'disallow', 'crawl-delay', 'sitemap'].includes(key)) {
        errors.push(`robots_extra 第 ${i + 1} 行：不认识的指令 ${m[1]}`);
        continue;
      }
      custom.push(ln);
    }
  }
  // 如果自定义组里出现 Disallow: / 针对 *，禁止
  const customText = custom.join('\n');
  if (/^User-agent:\s*\*\s*$(?:(?!^User-agent:)[\s\S])*?^Disallow:\s*\/\s*$/m.test(customText)) {
    errors.push('robots_extra 不能给所有爬虫禁全站（Disallow: /）');
  }
  const text = [...lines, ...(custom.length ? [customText] : []), `Sitemap: ${base}/sitemap.xml`, ''].join('\n');
  return { text, errors };
}

/** llms.txt：首页描述 + llms_txt_extra + 按类型分组的页面列表 */
export function buildLlms(site: SiteRow, settings: Record<string, unknown>, pages: PageRow[]): string {
  if (typeof settings.llms_txt === 'string' && settings.llms_txt.trim()) return settings.llms_txt;
  const idx = indexablePages(site, settings, pages);
  const home = idx.find((p) => p.path === '/');
  const name = site.name || site.domain;
  const out: string[] = [`# ${name}`, ''];
  const desc = home?.description || (settings.site_description as string) || '';
  if (desc) out.push(`> ${desc}`, '');
  if (typeof settings.llms_txt_extra === 'string' && settings.llms_txt_extra.trim()) out.push(settings.llms_txt_extra.trim(), '');
  // 自动生成的归档页不列进 llms.txt（sitemap 照常收录）
  const listed = idx.filter((p) => !isArchivePage(p));
  const groups: Array<[string, PageRow[]]> = [
    ['Pages', listed.filter((p) => p.kind === 'page' || p.kind === 'legal')],
    ['Tools', listed.filter((p) => p.kind === 'tool' || p.kind === 'game')],
    ['Posts', listed.filter((p) => p.kind === 'post')],
  ];
  for (const [label, list] of groups) {
    if (!list.length) continue;
    out.push(`## ${label}`);
    for (const p of list) {
      const loc = canonicalUrl(site, settings, p.path, p.kind);
      const d = p.description ? `: ${p.description}` : '';
      out.push(`- [${p.title || p.path}](${loc})${d}`);
    }
    out.push('');
  }
  if (typeof settings.llms_full_txt === 'string' && settings.llms_full_txt.trim()) {
    out.push('## Full Text', `- [Full content](${siteBaseUrl(site, settings)}/llms-full.txt)`, '');
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/** rss.xml（settings.rss=true 时生效）：最新 20 篇 kind=post */
export function buildRss(site: SiteRow, settings: Record<string, unknown>, pages: PageRow[]): string {
  if (settings.rss !== true) return '';
  const base = siteBaseUrl(site, settings);
  const posts = indexablePages(site, settings, pages)
    .filter((p) => p.kind === 'post')
    .map((p) => ({ p, data: pageToData(site, settings, p) }))
    .sort((a, b) => (b.data.published || '').localeCompare(a.data.published || ''))
    .slice(0, 20);
  const lastBuild = posts[0]?.data.modified || new Date().toISOString();
  const name = xmlEscape(site.name || site.domain);
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    '<channel>',
    `  <title>${name}</title>`,
    `  <link>${base}/</link>`,
    `  <description>${xmlEscape((settings.site_description as string) || name)}</description>`,
    `  <language>${xmlEscape(site.lang || 'en')}</language>`,
    `  <lastBuildDate>${xmlEscape(new Date(lastBuild).toUTCString())}</lastBuildDate>`,
    `  <atom:link href="${base}/rss.xml" rel="self" type="application/rss+xml" />`,
  ];
  for (const { p, data } of posts) {
    const url = canonicalUrl(site, settings, p.path, p.kind);
    const desc = p.description || htmlToText(data.body_html).slice(0, 160);
    const cat = data.content.category || (Array.isArray(data.content.tags) ? (data.content.tags as string[]).join(',') : '');
    lines.push('  <item>');
    lines.push(`    <title>${xmlEscape(data.title)}</title>`);
    lines.push(`    <link>${xmlEscape(url)}</link>`);
    lines.push(`    <guid isPermaLink="true">${xmlEscape(url)}</guid>`);
    lines.push(`    <description>${xmlEscape(desc)}</description>`);
    if (data.published) lines.push(`    <pubDate>${xmlEscape(new Date(data.published).toUTCString())}</pubDate>`);
    if (cat) lines.push(`    <category>${xmlEscape(String(cat))}</category>`);
    lines.push('  </item>');
  }
  lines.push('</channel>', '</rss>');
  return lines.join('\n') + '\n';
}

export function buildVerifyFiles(settings: Record<string, unknown>): Record<string, string> {
  const v = settings.verify_files;
  if (!v || typeof v !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const path = k.startsWith('/') ? k : '/' + k;
    if (path.startsWith('/') && !path.includes('..')) out[path] = String(val ?? '');
  }
  return out;
}

/** llms-full.txt：settings.llms_full_txt 为字符串时直接用原文；为 true 时自动汇总所有可索引页面全文 */
export function buildLlmsFull(site: SiteRow, settings: Record<string, unknown>, pages: PageRow[]): string {
  if (typeof settings.llms_full_txt === 'string' && settings.llms_full_txt.trim()) return settings.llms_full_txt;
  if (settings.llms_full_txt !== true) return '';
  const base = siteBaseUrl(site, settings);
  const out: string[] = [`# ${site.name || site.domain}`, ''];
  for (const p of indexablePages(site, settings, pages)) {
    if (isArchivePage(p)) continue;
    const data = pageToData(site, settings, p);
    out.push(`## ${data.title || p.path}`, '', `URL: ${base}${p.path === '/' ? '/' : p.path}`, '');
    if (data.description) out.push(data.description, '');
    out.push(htmlToText(String(data.body_html ?? '')).trim(), '');
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/** 生成全部内置产物（发布时写入 published_meta.builtin） */
export function buildAll(settings: Record<string, unknown>, site: SiteRow, pages: PageRow[]): BuiltinFiles {
  const robots = buildRobots(site, settings);
  const languages = Array.isArray(settings.languages) ? (settings.languages as Array<{ code?: string; mode?: string; path?: string; host?: string; default?: boolean }>) : [];
  const langs: Record<string, { sitemap?: string; rss?: string }> = {};
  if (languages.length) {
    for (const l of languages) {
      const code = String(l.code ?? '');
      if (!code) continue;
      const prefix = l.mode === 'subdir' || l.mode === 'path' ? String(l.path ?? ('/' + code)) : '';
      const lp = pages.filter((p) => {
        const pl = String(parseJson<Record<string, unknown>>(p.content, {}).lang ?? '');
        if (pl) return pl === code;
        if (prefix && (p.path === prefix || p.path.startsWith(prefix + '/'))) return true;
        return false;
      });
      const mapPath = (p: PageRow) => {
        if (l.mode !== 'subdir' && l.mode !== 'path') return p;
        const path = prefix && !(p.path === prefix || p.path.startsWith(prefix + '/')) ? (prefix + (p.path === '/' ? '/' : p.path)) : p.path;
        return { ...p, path };
      };
      const mapped = lp.map(mapPath);
      langs[code] = {
        sitemap: mapped.length ? buildSitemap(site, settings, mapped) : undefined,
        rss: buildRss(site, settings, mapped) || undefined,
      };
    }
  }
  return {
    robots: robots.text,
    sitemap: buildSitemap(site, settings, pages),
    llms: buildLlms(site, settings, pages),
    llms_full: buildLlmsFull(site, settings, pages),
    rss: buildRss(site, settings, pages),
    verify: buildVerifyFiles(settings),
    langs,
  };
}
