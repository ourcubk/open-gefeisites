// 内容站归档页：标签 / 分类 / 年份归档 + 分页 + /archive 索引。
// 发布时自动生成（写进版本快照 + published_pages），运行时像普通页面一样渲染；sitemap 自动收录。
// 依赖保持单向：只 import types / template（不 import context / builtin，避免循环依赖）。
import type { PageRow, SiteRow } from '../types';
import { parseJson, uid } from '../types';
import { htmlEscape as esc } from './template';

export interface ArchivesConfig {
  enabled: boolean;
  page_size: number;
  tag_base: string;
  category_base: string;
  archive_base: string;
  include_tag: boolean;
  include_category: boolean;
  include_archive: boolean;
}

export interface ArchiveIndexItem {
  name: string;
  slug: string;
  url: string;
  count: number;
}

export interface ArchivePost {
  path: string;
  title: string;
  description: string;
  date: string;
  tags: string[];
  category: string;
  updated_at: string;
  post: PageRow;
}

export function normalizeArchiveBase(v: unknown, fallback: string): string {
  let s = typeof v === 'string' && v.trim() ? v.trim() : fallback;
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return s || fallback;
}

/** 读取 settings.archives：默认开启；archives:false 或 archives.enabled:false 关闭 */
export function archivesConfig(settings: Record<string, unknown>): ArchivesConfig {
  const raw = settings.archives && typeof settings.archives === 'object' && !Array.isArray(settings.archives)
    ? (settings.archives as Record<string, unknown>)
    : null;
  const enabled = settings.archives === false ? false : (raw ? raw.enabled !== false : true);
  const pageSizeRaw = Number(raw?.page_size);
  const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw >= 1 ? Math.min(100, Math.floor(pageSizeRaw)) : 10;
  const items = Array.isArray(raw?.items) ? (raw!.items as unknown[]).map((x) => String(x).toLowerCase()) : ['tag', 'category', 'archive'];
  return {
    enabled,
    page_size: pageSize,
    tag_base: normalizeArchiveBase(raw?.tag_base, '/tags'),
    category_base: normalizeArchiveBase(raw?.category_base, '/category'),
    archive_base: normalizeArchiveBase(raw?.archive_base, '/archive'),
    include_tag: items.includes('tag') || items.includes('tags'),
    include_category: items.includes('category') || items.includes('categories'),
    include_archive: items.includes('archive') || items.includes('archives'),
  };
}

/** 标签/分类名 → URL 片段（小写、空白转连字符、非 ASCII 做 percent-encode） */
export function archiveSlug(name: string): string {
  const s = String(name ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/[{}<>"\\^`|]/g, '');
  if (!s) return '';
  return encodeURIComponent(s).replace(/%2F/gi, '-');
}

/** 可进归档的文章：可发布（ready/published）、kind=post、非 noindex；按发布日期倒序 */
export function archivePosts(pages: PageRow[]): ArchivePost[] {
  const out: ArchivePost[] = [];
  for (const p of pages) {
    if (p.deleted_at) continue;
    if (p.status !== 'ready' && (p.status as string) !== 'published') continue;
    if (p.kind !== 'post') continue;
    const c = parseJson<Record<string, unknown>>(p.content, {});
    if (c.noindex === true) continue;
    if (c.archive && typeof c.archive === 'object') continue;
    const tags = Array.isArray(c.tags) ? c.tags.map((t) => String(t).trim()).filter(Boolean) : [];
    const category = typeof c.category === 'string' ? c.category.trim() : '';
    const date = String(c.published ?? c.date ?? p.created_at ?? p.updated_at ?? '').slice(0, 10);
    out.push({
      path: p.path,
      title: p.title || p.path,
      description: p.description || '',
      date,
      tags,
      category,
      updated_at: p.updated_at || '',
      post: p,
    });
  }
  out.sort((a, b) => (b.date || '').localeCompare(a.date || '') || a.path.localeCompare(b.path));
  return out;
}

/** 归档索引（给模板用：{{#each tags}} / {{#each categories}} / {{#each archive_years}}） */
export function archiveIndex(
  settings: Record<string, unknown>,
  posts: Array<{ tags?: string[]; category?: string; date?: string }>,
): { tags: ArchiveIndexItem[]; categories: ArchiveIndexItem[]; years: ArchiveIndexItem[] } {
  const cfg = archivesConfig(settings);
  const tagMap = new Map<string, { name: string; count: number }>();
  const catMap = new Map<string, { name: string; count: number }>();
  const yearMap = new Map<string, { name: string; count: number }>();
  for (const p of posts) {
    for (const t of p.tags ?? []) {
      const name = String(t).trim();
      const slug = archiveSlug(name);
      if (!slug) continue;
      const cur = tagMap.get(slug);
      if (cur) cur.count++;
      else tagMap.set(slug, { name, count: 1 });
    }
    const cat = String(p.category ?? '').trim();
    if (cat) {
      const slug = archiveSlug(cat);
      if (slug) {
        const cur = catMap.get(slug);
        if (cur) cur.count++;
        else catMap.set(slug, { name: cat, count: 1 });
      }
    }
    const year = String(p.date ?? '').slice(0, 4);
    if (/^\d{4}$/.test(year)) {
      const cur = yearMap.get(year);
      if (cur) cur.count++;
      else yearMap.set(year, { name: year, count: 1 });
    }
  }
  const toList = (map: Map<string, { name: string; count: number }>, base: string): ArchiveIndexItem[] =>
    [...map.entries()]
      .map(([slug, v]) => ({ name: v.name, slug, url: `${base}/${slug}`, count: v.count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const years: ArchiveIndexItem[] = [...yearMap.entries()]
    .map(([slug, v]) => ({ name: v.name, slug, url: `${cfg.archive_base}/${slug}`, count: v.count }))
    .sort((a, b) => b.name.localeCompare(a.name));
  return {
    tags: cfg.include_tag ? toList(tagMap, cfg.tag_base) : [],
    categories: cfg.include_category ? toList(catMap, cfg.category_base) : [],
    years: cfg.include_archive ? years : [],
  };
}

function archiveLabels(lang: string) {
  const l = String(lang ?? 'en').toLowerCase();
  const zh = l.startsWith('zh') || l === 'cn' || l.startsWith('cn-');
  if (zh) {
    return {
      tagged: (n: string) => `标签：${n}`,
      category: (n: string) => `分类：${n}`,
      year: (n: string) => `${n} 年归档`,
      archiveIndex: '文章归档',
      count: (n: number) => `共 ${n} 篇文章`,
      pageOf: (a: number, b: number) => `第 ${a} / ${b} 页`,
      prev: '上一页',
      next: '下一页',
      years: '按年份',
      tags: '标签',
      categories: '分类',
    };
  }
  return {
    tagged: (n: string) => `Posts tagged “${n}”`,
    category: (n: string) => `Category “${n}”`,
    year: (n: string) => `Posts from ${n}`,
    archiveIndex: 'Archive',
    count: (n: number) => `${n} posts`,
    pageOf: (a: number, b: number) => `Page ${a} of ${b}`,
    prev: 'Previous',
    next: 'Next',
    years: 'Years',
    tags: 'Tags',
    categories: 'Categories',
  };
}

/** 归档页路径（按设置 + 现有可发布文章计算）；供体检的死链判断等复用 */
export function archivePathsFor(site: SiteRow, settings: Record<string, unknown>, pages: PageRow[]): string[] {
  return buildArchivePages(site, settings, pages).map((p) => p.path);
}

/** 生成全部归档页（PageRow 形式，可直接进入发布快照与 published_pages） */
export function buildArchivePages(site: SiteRow, settings: Record<string, unknown>, pages: PageRow[]): PageRow[] {
  const cfg = archivesConfig(settings);
  if (!cfg.enabled) return [];
  const posts = archivePosts(pages);
  if (!posts.length) return [];
  const existing = new Set(pages.filter((p) => !p.deleted_at).map((p) => p.path));
  const L = archiveLabels(String(site.lang ?? 'en'));
  const siteName = site.name || site.domain;
  const updatedAt = posts.map((p) => p.updated_at).filter(Boolean).sort().pop() || '';
  const out: PageRow[] = [];

  const makePage = (o: {
    path: string;
    type: 'tag' | 'category' | 'archive' | 'index';
    name: string;
    heading: string;
    items: ArchivePost[];
    totalItems: number;
    totalPages: number;
    pageNo: number;
    basePath: string;
    latestDate: string;
    body: string;
  }): PageRow => {
    const titleRaw = `${o.heading} · ${siteName}`;
    const title = titleRaw.length > 70 ? titleRaw.slice(0, 69) + '…' : titleRaw;
    const descRaw = `${o.heading} · ${L.count(o.totalItems)}`;
    const description = descRaw.length > 170 ? descRaw.slice(0, 169) + '…' : descRaw;
    const prevPath = o.pageNo <= 1 ? null : o.pageNo === 2 ? o.basePath : `${o.basePath}/page/${o.pageNo - 1}`;
    const nextPath = o.pageNo >= o.totalPages ? null : `${o.basePath}/page/${o.pageNo + 1}`;
    const archive = {
      type: o.type,
      name: o.name,
      slug: o.type === 'index' ? '' : o.basePath.slice(o.basePath.lastIndexOf('/') + 1),
      base: o.basePath,
      page: o.pageNo,
      page_size: cfg.page_size,
      total_items: o.totalItems,
      total_pages: o.totalPages,
      prev: prevPath,
      next: nextPath,
      url: o.basePath,
    };
    const content = JSON.stringify({
      archive,
      published: o.latestDate || undefined,
      modified: o.latestDate || undefined,
    });
    return {
      id: uid('pg'),
      site_id: site.id,
      path: o.path,
      kind: 'page',
      title,
      description,
      body: o.body,
      format: 'html',
      content,
      status: 'ready',
      version: 1,
      updated_at: updatedAt,
      updated_by: 'archive',
      created_at: updatedAt || '',
      deleted_at: null,
    };
  };

  const listBody = (heading: string, items: ArchivePost[], summary: string, nav: string): string => {
    const li = items
      .map((p) => `<li><a href="${esc(p.path)}">${esc(p.title)}</a>${p.date ? ` <time datetime="${esc(p.date)}">${esc(p.date)}</time>` : ''}</li>`)
      .join('\n');
    return `<h1>${esc(heading)}</h1>\n<p class="archive-summary">${esc(summary)}</p>\n<ul class="archive-list">\n${li}\n</ul>${nav ? `\n${nav}` : ''}`;
  };

  const addPaginated = (type: 'tag' | 'category' | 'archive', name: string, basePath: string, heading: string, items: ArchivePost[]) => {
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / cfg.page_size));
    const latestDate = items[0]?.date || '';
    for (let pageNo = 1; pageNo <= totalPages; pageNo++) {
      const path = pageNo === 1 ? basePath : `${basePath}/page/${pageNo}`;
      if (existing.has(path) || out.some((p) => p.path === path)) continue;
      const slice = items.slice((pageNo - 1) * cfg.page_size, pageNo * cfg.page_size);
      const prevPath = pageNo <= 1 ? null : pageNo === 2 ? basePath : `${basePath}/page/${pageNo - 1}`;
      const nextPath = pageNo >= totalPages ? null : `${basePath}/page/${pageNo + 1}`;
      const nav = totalPages > 1
        ? `<nav class="archive-pagination" aria-label="pagination">${prevPath ? `<a href="${esc(prevPath)}" rel="prev">${esc(L.prev)}</a> ` : ''}<span>${esc(L.pageOf(pageNo, totalPages))}</span>${nextPath ? ` <a href="${esc(nextPath)}" rel="next">${esc(L.next)}</a>` : ''}</nav>`
        : '';
      const summary = pageNo === 1 ? L.count(total) : `${L.count(total)} · ${L.pageOf(pageNo, totalPages)}`;
      out.push(makePage({
        path, type, name, heading, items: slice, totalItems: total, totalPages: totalPages, pageNo, basePath,
        latestDate, body: listBody(heading, slice, summary, nav),
      }));
    }
  };

  if (cfg.include_tag) {
    const groups = new Map<string, { name: string; items: ArchivePost[] }>();
    for (const p of posts) {
      for (const t of p.tags) {
        const slug = archiveSlug(t);
        if (!slug) continue;
        const g = groups.get(slug);
        if (g) { if (!g.items.includes(p)) g.items.push(p); }
        else groups.set(slug, { name: t, items: [p] });
      }
    }
    for (const [slug, g] of groups) {
      addPaginated('tag', g.name, `${cfg.tag_base}/${slug}`, L.tagged(g.name), g.items);
    }
  }

  if (cfg.include_category) {
    const groups = new Map<string, { name: string; items: ArchivePost[] }>();
    for (const p of posts) {
      if (!p.category) continue;
      const slug = archiveSlug(p.category);
      if (!slug) continue;
      const g = groups.get(slug);
      if (g) g.items.push(p);
      else groups.set(slug, { name: p.category, items: [p] });
    }
    for (const [slug, g] of groups) {
      addPaginated('category', g.name, `${cfg.category_base}/${slug}`, L.category(g.name), g.items);
    }
  }

  if (cfg.include_archive) {
    // 年份归档
    const yearGroups = new Map<string, ArchivePost[]>();
    for (const p of posts) {
      const y = p.date.slice(0, 4);
      if (!/^\d{4}$/.test(y)) continue;
      const arr = yearGroups.get(y) ?? [];
      arr.push(p);
      yearGroups.set(y, arr);
    }
    for (const [y, items] of yearGroups) {
      addPaginated('archive', y, `${cfg.archive_base}/${y}`, L.year(y), items);
    }
    // /archive 索引页（年份 + 标签 + 分类入口）
    const indexPath = cfg.archive_base;
    if (!existing.has(indexPath) && !out.some((p) => p.path === indexPath)) {
      const idx = archiveIndex(settings, posts.map((p) => ({ tags: p.tags, category: p.category, date: p.date })));
      const linkList = (list: ArchiveIndexItem[]) => list.map((x) => `<li><a href="${esc(x.url)}">${esc(x.name)}</a> (${x.count})</li>`).join('\n');
      const parts: string[] = [`<h1>${esc(L.archiveIndex)}</h1>`, `<p class="archive-summary">${esc(L.count(posts.length))}</p>`];
      if (idx.years.length) parts.push(`<h2>${esc(L.years)}</h2>`, `<ul>\n${linkList(idx.years)}\n</ul>`);
      if (idx.tags.length) parts.push(`<h2>${esc(L.tags)}</h2>`, `<ul>\n${linkList(idx.tags)}\n</ul>`);
      if (idx.categories.length) parts.push(`<h2>${esc(L.categories)}</h2>`, `<ul>\n${linkList(idx.categories)}\n</ul>`);
      out.push(makePage({
        path: indexPath, type: 'index', name: L.archiveIndex, heading: L.archiveIndex, items: [], totalItems: posts.length,
        totalPages: 1, pageNo: 1, basePath: indexPath, latestDate: posts[0]?.date || '', body: parts.join('\n'),
      }));
    }
  }

  return out;
}

/** 判断页面是否为自动生成的归档页 */
export function isArchivePage(p: Pick<PageRow, 'content'>): boolean {
  const c = parseJson<Record<string, unknown>>(p.content, {});
  return Boolean(c.archive && typeof c.archive === 'object');
}
