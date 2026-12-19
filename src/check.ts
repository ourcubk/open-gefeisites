// 体检引擎：三级（必须改/建议/提醒）+ 规则库 + 待办同步
import { validateTemplate, TemplateSyntaxError, stripTemplateSyntax } from './render/template';
import { DEFAULT_LAYOUT, hasFragment, htmlToText, pageToData, resolveTextVars } from './render/context';
import { indexablePages, isFileLikePath } from './render/builtin';
import { buildRobots, buildSitemap, buildLlms } from './render/builtin';
import {
  BUILTIN_PATHS, shingles, jaccard,
} from './paths';
import { getSettings, normalizePath } from './db';
import type { PageRow, SiteRow, ThemeFileRow } from './types';
import { parseJson, uid, nowIso, LEVEL_LABEL } from './types';

export type Level = 'error' | 'warn' | 'info';

export interface CheckIssue {
  rule: string;
  level: Level;
  path: string;
  title: string;
  where: string;
  why: string;
  how: string;
}

export interface CheckResult {
  ok: boolean; // 0 个 error
  errors: number;
  warns: number;
  infos: number;
  issues: CheckIssue[];
  /** 「复制给 AI」用的文本 */
  copy_text: string;
}

export interface CheckInput {
  site: SiteRow;
  settings: Record<string, unknown>;
  pages: PageRow[];
  theme: Record<string, string>;
  /** 其它站首页文案/样式，用于相似度 */
  others?: Array<{ domain: string; text: string; css: string }>;
  /** 指定只查某些路径（增量体检） */
  onlyPaths?: string[];
}

const ENGINE_NAMES = ['gefeisites', 'open-gefeisites', 'gef eisites', 'gfs 引擎', 'web.cafe'];

export function runCheck(input: CheckInput): CheckResult {
  const { site, settings } = input;
  const pages = input.pages.filter((p) => !p.deleted_at);
  const theme = input.theme;
  const issues: CheckIssue[] = [];
  const add = (rule: string, level: Level, path: string, title: string, where: string, why: string, how: string) => {
    issues.push({ rule, level, path, title, where, why, how });
  };
  const only = input.onlyPaths ? new Set(input.onlyPaths.map(normalizePath)) : null;
  const relevant = (path: string) => !only || only.has(normalizePath(path)) || path === '*' || path === '/';
  const layout = theme['layout.html'] ?? '';
  const allThemeText = Object.values(theme).join('\n');

  // ---- 站点级：模板存在 ----
  if (!layout) {
    add('layout_missing', 'error', '*', '缺少 layout.html', '主题文件', '引擎没有默认外观，网站没有 layout.html 就无法渲染任何页面。', '调用 theme_put 写入 layout.html（至少包含 {{@head}}、{{@body}}、{{@body_end}}）。');
  }
  const postsToRender = pages.filter((p) => p.path === '/' || only === null || only.has(p.path));
  // ---- 模板语法 ----
  for (const [path, content] of Object.entries(theme)) {
    if (!path.endsWith('.html')) continue;
    try { validateTemplate(content); } catch (e) {
      const msg = e instanceof TemplateSyntaxError ? e.message : String(e);
      add('template_syntax', 'error', `theme:${path}`, `模板语法错误：${path}`, `主题文件 ${path}`, msg, '用 theme_get 读出后修正花括号配对（每个 {{ 都要有 }}，每个 {{#if}}/{{#each}} 要有闭合）。');
    }
  }
  // ---- layout 必须含 body / body_end ----
  if (layout) {
    if (!hasFragment(layout, 'body')) {
      add('body_missing', 'error', 'theme:layout.html', 'layout.html 没有 {{@body}}', '主题文件 layout.html', '不输出 {{@body}} 页面正文不会出现在 HTML 里。', '在 layout.html 的 <main> 等位置加 {{@body}}。');
    }
    if (!hasFragment(layout, 'body_end')) {
      add('body_end_missing', 'error', 'theme:layout.html', 'layout.html 漏了 {{@body_end}}', '主题文件 layout.html', '工具页/脚本需要在 </body> 前加载 script.js 与 body_end 内容，漏了访客点按钮没有反应。', '在 </body> 前加 {{@body_end}}。');
    }
    if (!hasFragment(layout, 'head')) {
      add('head_missing', 'warn', 'theme:layout.html', 'layout.html 没有 {{@head}}', '主题文件 layout.html', '{{@head}} 会输出 title、description、canonical、JSON-LD、图标等，不写则页面缺少 SEO 元数据。', '在 </head> 前加 {{@head}}。');
    }
  }
  // ---- 首页必须存在 / 必须有内容 ----
  const home = pages.find((p) => p.path === '/');
  if (!home) {
    add('home_missing', 'error', '/', '缺少首页', '页面列表', '站点必须有首页（路径 /）才能发布。', '调用 page_upsert 创建 path="/" 的首页。');
  } else {
    const homeData = pageToData(site, settings, home);
    const text = htmlToText(homeData.body_html);
    if (text.length < 20 && !htmlToText(layout).includes('{{')) {
      add('home_empty', 'error', '/', '首页没有内容', '页面 /', '首页正文为空，访客打开是空白页。', '在 page_upsert 的 body 里写首页内容（至少包含 H1 标题和说明）。');
    }
    // home_thin：工具/游戏落地页要求 800 词；目录型首页 600 字符
    const isIndexType = site.type === 'content' || site.type === 'blog' || homeData.content.home_type === 'index'
      || postsToRender.filter((p) => p.kind === 'post' && p.path !== '/').length >= 5;
    const words = text.split(/\s+/).filter(Boolean).length;
    const charCount = text.length;
    if (isIndexType) {
      if (charCount < 600) add('home_thin', 'warn', '/', '首页内容太少', '页面 /', `目录型首页正文只有 ${charCount} 个字符（建议 ≥600）：写清这是谁/写什么、列出值得看的文章和栏目。`, '在首页正文补一段站点介绍、栏目与推荐文章链接。');
    } else {
      if (words < 300) add('home_thin', 'warn', '/', '首页内容太少', '页面 /', `落地页首页只有 ${words} 个词（建议 ≥300-800）：补「是什么、怎么用、技巧、FAQ」。`, '在首页正文补充功能介绍、使用步骤、FAQ 等，并用 content.faq 输出 Q&A。');
    }
  }
  // ---- 逐页检查 ----
  for (const p of postsToRender) {
    const data = pageToData(site, settings, p);
    if (isFileLikePath(p.path)) {
      if ((BUILTIN_PATHS as readonly string[]).includes(p.path.toLowerCase())) {
        add('builtin_path_shadow', 'info', p.path, `页面占用了引擎内置路径 ${p.path}`, `页面 ${p.path}`, '引擎自己会输出该文件，同名页面访问不到。', '删除这个页面（page_delete）。');
      }
      continue;
    }
    // 标题/描述
    if (!p.title.trim()) add('title_missing', 'error', p.path, '页面没有标题', `页面 ${p.path}`, '搜索引擎需要 <title> 才能展示标题；空标题在 SERP 里很难被点击。', '用 page_edit 设置 title 字段（30-60 字符，包含主关键词）。');
    else if (p.title.length > 70) add('title_too_long', 'warn', p.path, '标题过长', `页面 ${p.path}`, `标题 ${p.title.length} 字符，超过 70 会被截断。`, '把 title 精简到 60 字符以内。');
    if (!p.description.trim()) add('desc_missing', 'warn', p.path, '页面没有描述', `页面 ${p.path}`, '缺少 meta description，搜索引擎会自己截一段。', '用 page_edit 设置 description（120-160 字符）。');
    else if (p.description.length > 170) add('desc_too_long', 'warn', p.path, '描述过长', `页面 ${p.path}`, `描述 ${p.description.length} 字符，超过 170 会被截断。`, '把 description 精简到 160 字符以内。');
    // H1 / H2 / H3 跳跃
    const bodyHtml = data.body_html;
    const h1s = bodyHtml.match(/<h1[\s>]/gi) ?? [];
    if (p.kind !== 'legal' && h1s.length === 0) add('h1_missing', 'warn', p.path, '正文没有 H1', `页面 ${p.path}`, '正文缺少 H1，页面主题不明确，也影响无障碍。', '在 body 正文顶部加 <h1>，或确保模板用 page.title 输出 H1。');
    else if (h1s.length > 1) add('h1_multiple', 'warn', p.path, '正文有多个 H1', `页面 ${p.path}`, `正文出现 ${h1s.length} 个 H1，主次不清。`, '只保留一个 H1，其余改为 H2。');
    const headingSeq = [...bodyHtml.matchAll(/<h([1-6])[\s>]/gi)].map((m) => Number(m[1]));
    for (let i = 1; i < headingSeq.length; i++) {
      if (headingSeq[i] - headingSeq[i - 1] >= 2) {
        add('heading_jump', 'warn', p.path, '标题层级跳跃', `页面 ${p.path}`, `H${headingSeq[i - 1]} 之后直接跳到 H${headingSeq[i]}。`, '补齐中间层级或改为连续层级。');
        break;
      }
    }
    // 内部链接：死链 / 草稿页 / 内置路径
    const links = [...bodyHtml.matchAll(/<a[^>]+href=["']([^"']+)["']/gi)].map((m) => m[1]);
    const internal = links.filter((h) => h.startsWith('/') && !h.startsWith('//') && !h.startsWith('/#'));
    for (const h of internal) {
      const target = normalizePath(h);
      if (isFileLikePath(target)) {
        if (!(BUILTIN_PATHS as readonly string[]).includes(target.toLowerCase()) && !/\.(ico|png|jpg|jpeg|svg|webp|css|js|pdf)$/i.test(target)) {
          add('dead_link', 'error', p.path, `死链：${target}`, `页面 ${p.path}`, `站内链接 ${h} 没有对应的已发布页面。`, '改链接为存在的页面，或先用 page_upsert 建好目标页。');
        }
        continue;
      }
      const targetPage = pages.find((x) => x.path === target);
      if (!targetPage) {
        add('dead_link', 'error', p.path, `死链：${target}`, `页面 ${p.path}`, `站内链接 ${h} 没有任何页面。`, '改链接为存在的页面，或先建好目标页。');
      } else if (targetPage.status === 'draft') {
        add('link_to_draft', 'error', p.path, `链接到草稿页：${target}`, `页面 ${p.path}`, `链接 ${h} 指向草稿页，草稿不会发布，访客点了 404。`, `把 ${target} 的状态改为 ready，或先删掉这个链接。`);
      } else if (targetPage.status === 'offline') {
        add('link_to_offline', 'error', p.path, `链接到已下线页：${target}`, `页面 ${p.path}`, `链接 ${h} 指向已下线页面。`, '恢复该页或改链接。');
      }
    }
    // 引擎名字
    const textAll = `${p.title}\n${p.description}\n${htmlToText(bodyHtml)}`.toLowerCase();
    for (const name of ENGINE_NAMES) {
      if (textAll.includes(name)) {
        add('engine_name_in_content', 'error', p.path, `页面出现引擎名字「${name}」`, `页面 ${p.path}`, '页面内容不应出现建站引擎的名字，会暴露站群特征。', '删掉或改写这段文字。');
        break;
      }
    }
  }
  // ---- 模板：引擎名字 ----
  if (only === null) {
    const tplLower = allThemeText.toLowerCase();
    for (const name of ENGINE_NAMES) {
      if (tplLower.includes(name)) {
        add('engine_name_in_theme', 'error', 'theme:*', `模板出现引擎名字「${name}」`, '主题文件', '主题源码里写引擎名字会被所有页面输出去。', '删掉主题里的引擎名字（如页脚 credits、注释）。');
        break;
      }
    }
    // 模板引用了不存在的 partial
    for (const [path, content] of Object.entries(theme)) {
      if (!path.endsWith('.html')) continue;
      for (const m of content.matchAll(/\{\{@([a-zA-Z_][\w-]*)/g)) {
        const frag = m[1];
        if (['body', 'body_end', 'head', 'meta', 'jsonld', 'icon'].includes(frag)) continue;
        if (!theme[`partials/${frag}.html`]) {
          add('partial_missing', 'error', `theme:${path}`, `引用了不存在的片段 {{@${frag}}}`, `主题文件 ${path}`, `片段 partials/${frag}.html 不存在，渲染时输出为空。`, `用 theme_put 写入 partials/${frag}.html，或改掉引用。`);
        }
      }
    }
    // JSON-LD 转义（jsonld_escaped）
    for (const [path, content] of Object.entries(theme)) {
      if (!path.endsWith('.html')) continue;
      for (const m of content.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
        if (/\{\{\s*[^#}/@][^}]*\}\}/.test(m[1]) && !/\{\{\{[^}]*json/.test(m[1])) {
          add('jsonld_escaped', 'warn', `theme:${path}`, 'JSON-LD 里用 {{ }} 输出会转义 &', `主题文件 ${path}`, '<script type="application/ld+json"> 内用 {{ 变量 }} 会把 & 变成 &amp;（<script> 里不会解开）。', '改成 {{{ 变量 | json }}}。');
        }
      }
    }
    // 设计：颜色过多 / 字体过多
    const css = theme['style.css'] ?? '';
    const colors = new Set((css.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)/g) ?? []).map((c) => c.toLowerCase()));
    if (colors.size > 12) add('design_colors_many', 'info', 'theme:style.css', '颜色太多', '主题文件 style.css', `样式里出现 ${colors.size} 种颜色（建议 ≤12），视觉会显得杂乱。`, '收敛配色：定义 CSS 变量，只保留主色、辅色、文字、背景等。');
    const fonts = new Set((css.match(/font-family\s*:\s*([^;}]+)/gi) ?? []).map((f) => f.split(':')[1].split(',')[0].trim().toLowerCase()));
    if (fonts.size > 3) add('design_fonts_many', 'info', 'theme:style.css', '字体太多', '主题文件 style.css', `用了 ${fonts.size} 种字体族（建议 ≤3），加载慢且不统一。`, '统一为 1-2 种字体族。');
    // CSS 语法粗检：未闭合括号
    const open = (css.match(/\{/g) ?? []).length; const close = (css.match(/\}/g) ?? []).length;
    if (theme['style.css'] !== undefined && open !== close) add('css_unbalanced', 'error', 'theme:style.css', 'style.css 花括号不配对', '主题文件 style.css', `出现 ${open} 个 { 与 ${close} 个 }，CSS 会整段失效。`, '检查 style.css，补上缺失的花括号。');
    // script.js 语法粗检：用 Function 尝试解析
    if (theme['script.js'] !== undefined) {
      try { new Function(theme['script.js']); } catch (e) {
        add('js_syntax', 'error', 'theme:script.js', 'script.js 语法错误', '主题文件 script.js', String(e).slice(0, 120), '修正 script.js 语法后重新 theme_put。');
      }
    }
  }
  // ---- robots / sitemap / llms 可生成 ----
  if (only === null) {
    const robots = buildRobots(site, settings);
    for (const err of robots.errors) add('robots_invalid', 'error', 'robots.txt', 'robots 规则有误', '站点设置 robots_extra', err, '按报错行修正 robots_extra。');
    const sitemap = buildSitemap(site, settings, pages);
    if (!sitemap.includes('<urlset')) add('sitemap_invalid', 'error', 'sitemap.xml', 'sitemap 无法生成', '页面列表', '没有可发布的页面，sitemap 为空。', '至少把首页状态改为 ready。');
    const llms = buildLlms(site, settings, pages);
    const llmsLower = llms.toLowerCase();
    for (const name of ENGINE_NAMES) {
      if (llmsLower.includes(name)) {
        add('engine_name_in_llms', 'error', 'llms.txt', `llms.txt 出现引擎名字「${name}」`, '站点设置 llms_txt / llms_txt_extra', '引擎名字会被 AI 助手读到并归因。', '删掉 llms.txt 里的引擎名字。');
        break;
      }
    }
  }
  // ---- 草稿页提醒 ----
  const draftPages = postsToRender.filter((p) => p.status === 'draft');
  const draftNonHome = draftPages.filter((p) => p.path !== '/');
  if (draftNonHome.length && only === null) {
    add('draft_pages', 'info', '*', `有 ${draftNonHome.length} 个草稿页不会发布`, '页面列表', `草稿页：${draftNonHome.slice(0, 5).map((p) => p.path).join('、')}${draftNonHome.length > 5 ? ' 等' : ''}。`, '要上线就 page_edit 把 status 改为 ready；不需要就删掉。');
  }
  // ---- 站点相似度 ----
  if (input.others?.length) {
    const homeText = home ? `${home.title} ${htmlToText(pageToData(site, settings, home).body_html)}` : '';
    const mine = shingles(homeText);
    const myCss = (theme['style.css'] ?? '').slice(0, 4000);
    for (const other of input.others) {
      const sim = jaccard(mine, shingles(other.text));
      if (sim > 0.6) add('site_too_similar', 'error', '*', `与 ${other.domain} 太像`, '首页文案', `首页文案与 ${other.domain} 的相似度 ${(sim * 100).toFixed(0)}%（>60%），站群会被搜索引擎归为一类。`, '重写首页文案，做出本站在定位、结构、语气上的差异。');
      else if (sim > 0.4) add('site_similar', 'warn', '*', `与 ${other.domain} 有点像`, '首页文案', `首页文案与 ${other.domain} 相似度 ${(sim * 100).toFixed(0)}%（>40%）。`, '再改一改首页文案。');
      const cssSim = myCss && other.css ? jaccard(shingles(myCss), shingles(other.css)) : 0;
      if (cssSim > 0.85) add('site_css_similar', 'error', '*', `样式与 ${other.domain} 几乎一样`, 'style.css', `style.css 与 ${other.domain} 相似度 ${(cssSim * 100).toFixed(0)}%。`, '为这个站单独写一套样式（配色、字号、布局）。');
    }
  }
  // ---- 去重 & 排序 ----
  const seen = new Set<string>();
  const uniq = issues.filter((i) => {
    const k = `${i.rule}|${i.path}|${i.title}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const order: Record<Level, number> = { error: 0, warn: 1, info: 2 };
  uniq.sort((a, b) => order[a.level] - order[b.level]);
  const errors = uniq.filter((i) => i.level === 'error').length;
  const warns = uniq.filter((i) => i.level === 'warn').length;
  const infos = uniq.filter((i) => i.level === 'info').length;
  return {
    ok: errors === 0,
    errors, warns, infos,
    issues: uniq,
    copy_text: formatCopyText(uniq),
  };
}

export function formatCopyText(issues: CheckIssue[]): string {
  if (!issues.length) return '体检通过，没有发现问题。';
  const groups: Record<Level, CheckIssue[]> = { error: [], warn: [], info: [] };
  for (const i of issues) groups[i.level].push(i);
  const lines: string[] = [];
  for (const lv of ['error', 'warn', 'info'] as Level[]) {
    if (!groups[lv].length) continue;
    lines.push(`【${LEVEL_LABEL[lv]}】${groups[lv].length} 条`);
    groups[lv].forEach((i, idx) => {
      lines.push(`${idx + 1}. ${i.title}（${i.where}）`);
      lines.push(`   为什么：${i.why}`);
      lines.push(`   怎么改：${i.how}`);
    });
  }
  return lines.join('\n');
}

/** 体检结果同步到 issues 表：新问题插入，已消失的问题自动标 done */
export async function syncIssues(db: D1Database, siteId: string, result: CheckResult): Promise<void> {
  const now = nowIso();
  const existing = await db.prepare('SELECT * FROM issues WHERE site_id = ?').bind(siteId).all<{ id: string; fingerprint: string; status: string }>();
  const exList = existing.results ?? [];
  const exMap = new Map(exList.map((e) => [e.fingerprint, e]));
  const seen = new Set<string>();
  for (const i of result.issues) {
    const fingerprint = `${i.rule}|${i.path}|${i.title}`;
    seen.add(fingerprint);
    const prev = exMap.get(fingerprint);
    if (prev) {
      await db.prepare('UPDATE issues SET level=?, "where"=?, why=?, how=?, updated_at=?, status=? WHERE id=?')
        .bind(i.level, i.where, i.why, i.how, now, prev.status === 'done' ? 'open' : prev.status, prev.id).run();
    } else {
      await db.prepare('INSERT INTO issues (id, site_id, rule, level, path, title, "where", why, how, status, fingerprint, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .bind(uid('iss'), siteId, i.rule, i.level, i.path, i.title, i.where, i.why, i.how, 'open', fingerprint, now, now).run();
    }
  }
  for (const e of exList) {
    if (!seen.has(e.fingerprint) && e.status === 'open') {
      await db.prepare('UPDATE issues SET status=?, updated_at=? WHERE id=?').bind('done', now, e.id).run();
    }
  }
}

/** 从数据库读出的 issue 行转 CheckIssue */
export function rowToIssue(r: { rule: string; level: string; path: string; title: string; where: string; why: string; how: string }): CheckIssue {
  return { rule: r.rule, level: (r.level as Level) ?? 'info', path: r.path, title: r.title, where: r.where, why: r.why, how: r.how };
}

/** 判断模板里是否还有未渲染的 {{...}}（预览/线上自检用） */
export function unresolvedTemplateVars(html: string): string[] {
  return [...html.matchAll(/\{\{[^}]*\}\}/g)].map((m) => m[0]).slice(0, 5);
}

export function themeFromRows(rows: ThemeFileRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) out[r.path] = r.content;
  return out;
}

export { DEFAULT_LAYOUT, parseJson };
