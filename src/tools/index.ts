// MCP 工具注册（v0.1：站点/主题/页面/体检/发布/版本/素材/预览/待办/引导）
import { defineTool, requireString, optionalString, boolArg, arrayArg, objectArg, type ToolCallContext } from './base';
import {
  getSettings, getSiteById, resolveSite, listPages, getPage, listThemeFiles, getThemeFile, putThemeFile,
  normalizePath, normalizeThemePath, hintThemePath, getPageById, logAudit,
} from '../db';
import { validateTemplate, TemplateSyntaxError } from '../render/template';
import { renderPage } from '../render/context';
import { runCheck, syncIssues, themeFromRows, type CheckResult } from '../check';
import {
  publishSite, rollbackSite, softDeletePage, restoreTrash, purgeExpiredTrash, signPreview, PREVIEW_TTL_MS,
  othersForSimilarity, validateRedirects,
} from '../publish';
import { listVersions, latestVersion, getVersion, listIssues } from '../db';
import { SETTINGS_KEYS, ToolError, uid, nowIso, parseJson, sha256Hex } from '../types';
import type { PageRow, SiteRow, ThemeFileRow } from '../types';
import { GUIDE_SEGMENTS } from '../guide';
import { starterThemeFiles, starterHomeBody } from '../theme-starter';

// ---------------- helpers ----------------
async function siteOf(args: Record<string, unknown>, ctx: ToolCallContext): Promise<SiteRow> {
  const ref = optionalString(args, 'site') || optionalString(args, 'site_id') || optionalString(args, 'domain');
  if (!ref) throw new ToolError('not_found', '缺少站点参数 site', '先调用 list_sites 或 create_site 拿到 site（站点 id 或域名都行）。');
  const site = await resolveSite(ctx.env.DB, ref);
  if (!site) {
    const sites = await ctx.env.DB.prepare('SELECT id, domain FROM sites').all<{ id: string; domain: string }>();
    const list = (sites.results ?? []).map((s) => `${s.domain}(${s.id})`).join('、');
    throw new ToolError('not_found', `找不到站点 ${ref}`, list ? `可用站点：${list}` : '还没有站点，先调用 create_site 创建。');
  }
  return site;
}

function pageSummary(p: PageRow) {
  return { path: p.path, kind: p.kind, title: p.title, description: p.description, status: p.status, version: p.version, updated_at: p.updated_at };
}

const SITE_REF_SCHEMA = {
  site: { type: 'string', description: '站点 id 或域名（都行）' },
};

function jsonSchema(props: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties: props, required, additionalProperties: true };
}

// ---------------- 站点 ----------------
defineTool({
  name: 'create_site',
  description: '创建一个站点并自动创建首页和默认主题（layout/style/script）。返回 site_id、domain 与 next_steps。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({
    domain: { type: 'string', description: '主域名，如 example.com（不带协议）' },
    name: { type: 'string', description: '站点名称' },
    type: { type: 'string', description: '网站类型：game / tool / ai / content / multilingual / migrate，默认 content' },
    lang: { type: 'string', description: '站点语言，如 en / zh，默认 en' },
    site: { type: 'string', description: '别名：domain' },
    host: { type: 'string', description: '别名：domain' },
  }, ['domain']),
  async handler(args, ctx) {
    const rawDomain = optionalString(args, 'domain') || optionalString(args, 'site') || optionalString(args, 'host');
    if (!rawDomain) throw new ToolError('bad_input', '缺少必填参数 domain', '例如 { "domain": "example.com", "name": "My Site" }');
    const domain = rawDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '').replace(/^www\./, '').toLowerCase();
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain) || domain.length > 253) {
      throw new ToolError('bad_input', `域名格式不对：${rawDomain}`, '传裸域名，如 example.com；不要带协议、空格或路径。');
    }
    const existed = await ctx.env.DB.prepare('SELECT id FROM sites WHERE domain = ?').bind(domain).first();
    if (existed) {
      throw new ToolError('conflict', `站点 ${domain} 已存在`, `用 get_site 查看，或换一个域名。`);
    }
    const type = optionalString(args, 'type', 'content').toLowerCase();
    const validTypes = ['game', 'tool', 'ai', 'content', 'multilingual', 'migrate', 'blog'];
    if (!validTypes.includes(type)) throw new ToolError('bad_input', `网站类型 ${type} 不支持`, `可选：${validTypes.join(' / ')}（类型只是标签，不影响渲染）。`);
    const lang = optionalString(args, 'lang', 'en') || 'en';
    const name = optionalString(args, 'name') || domain;
    const id = uid('site');
    const now = nowIso();
    const site: SiteRow = { id, domain, name, type, lang, status: 'draft', settings: '{}', created_at: now, updated_at: now };
    await ctx.env.DB.prepare('INSERT INTO sites (id, domain, name, type, lang, status, settings, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(site.id, site.domain, site.name, site.type, site.lang, site.status, site.settings, site.created_at, site.updated_at).run();
    // 默认新手主题：layout + partials/header + partials/footer + style + script
    for (const f of starterThemeFiles()) {
      await putThemeFile(ctx.env.DB, id, f.path, f.content, await sha16(f.content), ctx.actor);
    }
    // 默认首页草稿（新手模板首页；可直接改文案或整体重写）
    await ctx.env.DB.prepare('INSERT INTO pages (id, site_id, path, kind, title, description, body, format, content, status, version, updated_at, updated_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(uid('pg'), id, '/', 'page', name, '', starterHomeBody(name), 'html', '{}', 'draft', 1, now, ctx.actor, now).run();
    await logAudit(ctx.env.DB, 'create_site', `${domain}（${type}）`, ctx.actor, id);
    return {
      site_id: id,
      domain,
      name,
      type,
      status: 'draft',
      theme: 'starter（默认新手主题：layout.html + partials/header.html + partials/footer.html + style.css + script.js）',
      next_steps: [
        '调用 get_guide 分段阅读建站指南（guide=site / theme / page）',
        '已带默认新手主题与首页草稿：直接用 page_upsert 改内容，theme_put / theme_edit 改成自己的样式',
        '调用 check 做发布前体检，按「必须改」逐条修复',
        '调用 publish 发布，再用 preview 验收',
      ],
    };
  },
});

defineTool({
  name: 'list_sites',
  description: '列出所有站点（域名、类型、状态、页面数、当前发布版本）。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema({}),
  async handler(_args, ctx) {
    const rows = await ctx.env.DB.prepare(`
      SELECT s.id, s.domain, s.name, s.type, s.lang, s.status, s.created_at, s.updated_at,
        (SELECT COUNT(*) FROM pages p WHERE p.site_id = s.id AND p.deleted_at IS NULL) AS pages_count,
        (SELECT version FROM published_meta m WHERE m.site_id = s.id) AS published_version
      FROM sites s ORDER BY s.updated_at DESC
    `).all<Record<string, unknown>>();
    const sites = rows.results ?? [];
    return { count: sites.length, sites };
  },
});

defineTool({
  name: 'get_site',
  description: '查看一个站点的详情：设置、页面列表、主题文件列表、当前发布版本。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema(SITE_REF_SCHEMA, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const pages = await listPages(ctx.env.DB, site.id);
    const theme = await listThemeFiles(ctx.env.DB, site.id);
    const meta = await ctx.env.DB.prepare('SELECT version, published_at FROM published_meta WHERE site_id = ?').bind(site.id).first<{ version: number; published_at: string }>();
    const latest = await latestVersion(ctx.env.DB, site.id);
    return {
      site: { id: site.id, domain: site.domain, name: site.name, type: site.type, lang: site.lang, status: site.status, settings: parseJson(site.settings, {}) },
      pages: pages.map(pageSummary),
      theme_files: theme.map((f) => ({ path: f.path, version: f.version, bytes: f.content.length, updated_at: f.updated_at })),
      current_version: meta?.version ?? 0,
      published_at: meta?.published_at ?? '',
      latest_version: latest?.number ?? 0,
    };
  },
});

defineTool({
  name: 'update_site',
  description: '更新站点信息：name / type / lang / settings（部分更新；settings 里的键见 docs/guide 的 settings 段）。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    name: { type: 'string' },
    type: { type: 'string' },
    lang: { type: 'string' },
    settings: { type: 'object', description: '要合并写入的站点设置（部分更新）' },
  }, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const settings = getSettings(site);
    const patch = objectArg(args.settings);
    const rejected: string[] = [];
    if (patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (!(SETTINGS_KEYS as readonly string[]).includes(k)) { rejected.push(k); continue; }
        if (v === null) delete settings[k]; else settings[k] = v;
      }
    }
    const newName = args.name !== undefined ? optionalString(args, 'name') : site.name;
    const newType = args.type !== undefined ? optionalString(args, 'type', site.type) : site.type;
    const newLang = args.lang !== undefined ? optionalString(args, 'lang', site.lang) : site.lang;
    const pages = await listPages(ctx.env.DB, site.id);
    const redir = validateRedirects(settings, pages);
    // 同步已发布页面里的 settings（按需）
    await ctx.env.DB.prepare('UPDATE sites SET name=?, type=?, lang=?, settings=?, updated_at=? WHERE id=?')
      .bind(newName, newType, newLang, JSON.stringify(settings), nowIso(), site.id).run();
    const warnings: string[] = [];
    if (rejected.length) warnings.push(`未识别的设置键已忽略：${rejected.join('、')}（可用键：${SETTINGS_KEYS.join('、')}）`);
    if (redir.errors.length) warnings.push(`redirects 有问题：${redir.errors.join('；')}`);
    return { site_id: site.id, domain: site.domain, updated: true, settings, warnings };
  },
});

// ---------------- 主题 ----------------
defineTool({
  name: 'theme_put',
  description: '整文件写入主题文件。path 只能是 layout.html、style.css、script.js、partials/<名字>.html。返回 sha、大小与语法检查结果。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    path: { type: 'string', description: 'layout.html | style.css | script.js | partials/header.html' },
    content: { type: 'string' },
    body: { type: 'string', description: '别名：content' },
  }, ['site', 'path']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const rawPath = requireString(args, 'path');
    const content = args.content !== undefined ? requireString(args, 'content') : (args.body !== undefined ? optionalString(args, 'body') : '');
    if (args.content === undefined && args.body === undefined) throw new ToolError('bad_input', '缺少内容参数 content');
    const path = normalizeThemePath(rawPath);
    const allowed = /^(layout\.html|style\.css|script\.js|partials\/[a-z0-9_-]+\.html)$/;
    if (!allowed.test(path)) {
      const guess = hintThemePath(rawPath);
      throw new ToolError('bad_input', `主题文件路径不支持：${rawPath}`, guess && guess !== path
        ? `是不是想写 ${guess}？只能写 layout.html、style.css、script.js、partials/<名字>.html。`
        : '只能写 layout.html、style.css、script.js、partials/<名字>.html 这几类文件。');
    }
    if (content.length > 200_000) throw new ToolError('bad_input', `主题文件 ${path} 太大（${content.length} 字符），上限 200000 字符，请精简。`);
    const warn: string[] = [];
    if (path.endsWith('.html')) {
      try { validateTemplate(content); } catch (e) {
        if (e instanceof TemplateSyntaxError) {
          throw new ToolError('bad_input', e.message, '检查模板里 {{ }} 是否成对，{{#if}}/{{#each}} 是否有闭合 {{/if}}/{{/each}}。');
        }
        throw e;
      }
      if (!content.includes('{{@head}}') && path === 'layout.html') warn.push('layout.html 没写 {{@head}}，页面会缺少 title/description/JSON-LD；在 </head> 前加上 {{@head}}。');
      if (!content.includes('{{@body}}') && path === 'layout.html') warn.push('layout.html 没写 {{@body}}，页面正文不会输出。');
      if (!content.includes('{{@body_end}}') && path === 'layout.html') warn.push('layout.html 没写 {{@body_end}}，script.js 与 body_end 内容不会加载；在 </body> 前加上 {{@body_end}}。');
    }
    const row = await putThemeFile(ctx.env.DB, site.id, path, content, await sha16(content), ctx.actor);
    await logAudit(ctx.env.DB, 'theme_put', `${path} (${content.length} 字符)`, ctx.actor, site.id);
    return { site_id: site.id, path: row.path, sha: row.sha, bytes: content.length, version: row.version, warnings: warn };
  },
});

defineTool({
  name: 'theme_get',
  description: '读主题文件：传 path 读单个文件（返回 content），不传 path 返回文件列表。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    path: { type: 'string', description: '可选；不传则列出全部主题文件' },
  }, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const p = optionalString(args, 'path');
    if (!p) {
      const files = await listThemeFiles(ctx.env.DB, site.id);
      return { site_id: site.id, files: files.map((f) => ({ path: f.path, bytes: f.content.length, version: f.version, updated_at: f.updated_at })) };
    }
    const path = normalizeThemePath(p);
    const f = await getThemeFile(ctx.env.DB, site.id, path);
    if (!f) {
      const guess = hintThemePath(p);
      const files = await listThemeFiles(ctx.env.DB, site.id);
      throw new ToolError('not_found', `主题文件 ${p} 不存在`, `现有：${files.map((x) => x.path).join('、') || '无'}${guess && guess !== path ? `；你是不是想读 ${guess}` : ''}`);
    }
    return { site_id: site.id, path: f.path, content: f.content, sha: f.sha, version: f.version, bytes: f.content.length, updated_at: f.updated_at };
  },
});

defineTool({
  name: 'theme_edit',
  description: '局部修改主题文件：old_string 必须恰好出现 1 次（否则报 stale/冲突），支持 replace_all。不要整文件重写时用它。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    path: { type: 'string' },
    old_string: { type: 'string', description: '要替换掉的原文片段（必须唯一）' },
    new_string: { type: 'string' },
    replace_all: { type: 'boolean' },
    expected_sha: { type: 'string', description: '可选：读时的 sha；如果文件已被别人改过会报 stale' },
  }, ['site', 'path', 'old_string']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const path = normalizeThemePath(requireString(args, 'path'));
    const oldStr = requireString(args, 'old_string');
    const newStr = args.new_string !== undefined ? optionalString(args, 'new_string') : '';
    const f = await getThemeFile(ctx.env.DB, site.id, path);
    if (!f) throw new ToolError('not_found', `主题文件 ${path} 不存在`, `用 theme_put 创建它。`);
    if (args.expected_sha && String(args.expected_sha) !== f.sha) {
      throw new ToolError('stale', `主题文件 ${path} 已被修改（sha 变了）`, `用 theme_get 重新读一遍再改；当前 sha=${f.sha}。`);
    }
    const occurrences = countOccurrences(f.content, oldStr);
    if (occurrences === 0) {
      const hint = approxFind(f.content, oldStr);
      throw new ToolError('not_found', `主题文件 ${path} 里找不到 old_string${hint ? `（最接近的是：${hint}）` : ''}`, '先用 theme_get 读最新内容，复制要替换的原片段。');
    }
    if (occurrences > 1 && !boolArg(args.replace_all, false)) {
      throw new ToolError('conflict', `old_string 在主题文件 ${path} 里出现了 ${occurrences} 次，不确定改哪一处`, '提供更长的上下文只匹配一处，或传 replace_all=true 全部替换。');
    }
    const next = boolArg(args.replace_all, false) ? f.content.split(oldStr).join(newStr) : f.content.replace(oldStr, () => newStr);
    if (path.endsWith('.html')) {
      try { validateTemplate(next); } catch (e) {
        if (e instanceof TemplateSyntaxError) throw new ToolError('bad_input', e.message);
        throw e;
      }
    }
    const row = await putThemeFile(ctx.env.DB, site.id, path, next, await sha16(next), ctx.actor);
    await logAudit(ctx.env.DB, 'theme_edit', `${path} 替换 ${occurrences} 处`, ctx.actor, site.id);
    return { site_id: site.id, path: row.path, sha: row.sha, version: row.version, bytes: next.length, replaced: boolArg(args.replace_all) ? occurrences : 1 };
  },
});

/** Agent 会伪造 old_string：给出最长匹配前缀 hints */
function countOccurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let count = 0; let idx = 0;
  while ((idx = hay.indexOf(needle, idx)) !== -1) { count++; idx += needle.length; }
  return count;
}
function approxFind(hay: string, needle: string): string {
  const trimmed = needle.trim();
  if (!trimmed) return '';
  for (const len of [Math.floor(trimmed.length * 0.8), Math.floor(trimmed.length * 0.5), 20]) {
    if (len < 4) break;
    const sub = trimmed.slice(0, len);
    const idx = hay.indexOf(sub);
    if (idx >= 0) return `${hay.slice(idx, idx + Math.min(100, trimmed.length + 20)).replace(/\n/g, ' ')}…`;
  }
  return '';
}

// ---------------- 页面 ----------------
defineTool({
  name: 'page_upsert',
  description: '创建或整体更新页面。path 以 / 开头；body 是正文 HTML；content 是结构化数据（faq/tags/category/published/modified/canonical/noindex/html…）。也接受正文 alias 字段 content.html / md。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    path: { type: 'string', description: '页面路径，如 / 或 /about 或 /guide/start' },
    title: { type: 'string' },
    description: { type: 'string' },
    body: { type: 'string', description: '正文 HTML（或 content.html）' },
    kind: { type: 'string', description: 'page / post / tool / game / legal，默认 page' },
    format: { type: 'string', description: 'html / md，默认 html' },
    content: { type: 'object', description: '结构化 content JSON' },
    lang: { type: 'string', description: '可选：页面语言代码（多语言站用，等同 content.lang；空 = 默认语言）' },
    status: { type: 'string', description: 'draft / ready / offline；默认 draft，传 ready 表示可发布' },
  }, ['site', 'path']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const path = normalizePath(requireString(args, 'path'));
    if (!path.startsWith('/')) throw new ToolError('bad_input', `路径必须以 / 开头：${path}`);
    if (path.length > 300) throw new ToolError('bad_input', '路径太长（>300 字符）');
    if (/\s/.test(path)) throw new ToolError('bad_input', `路径不能含空格：${path}`, '用连字符代替空格，如 /my-page。');
    if (path.includes('..')) throw new ToolError('bad_input', '路径不能含 ..');
    const kind = optionalString(args, 'kind', 'page') || 'page';
    const realKind = kind === 'article' || kind === 'blog' ? 'post' : kind;
    const validKinds = ['page', 'post', 'tool', 'game', 'legal'];
    if (!validKinds.includes(realKind)) throw new ToolError('bad_input', `页面类型 ${kind} 不支持`, `可选：${validKinds.join(' / ')}（也接受 article/blog 别名→post）`);
    const content = objectArg(args.content) ?? {};
    // P4: 顶层 lang 参数 → content.lang（多语言站页面归属；空串/不传 = 默认语言）
    const langArg = optionalString(args, 'lang');
    if (langArg) content.lang = langArg;
    // 宽容：content.html 作为正文；content.md 或 md 字段作为 Markdown 正文
    let bodyArg: string | undefined = args.body !== undefined ? optionalString(args, 'body') : undefined;
    let fmtArg = optionalString(args, 'format');
    if (bodyArg === undefined && typeof content.html === 'string') bodyArg = content.html;
    if (bodyArg === undefined && typeof args.md === 'string') { bodyArg = args.md; fmtArg = fmtArg || 'md'; }
    if (bodyArg === undefined && typeof content.md === 'string') { bodyArg = content.md; fmtArg = fmtArg || 'md'; }
    const format = (fmtArg || 'html') as 'html' | 'md';
    if (!['html', 'md'].includes(format)) throw new ToolError('bad_input', `format 只能是 html 或 md`);
    const status = optionalString(args, 'status', 'draft') || 'draft';
    if (!['draft', 'ready', 'offline'].includes(status)) throw new ToolError('bad_input', `status 只能是 draft / ready / offline`);
    const existing = await getPage(ctx.env.DB, site.id, path);
    if (!existing && status === 'ready' && !bodyArg) {
      throw new ToolError('bad_input', '正文为空不能直接设为 ready', '先在 body 写内容，再传 status="ready"。');
    }
    const now = nowIso();
    const title = args.title !== undefined ? optionalString(args, 'title') : (existing?.title ?? '');
    const description = args.description !== undefined ? optionalString(args, 'description') : (existing?.description ?? '');
    const body = bodyArg !== undefined ? bodyArg : (existing?.body ?? '');
    // 写入时带上 created_at/published 兜底
    const finalContent = { ...content };
    if (existing) finalContent.created_at = existing.created_at;
    else finalContent.created_at = now;
    if (!finalContent.published && (status === 'ready' || realKind === 'post')) finalContent.published = now.slice(0, 10);
    if (realKind === 'post' && !/^\d{4}-\d{2}-\d{2}/.test(String(finalContent.published ?? ''))) {
      throw new ToolError('bad_input', `文章页的 content.published 需要是 YYYY-MM-DD 日期，收到：${finalContent.published}`, '例如 { "published": "2026-12-19" }。');
    }
    if (existing) {
      await ctx.env.DB.prepare('UPDATE pages SET kind=?, title=?, description=?, body=?, format=?, content=?, status=?, version=version+1, updated_at=?, updated_by=? WHERE id=?')
        .bind(realKind, title, description, body, format, JSON.stringify(finalContent), status, now, ctx.actor, existing.id).run();
    } else {
      await ctx.env.DB.prepare('INSERT INTO pages (id, site_id, path, kind, title, description, body, format, content, status, version, updated_at, updated_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .bind(uid('pg'), site.id, path, realKind, title, description, body, format, JSON.stringify(finalContent), status, 1, now, ctx.actor, now).run();
    }
    await logAudit(ctx.env.DB, existing ? 'page_update' : 'page_create', path, ctx.actor, site.id);
    return { site_id: site.id, path, kind: realKind, status, created: !existing, updated: true, version: (existing?.version ?? 0) + 1 };
  },
});

defineTool({
  name: 'page_get',
  description: '读取单个页面（返回 content/body/content 对象）。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    path: { type: 'string' },
  }, ['site', 'path']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const path = normalizePath(requireString(args, 'path'));
    const p = await getPage(ctx.env.DB, site.id, path);
    if (!p) {
      const all = await listPages(ctx.env.DB, site.id);
      throw new ToolError('not_found', `页面 ${path} 不存在`, `现有页面：${all.slice(0, 30).map((x) => x.path).join('、') || '无'}${all.length > 30 ? ' 等' : ''}`);
    }
    return {
      site_id: site.id, path: p.path, kind: p.kind, title: p.title, description: p.description, body: p.body,
      format: p.format, content: parseJson(p.content, {}), status: p.status, version: p.version, updated_at: p.updated_at,
    };
  },
});

defineTool({
  name: 'page_list',
  description: '列出站点页面（可按 kind / status 过滤，分页）。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    kind: { type: 'string' },
    status: { type: 'string' },
    limit: { type: 'number' },
    offset: { type: 'number' },
  }, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    let pages = await listPages(ctx.env.DB, site.id);
    if (args.kind) pages = pages.filter((p) => p.kind === String(args.kind));
    if (args.status) pages = pages.filter((p) => p.status === String(args.status));
    const limit = Math.min(Number(args.limit) || 100, 500);
    const offset = Number(args.offset) || 0;
    return { site_id: site.id, total: pages.length, limit, offset, pages: pages.slice(offset, offset + limit).map(pageSummary) };
  },
});

defineTool({
  name: 'page_edit',
  description: '局部修改页面：只改你传的字段。body_old_string 给了就做唯一替换（找不到/多处出现会报错），否则 body 整体替换。expected_version 不匹配时报 stale。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    path: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    body: { type: 'string', description: '整体替换正文（与 body_old_string 二选一）' },
    body_old_string: { type: 'string', description: '局部替换：原文片段（必须唯一）' },
    body_new_string: { type: 'string' },
    content_merge: { type: 'object', description: '合并进 content 的字段（值为 null 表示删除该字段）' },
    status: { type: 'string' },
    expected_version: { type: 'number', description: '可选：读时的 version，不一致报 stale' },
  }, ['site', 'path']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const path = normalizePath(requireString(args, 'path'));
    const p = await getPage(ctx.env.DB, site.id, path);
    if (!p) throw new ToolError('not_found', `页面 ${path} 不存在`, '用 page_upsert 创建，或先 page_list 看看有哪些页面。');
    if (args.expected_version !== undefined && Number(args.expected_version) !== p.version) {
      throw new ToolError('stale', `页面 ${path} 已被修改（当前 version=${p.version}），你读的是 version=${args.expected_version}`, '用 page_get 重新读一遍最新内容，再改差异部分。');
    }
    let body = p.body;
    if (args.body_old_string !== undefined) {
      const oldStr = optionalString(args, 'body_old_string');
      const newStr = optionalString(args, 'body_new_string');
      if (!oldStr) throw new ToolError('bad_input', 'body_old_string 不能为空');
      const occ = countOccurrences(body, oldStr);
      if (occ === 0) {
        const hint = approxFind(body, oldStr);
        throw new ToolError('not_found', `正文里找不到 body_old_string${hint ? `（最接近：${hint}）` : ''}`, '用 page_get 读最新正文后复制原文片段。');
      }
      if (occ > 1) throw new ToolError('conflict', `body_old_string 在正文出现 ${occ} 次，不确定改哪一处`, '提供更长的上下文只匹配一处。');
      body = body.replace(oldStr, newStr);
    } else if (args.body !== undefined) {
      body = optionalString(args, 'body');
    }
    const content = parseJson<Record<string, unknown>>(p.content, {});
    const merge = objectArg(args.content_merge);
    if (merge) {
      for (const [k, v] of Object.entries(merge)) {
        if (v === null) delete content[k]; else content[k] = v;
      }
    }
    const title = args.title !== undefined ? optionalString(args, 'title') : p.title;
    const description = args.description !== undefined ? optionalString(args, 'description') : p.description;
    const status = args.status !== undefined ? (optionalString(args, 'status') || p.status) : p.status;
    if (!['draft', 'ready', 'offline'].includes(status)) throw new ToolError('bad_input', 'status 只能是 draft / ready / offline');
    const now = nowIso();
    const changedFields: string[] = [];
    if (title !== p.title) changedFields.push('title');
    if (description !== p.description) changedFields.push('description');
    if (body !== p.body) changedFields.push('body');
    if (merge) changedFields.push('content');
    if (status !== p.status) changedFields.push('status');
    await ctx.env.DB.prepare('UPDATE pages SET title=?, description=?, body=?, content=?, status=?, version=version+1, updated_at=?, updated_by=? WHERE id=?')
      .bind(title, description, body, JSON.stringify(content), status, now, ctx.actor, p.id).run();
    await logAudit(ctx.env.DB, 'page_edit', `${path}（${changedFields.join('、') || '无变化'}）`, ctx.actor, site.id);
    return { site_id: site.id, path, changed: changedFields, version: p.version + 1, status };
  },
});

defineTool({
  name: 'page_delete',
  description: '把页面移入回收站（30 天内可恢复）。传 redirect_to 会把旧路径 301 到新地址（redirect_to 为空字符串表示移除该重定向）。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    path: { type: 'string' },
    redirect_to: { type: 'string', description: '可选：删除后把该路径 301 到哪' },
  }, ['site', 'path']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const path = normalizePath(requireString(args, 'path'));
    if (path === '/') throw new ToolError('bad_input', '首页不能删除', '首页是站点必填页；要下线整站用 update_site 设 status=offline 或不发布。');
    // 软删：移入回收站（trash.py 的语义，页面行删掉，可从回收站恢复）
    await softDeletePage(ctx.env, site.id, path, ctx.actor, ctx.actor);
    if (args.redirect_to !== undefined) {
      const redirectTo = optionalString(args, 'redirect_to').trim();
      const settings = getSettings(site);
      const redirects = { ...(settings.redirects as Record<string, unknown> ?? {}) };
      if (redirectTo) redirects[path] = { status: 301, to: redirectTo.startsWith('/') ? redirectTo : '/' + redirectTo };
      else delete redirects[path];
      settings.redirects = redirects;
      await ctx.env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
    }
    await logAudit(ctx.env.DB, 'page_delete', `${path}${args.redirect_to ? `（301 → ${String(args.redirect_to)}）` : ''}`, ctx.actor, site.id);
    return { site_id: site.id, path, deleted: true, trash_days: 30, redirect_to: optionalString(args, 'redirect_to') || null };
  },
});

// ---------------- 体检 ----------------
defineTool({
  name: 'check',
  description: '发布前体检：返回三级问题（error=必须改 / warn=建议 / info=提醒），每条带「在哪/为什么/怎么改」，并返回可复制给 AI 的 copy_text。issues 会自动记入待办。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    only_paths: { type: 'array', items: { type: 'string' }, description: '可选：只查指定路径（增量体检）' },
  }, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const settings = getSettings(site);
    const pages = await listPages(ctx.env.DB, site.id);
    const theme = themeFromRows(await listThemeFiles(ctx.env.DB, site.id));
    const onlyPaths = arrayArg(args.only_paths)?.map(String);
    const others = await othersForSimilarity(ctx.env.DB, site.id);
    const result: CheckResult = runCheck({ site, settings, pages, theme, others, onlyPaths, env: ctx.env as unknown as { ENGINE_NAME_CHECK?: string } });
    await syncIssues(ctx.env.DB, site.id, result);
    return {
      site_id: site.id, domain: site.domain, ok: result.ok,
      errors: result.errors, warns: result.warns, infos: result.infos,
      issues: result.issues.map((i) => ({ rule: i.rule, level: i.level, path: i.path, title: i.title, where: i.where, why: i.why, how: i.how })),
      copy_text: result.copy_text,
    };
  },
});

// ---------------- 发布 / 版本 ----------------
defineTool({
  name: 'publish',
  description: '发布站点：先体检（有「必须改」会拦下并返回 copy_text），通过后给整站做快照、生成新版本并上线。返回 version、summary（改了什么）。',
  readOnlyHint: false,
  permission: 'publish',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
  }, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const res = await publishSite(ctx.env, site, ctx.actor);
    return {
      site_id: site.id, domain: site.domain, published: true, version: res.version, summary: res.summary,
      unchanged: (res as { unchanged?: boolean }).unchanged === true,
      warnings: res.warnings, next: `发布成功：https://${site.domain}/（版本 v${res.version}）。用 preview 可在预览源检查，用 rollback 可回滚。`,
    };
  },
});

defineTool({
  name: 'list_versions',
  description: '列出发布历史（版本号、时间、改了什么、页数），用于回滚。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema(SITE_REF_SCHEMA, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const rows = await listVersions(ctx.env.DB, site.id);
    const meta = await ctx.env.DB.prepare('SELECT version FROM published_meta WHERE site_id = ?').bind(site.id).first<{ version: number }>();
    return {
      site_id: site.id, current: meta?.version ?? 0,
      versions: rows.map((v) => ({ number: v.number, summary: v.summary, pages: v.pages_count, bytes: v.byte_size, drive: v.drive, created_at: v.created_at, created_by: v.created_by, is_current: v.number === meta?.version })),
    };
  },
});

defineTool({
  name: 'rollback',
  description: '回滚：把站点恢复到指定版本 v<N>（生成一个新的版本号，不覆盖历史）。',
  readOnlyHint: false,
  permission: 'publish',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    version: { type: 'number', description: '目标版本号，如 3' },
    to: { type: 'number', description: '别名：version' },
  }, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const to = Number(args.version ?? args.to);
    if (!Number.isInteger(to) || to <= 0) throw new ToolError('bad_input', '缺少要回滚到的版本号 version', '先调用 list_versions 查看可用版本。');
    const res = await rollbackSite(ctx.env, site, to, ctx.actor);
    return { site_id: site.id, domain: site.domain, rolled_back_to: to, new_version: res.version, message: `已回滚到 v${to}，并生成新版本 v${res.version}` };
  },
});

// ---------------- 素材 ----------------
defineTool({
  name: 'asset_put',
  description: '上传文本类素材到 R2（如 robots 校验文件、txt、CSS 片段）；二进制素材请用 asset_upload_url。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    path: { type: 'string', description: '素材路径，如 /images/hero.svg' },
    content: { type: 'string' },
    content_type: { type: 'string', description: '默认按扩展名推断' },
  }, ['site', 'path', 'content']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const path = normalizePath(requireString(args, 'path'));
    const content = optionalString(args, 'content');
    const rawBytes = new TextEncoder().encode(content).length;
    const ctRaw = optionalString(args, 'content_type') || guessContentType(path);
    const v = validateAsset(path, ctRaw, rawBytes);
    if (!v.ok) throw new ToolError('bad_input', v.reason ?? '素材不合法', '支持图片/文本/字体/PDF/音视频，单文件 ≤10MB。');
    const ct = v.contentType;
    if (!ctx.env.R2) throw new ToolError('bad_input', 'R2 未绑定，无法保存素材', '在 Cloudflare 开通 R2 并在 wrangler.toml 绑定 [[r2_buckets]] 后重试，或先不传素材。');
    await ctx.env.R2.put(assetKey(site.id, path), content, { httpMetadata: { contentType: ct } });
    const meta: Record<string, number> = {};
    if (ct.startsWith('image/') && ct !== 'image/svg+xml') {
      // 字节可能不是 8bit，简化：按 latin1 取头部
      const bin = new Uint8Array(rawBytes);
      for (let i = 0; i < content.length && i < rawBytes; i++) bin[i] = content.charCodeAt(i) & 0xff;
      const sz = imageSize(bin);
      if (sz) { meta.width = sz.width; meta.height = sz.height; }
    }
    const now = nowIso();
    await ctx.env.DB.prepare('INSERT INTO site_assets (id, site_id, path, key, content_type, bytes, meta, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(site_id, path) DO UPDATE SET key=excluded.key, content_type=excluded.content_type, bytes=excluded.bytes, meta=excluded.meta, updated_at=excluded.updated_at')
      .bind(uid('ast'), site.id, path, assetKey(site.id, path), ct, rawBytes, JSON.stringify(meta), now, now).run().catch(() => {});
    return { site_id: site.id, path, url: `/_assets/${assetKey(site.id, path)}`, bytes: rawBytes, content_type: ct, ...meta };
  },
});

defineTool({
  name: 'asset_list',
  description: '列出站点素材（R2 前缀）。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema(SITE_REF_SCHEMA, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    if (!ctx.env.R2) return { site_id: site.id, assets: [], note: 'R2 未绑定；素材列表为空' };
    const listed = await ctx.env.R2.list({ prefix: assetKey(site.id, '/'), limit: 200 });
    return {
      site_id: site.id,
      assets: listed.objects.map((o) => ({ path: o.key.slice(assetKey(site.id, '/').length - 1), size: o.size, uploaded: o.uploaded?.toISOString() ?? '' })),
    };
  },
});

defineTool({
  name: 'asset_delete',
  description: '删除站点素材。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, path: { type: 'string' } }, ['site', 'path']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const path = normalizePath(requireString(args, 'path'));
    if (ctx.env.R2) await ctx.env.R2.delete(assetKey(site.id, path));
    await ctx.env.DB.prepare('DELETE FROM site_assets WHERE site_id = ? AND path = ?').bind(site.id, path).run().catch(() => {});
    return { site_id: site.id, path, deleted: true };
  },
});

// ---------------- 预览 ----------------
defineTool({
  name: 'preview',
  description: '生成预览链接：签名 URL，1 小时有效，独立预览源（沙箱隔离，只读单站，不执行统计）。返回 url 与过期时间。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    path: { type: 'string', description: '要预览的页面路径，默认 /' },
  }, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const path = normalizePath(optionalString(args, 'path', '/'));
    const exp = Date.now() + PREVIEW_TTL_MS;
    const secret = ctx.env.ADMIN_PASSWORD;
    if (!secret) {
      throw new ToolError('internal_error', '未配置 ADMIN_PASSWORD，无法生成预览签名', '请在 .env 中设置 ADMIN_PASSWORD 后执行 npm run deploy。');
    }
    const sig = await signPreview(secret, site.id, path, exp);
    const origin = ctx.env.PREVIEW_ORIGIN || '';
    const url = origin
      ? `${origin.replace(/\/$/, '')}/__preview/${site.id}${path === '/' ? '/' : path}?exp=${exp}&sig=${sig}`
      : `https://${site.domain}/__preview/${site.id}${path === '/' ? '/' : path}?exp=${exp}&sig=${sig}`;
    return {
      site_id: site.id, path, url,
      expires_at: new Date(exp).toISOString(), ttl_seconds: PREVIEW_TTL_MS / 1000,
      note: '预览为独立源、只读当前草稿状态，链接 1 小时后过期；不要把预览链接发给访客。',
    };
  },
});

// ---------------- 待办 / 审计 ----------------
defineTool({
  name: 'issue_list',
  description: '查看待办（体检/巡检发现的问题），可按状态过滤。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    status: { type: 'string', description: 'open / done / verified / dismissed' },
  }, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const issues = await listIssues(ctx.env.DB, site.id, optionalString(args, 'status') || undefined);
    return {
      site_id: site.id, count: issues.length,
      issues: issues.map((i) => ({ id: i.id, rule: i.rule, level: i.level, path: i.path, title: i.title, status: i.status, updated_at: i.updated_at })),
    };
  },
});

defineTool({
  name: 'issue_update',
  description: '更新待办状态（done=已处理 / verified=已验证 / dismissed=忽略）。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    id: { type: 'string' },
    status: { type: 'string' },
  }, ['site', 'id', 'status']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const id = requireString(args, 'id');
    const status = requireString(args, 'status');
    if (!['open', 'done', 'verified', 'dismissed'].includes(status)) throw new ToolError('bad_input', 'status 只能是 open / done / verified / dismissed');
    const r = await ctx.env.DB.prepare('UPDATE issues SET status=?, updated_at=? WHERE id=? AND site_id=?').bind(status, nowIso(), id, site.id).run();
    if (!r.meta.changes) throw new ToolError('not_found', `待办 ${id} 不存在`);
    return { site_id: site.id, id, status };
  },
});

defineTool({
  name: 'get_guide',
  description: '建站引导（分段读）：guide=start（快速上手）/ site（站点与设置）/ theme（主题与模板变量）/ page（页面与 content）/ check（体检与规则）/ publish（发布与回滚）/ tools（工具速查）。不传 guide 返回目录。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema({
    guide: { type: 'string', description: 'start | site | theme | page | check | publish | tools' },
  }),
  async handler(args) {
    const g = optionalString(args, 'guide').toLowerCase();
    if (!g) {
      return { segments: GUIDE_SEGMENTS.map((s) => ({ name: s.name, title: s.title, preview: s.preview })), hint: '传 guide=<name> 读对应段落；建议先读 start。' };
    }
    const seg = GUIDE_SEGMENTS.find((s) => s.name === g);
    if (!seg) throw new ToolError('bad_input', `没有这个引导段落：${g}`, `可选：${GUIDE_SEGMENTS.map((s) => s.name).join(' / ')}`);
    return { name: seg.name, title: seg.title, content: seg.content };
  },
});

// ---------------- 配置 / 域名（v0.1 最小） ----------------
defineTool({
  name: 'redirect_list',
  description: '列出站点的重定向规则与 gone（410）路径。',
  readOnlyHint: true,
  permission: 'read',
  inputSchema: jsonSchema(SITE_REF_SCHEMA, ['site']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const settings = getSettings(site);
    return { site_id: site.id, redirects: settings.redirects ?? {}, gone_paths: settings.gone_paths ?? [] };
  },
});

defineTool({
  name: 'redirect_put',
  description: '新增/修改一条重定向：from → to（默认 301）。也可用 update_site 的 settings.redirects 批量设置。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({
    ...SITE_REF_SCHEMA,
    from: { type: 'string' },
    to: { type: 'string' },
    status: { type: 'number', description: '301/302/307/308，默认 301' },
  }, ['site', 'from', 'to']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const from = normalizePath(requireString(args, 'from'));
    const to = requireString(args, 'to');
    const status = Number(args.status) || 301;
    const settings = getSettings(site);
    const redirects = { ...(settings.redirects as Record<string, unknown> ?? {}) };
    redirects[from] = { status, to };
    settings.redirects = redirects;
    const pages = await listPages(ctx.env.DB, site.id);
    const check = validateRedirects(settings, pages);
    if (check.errors.length) throw new ToolError('bad_input', `重定向不合法：${check.errors.join('；')}`);
    await ctx.env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
    return { site_id: site.id, from, to, status, saved: true };
  },
});

defineTool({
  name: 'redirect_delete',
  description: '删除一条重定向规则。',
  readOnlyHint: false,
  permission: 'draft',
  inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, from: { type: 'string' } }, ['site', 'from']),
  async handler(args, ctx) {
    const site = await siteOf(args, ctx);
    const from = normalizePath(requireString(args, 'from'));
    const settings = getSettings(site);
    const redirects = { ...(settings.redirects as Record<string, unknown> ?? {}) };
    if (!(from in redirects)) throw new ToolError('not_found', `没有 ${from} 的重定向`);
    delete redirects[from];
    settings.redirects = redirects;
    await ctx.env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
    return { site_id: site.id, from, deleted: true };
  },
});

// 素材键（P3：R2 素材存储 + site_assets 表 + content-type 白名单/大小校验 + 图片宽高）
const ASSET_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.pdf': 'application/pdf', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm',
};
const ASSET_MAX_BYTES = 10 * 1024 * 1024;

function assetKey(siteId: string, path: string): string {
  return `assets/${siteId}${path}`;
}

export function guessAssetType(path: string): string {
  const p = path.toLowerCase();
  for (const [ext, ct] of Object.entries(ASSET_TYPES)) if (p.endsWith(ext)) return ct;
  return 'application/octet-stream';
}

export function validateAsset(path: string, contentType: string, bytes: number): { ok: boolean; reason?: string; contentType: string } {
  const ct = (contentType || guessAssetType(path)).toLowerCase();
  const allowed = ['image/', 'text/', 'font/', 'audio/', 'video/', 'application/pdf', 'application/json', 'application/javascript', 'application/octet-stream', 'image/x-icon'];
  if (!allowed.some((a) => ct.startsWith(a))) return { ok: false, reason: `content-type ${ct} 不在白名单（图片/文本/字体/音视频/PDF/JSON/JS）`, contentType: ct };
  const limit = bytes > ASSET_MAX_BYTES ? ASSET_MAX_BYTES : ASSET_MAX_BYTES;
  if (bytes > limit) return { ok: false, reason: `素材太大：${(bytes / 1024 / 1024).toFixed(1)}MB，上限 ${(limit / 1024 / 1024).toFixed(0)}MB`, contentType: ct };
  return { ok: true, contentType: ct };
}

/** P3: 读取图片像素宽高（PNG/JPEG/GIF/WEBP 头部） */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  try {
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset);
      return { width: dv.getUint32(16), height: dv.getUint32(20) };
    }
    if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) };
    }
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let i = 2;
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) { i++; continue; }
        const marker = bytes[i + 1];
        const len = (bytes[i + 2] << 8) + bytes[i + 3];
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: (bytes[i + 5] << 8) + bytes[i + 6], width: (bytes[i + 7] << 8) + bytes[i + 8] };
        }
        i += 2 + len;
      }
    }
  } catch { /* ignore */ }
  return null;
}
function guessContentType(path: string): string {
  const p = path.toLowerCase();
  if (p.endsWith('.svg')) return 'image/svg+xml';
  if (p.endsWith('.png')) return 'image/png';
  if (p.endsWith('.jpg') || p.endsWith('.jpeg')) return 'image/jpeg';
  if (p.endsWith('.webp')) return 'image/webp';
  if (p.endsWith('.css')) return 'text/css; charset=utf-8';
  if (p.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (p.endsWith('.json')) return 'application/json; charset=utf-8';
  if (p.endsWith('.html')) return 'text/html; charset=utf-8';
  if (p.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

async function sha16(content: string): Promise<string> {
  return (await sha256Hex(content)).slice(0, 16);
}
// 占位引用，避免误删导入
void getSiteById; void getPageById; void getVersion; void restoreTrash; void purgeExpiredTrash; void renderPage;

// 默认主题（极简：不绑定任何外观；路径规范由 check 提示）
export const DEFAULT_THEME = {
  layout: `<!doctype html>
<html lang="{{ lang }}">
<head>
{{@head}}
</head>
<body>
<header><a href="/">{{ site.name }}</a><nav>{{#each pages}} <a href="{{ path }}">{{ title }}</a>{{/each}}</nav></header>
<main>
{{@body}}
</main>
{{@body_end}}
</body>
</html>
`,
  css: `:root { --fg: #1f2328; --muted: #57606a; --bg: #ffffff; --line: #d0d7de; --accent: #0969da; }
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans SC", sans-serif; color: var(--fg); background: var(--bg); line-height: 1.65; }
header { padding: 14px 20px; border-bottom: 1px solid var(--line); font-weight: 600; }
header a { color: var(--fg); text-decoration: none; }
main { max-width: 760px; margin: 0 auto; padding: 24px 20px 64px; }
h1 { font-size: 1.9rem; line-height: 1.25; margin: 0.4em 0 0.5em; }
h2 { font-size: 1.35rem; margin: 1.6em 0 0.5em; }
h3 { font-size: 1.1rem; margin: 1.3em 0 0.4em; }
p { margin: 0.8em 0; }
a { color: var(--accent); }
ul, ol { padding-left: 1.4em; }
`,
  js: `// 站点脚本：只在需要的页面执行；不要在这里放统计脚本（由站点设置注入）。
document.documentElement.classList.add('js');
`,
};

// P1–P12 工具注册（在文件末尾导入避免循环依赖）
import { registerFeatureTools } from './feat';
registerFeatureTools();
export function registerAllFeatureTools(): void { registerFeatureTools(); }
