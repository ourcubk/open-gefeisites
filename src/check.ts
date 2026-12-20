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
import { parseJson, uid, nowIso, LEVEL_LABEL, jsSyntaxError } from './types';
import { aiCrawlersStatus, getAdsTxt, isGonePath } from './feat/seo';
import { archivePathsFor } from './render/archives';

function cssPalette(css: string): Set<string> {
  const out = new Set<string>();
  for (const m of css.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)/g)) {
    const v = m[0].toLowerCase();
    if (v.startsWith('#')) {
      let h = v.slice(1);
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      if (h.length >= 6) out.add('#' + h.slice(0, 6));
    } else {
      const mm = v.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
      if (mm) out.add('#' + [mm[1], mm[2], mm[3]].map((x) => Number(x).toString(16).padStart(2, '0')).join(''));
    }
  }
  return out;
}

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
  /** 环境变量（ENGINE_NAME_CHECK 等） */
  env?: { ENGINE_NAME_CHECK?: string };
}

const ENGINE_NAMES = ['gefeisites', 'open-gefeisites', 'gef eisites', 'gfs 引擎', 'web.cafe'];

/**
 * 是否跳过「引擎名」体检：
 * - 默认校验（ENGINE_NAME_CHECK 未设置 / 'true'）
 * - ENGINE_NAME_CHECK === 'false' → 全局跳过
 * - 域名为 open-gefeisites 项目站本身（含 open-gefeisites / opengefeisites）→ 跳过，
 *   因为这类站就是引擎自己的文档/宣传站，站点名/域名必然含引擎名。
 */
export function shouldSkipEngineNameCheck(site: Pick<SiteRow, 'domain'>, env?: { ENGINE_NAME_CHECK?: string }): boolean {
  if (env?.ENGINE_NAME_CHECK !== undefined && String(env.ENGINE_NAME_CHECK).toLowerCase() === 'false') return true;
  const d = String(site.domain ?? '').toLowerCase();
  return d.includes('open-gefeisites') || d.includes('opengefeisites');
}

export function runCheck(input: CheckInput): CheckResult {
  const { site, settings } = input;
  const pages = input.pages.filter((p) => !p.deleted_at);
  const theme = input.theme;
  const issues: CheckIssue[] = [];
  const add = (rule: string, level: Level, path: string, title: string, where: string, why: string, how: string) => {
    issues.push({ rule, level, path, title, where, why, how });
  };
  const only = input.onlyPaths ? new Set(input.onlyPaths.map(normalizePath)) : null;
  const skipEngineName = shouldSkipEngineNameCheck(site, input.env);
  // 自动归档页路径（发布时生成，不在 pages 表）：站内链接指向它们不算死链
  const archivePathSet = new Set(archivePathsFor(site, settings, pages));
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
  // ---- 首页必须存在 / 必须有内容（P4: 多语言站可无 / 首页，首页在默认语言子目录）----
  const langsList = Array.isArray(settings.languages) ? (settings.languages as Array<{ code?: string; path?: string; default?: boolean; mode?: string }>) : [];
  const defaultLang = langsList.find((l) => l.code === site.lang) ?? langsList.find((l) => l.default);
  const defaultPrefix = defaultLang ? String(defaultLang.path ?? '/' + defaultLang.code).replace(/\/+$/, '') : '';
  const home = pages.find((p) => p.path === '/') ?? (defaultPrefix && defaultPrefix !== '/' ? (pages.find((p) => p.path === defaultPrefix) ?? pages.find((p) => String(parseJson<Record<string, unknown>>(p.content, {}).lang ?? '') === defaultLang?.code && p.path === (defaultPrefix + '/')) ?? pages.find((p) => p.path === defaultPrefix + '/' )) : undefined);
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
        // 自动生成的归档页（标签 / 分类 / 年份 / 分页）不是 pages 表里的行，链接它们是合法目标
        if (archivePathSet.has(target)) continue;
        add('dead_link', 'error', p.path, `死链：${target}`, `页面 ${p.path}`, `站内链接 ${h} 没有任何页面。`, '改链接为存在的页面，或先建好目标页。');
      } else if (targetPage.status === 'draft') {
        add('link_to_draft', 'error', p.path, `链接到草稿页：${target}`, `页面 ${p.path}`, `链接 ${h} 指向草稿页，草稿不会发布，访客点了 404。`, `把 ${target} 的状态改为 ready，或先删掉这个链接。`);
      } else if (targetPage.status === 'offline') {
        add('link_to_offline', 'error', p.path, `链接到已下线页：${target}`, `页面 ${p.path}`, `链接 ${h} 指向已下线页面。`, '恢复该页或改链接。');
      }
    }
    // 引擎名字（项目站 / ENGINE_NAME_CHECK=false 时跳过）
    if (!skipEngineName) {
      const textAll = `${p.title}\n${p.description}\n${htmlToText(bodyHtml)}`.toLowerCase();
      for (const name of ENGINE_NAMES) {
        if (textAll.includes(name)) {
          add('engine_name_in_content', 'error', p.path, `页面出现引擎名字「${name}」`, `页面 ${p.path}`, '页面内容不应出现建站引擎的名字，会暴露站群特征。', '删掉或改写这段文字。');
          passedEngineName.add(p.path);
          break;
        }
      }
    }
    // P2: 页面里写死引擎默认路径 / 自带占位（如 _theme/style.css 之外的引擎内部符号）
    if (/\/__preview\/|\/mcp\b/.test(bodyHtml)) {
      add('engine_internal_path', 'warn', p.path, '页面出现引擎内部路径', `页面 ${p.path}`, '正文里写了 /__preview/ 或 /mcp，访客能借此摸到引擎接口。', '删掉这类内部链接。');
    }
  }
  // ---- 模板：引擎名字 ----
  if (only === null && !skipEngineName) {
    const tplLower = allThemeText.toLowerCase();
    for (const name of ENGINE_NAMES) {
      if (tplLower.includes(name)) {
        add('engine_name_in_theme', 'error', 'theme:*', `模板出现引擎名字「${name}」`, '主题文件', '主题源码里写引擎名字会被所有页面输出去。', '删掉主题里的引擎名字（如页脚 credits、注释）。');
        break;
      }
    }
  }
  if (only === null) {
    // 模板引用了不存在的 partial
    for (const [path, content] of Object.entries(theme)) {
      if (!path.endsWith('.html')) continue;
      for (const m of content.matchAll(/\{\{@([a-zA-Z_][\w-]*)/g)) {
        const frag = m[1];
        if (['body', 'body_end', 'head', 'meta', 'jsonld', 'icon', 'hreflang', 'languages'].includes(frag)) continue;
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
    // P2: 先展开 CSS 变量（var(--x)），再统计实际颜色；Tailwind 产物跳过
    const isTailwind = /tailwindcss|--tw-/.test(css);
    const cssVars: Record<string, string> = {};
    for (const m of css.matchAll(/(--[\w-]+)\s*:\s*([^;{}]+)/g)) cssVars[m[1]] = m[2].trim();
    const expandVar = (v: string, depth = 0): string => depth > 5 ? v : v.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)/g, (_m, name: string, fb?: string) => cssVars[name] ? expandVar(cssVars[name], depth + 1) : (fb ?? ''));
    const expandedCss = expandVar(css);
    const colors = new Set((expandedCss.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)/g) ?? []).map((c) => normalizeColor(c)).filter(Boolean) as string[]);
    if (!isTailwind && colors.size > 12) add('design_colors_many', 'info', 'theme:style.css', '颜色太多', '主题文件 style.css', `样式里出现 ${colors.size} 种颜色（建议 ≤12），视觉会显得杂乱。`, '收敛配色：定义 CSS 变量，只保留主色、辅色、文字、背景等。');
    // 系统字体栈（无需 @font-face/link 加载，访客本机就有或优雅回退）— 不计入「字体太多」也不报「未加载」
    const SYSTEM_FONTS = new Set([
      '-apple-system', 'blinkmacsystemfont', 'segoe ui', 'roboto', 'helvetica', 'helvetica neue', 'arial', 'verdana', 'tahoma',
      'trebuchet ms', 'georgia', 'times', 'times new roman', 'courier', 'courier new', 'consolas', 'menlo', 'monaco',
      'noto sans sc', 'noto sans', 'noto serif sc', 'pingfang sc', 'hiragino sans gb', 'microsoft yahei', 'simsun', 'simhei',
      'wenquanyi micro hei', 'source han sans sc', 'san francisco', 'sf pro text', 'ubuntu', 'segoe ui variable',
    ]);
    const GENERIC_FONTS = new Set(['sans-serif', 'serif', 'monospace', 'system-ui', 'ui-monospace', 'ui-sans-serif', 'ui-serif', 'cursive', 'fantasy', 'inherit', 'initial', 'unset', 'revert']);
    const fonts = new Set<string>();
    for (const m of css.matchAll(/font-family\s*:\s*([^;}]+)/gi)) {
      for (const part of m[1].split(',')) {
        const f = part.trim().replace(/^['"]|['"]$/g, '').toLowerCase();
        if (f && !GENERIC_FONTS.has(f) && !SYSTEM_FONTS.has(f) && !f.startsWith('var(')) fonts.add(f);
      }
    }
    if (!isTailwind && fonts.size > 3) add('design_fonts_many', 'info', 'theme:style.css', '字体太多', '主题文件 style.css', `用了 ${fonts.size} 种字体族（建议 ≤3），加载慢且不统一。`, '统一为 1-2 种字体族。');
    // P2: 字体加载检查：用了 font-family 名字但没有 @font-face / link / @import 加载（系统字体栈不报）
    const fontFamily = [...fonts];
    if (fontFamily.length) {
      for (const f of fontFamily) {
        // 只认「真的加载了该字体」：@font-face 里 font-family 等于 f，或模板 layout/partials 里 <link>/@import 提到该字体
        const faces = [...css.matchAll(/@font-face\s*\{[^}]*font-family\s*:\s*['"]?([^;'"}]+)/gi)].map((m) => m[1].trim().toLowerCase());
        const linked = Object.entries(theme).some(([k, t]) => (k === 'layout.html' || k.startsWith('partials/')) && new RegExp(`(<link[^>]+(fonts\\.googleapis|fonts\\.bunny|cdn\\.jsdelivr|unpkg\\.com)[^>]*${escapeReCheck(f)}|@import[^;]*${escapeReCheck(f)})`, 'i').test(t));
        const loaded = faces.includes(f) || linked;
        if (!loaded) add('design_font_not_loaded', 'warn', 'theme:style.css', `字体 ${f} 没有加载`, '主题文件 style.css', `样式用了字体「${f}」但没有 @font-face / link 加载它，访客看到的是系统回退字体。`, '用 @font-face 或 <link> 加载该字体，或改用系统字体栈。');
      }
    }
    // P2: 字号过小 / 对比度（启发式）
    const smallFonts = [...css.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)].map((m) => Number(m[1])).filter((n) => n < 12);
    if (smallFonts.length) add('design_font_small', 'warn', 'theme:style.css', '字号过小', '主题文件 style.css', `有 ${smallFonts.length} 处 font-size 小于 12px（最小 ${Math.min(...smallFonts)}px），手机上难读。`, '正文 ≥16px，辅助文字 ≥12px。');
    const lineHeightBad = /line-height\s*:\s*(0|1(\.0)?)\s*[;}!]/i.test(css);
    if (lineHeightBad) add('design_line_height', 'warn', 'theme:style.css', '行高过小', '主题文件 style.css', 'line-height 设为 0 或 1，多行文字会叠在一起。', '正文 line-height 设 1.5~1.7。');
    const contrastBad = computeContrastIssues(cssVars, css);
    if (contrastBad.length) add('design_contrast', 'warn', 'theme:style.css', '文字对比度不足', '主题文件 style.css', `发现 ${contrastBad.length} 处颜色对比度 < 3:1（例如 ${contrastBad.slice(0, 2).join('；')}），弱视和户外访客看不清。`, '文字与背景的对比度至少 4.5:1（大标题 3:1）。');
    // 断点检查：有 @media 且是手机优先/范围写法不报
    const mediaNoWidth = /@media[^{]*\{/gi;
    const mediaAll = [...css.matchAll(mediaNoWidth)].length;
    const mediaWidth = [...css.matchAll(/@media[^{]*(?:min-width|max-width|width\s*[<>]=?|\bwidth\s*:|inline-size)/gi)].length;
    if (mediaAll > 0 && mediaWidth === 0) add('design_mobile', 'warn', 'theme:style.css', '没有手机断点', '主题文件 style.css', '样式有 @media 但没有宽度断点（都是 prefers-reduced-motion / print 之类）。', '加 @media (max-width: 640px) 或 mobile-first 的 min-width 断点。');
    // CSS 语法粗检：未闭合括号
    const open = (css.match(/\{/g) ?? []).length; const close = (css.match(/\}/g) ?? []).length;
    if (theme['style.css'] !== undefined && open !== close) add('css_unbalanced', 'error', 'theme:style.css', 'style.css 花括号不配对', '主题文件 style.css', `出现 ${open} 个 { 与 ${close} 个 }，CSS 会整段失效。`, '检查 style.css，补上缺失的花括号。');
    // script.js 语法粗检：Workers 运行时禁止 eval/new Function（EvalError），改用纯 JS 括号/引号配平检查
    if (theme['script.js'] !== undefined) {
      const jsErr = jsSyntaxError(theme['script.js']);
      if (jsErr) add('js_syntax', 'error', 'theme:script.js', 'script.js 语法错误', '主题文件 script.js', jsErr, '修正 script.js 语法后重新 theme_put。');
    }
    // P2: JSON-LD 语法检查（主题或页面里手写 ld+json 能被 JSON.parse）
    for (const [path, content] of Object.entries(theme)) {
      for (const m of content.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
        const cleaned = m[1].replace(/\{\{\{[\s\S]*?\}\}\}/g, 'null').replace(/\{\{[^}]*\}\}/g, 'x').trim();
        if (!cleaned) continue;
        try { JSON.parse(cleaned); } catch {
          add('jsonld_syntax', 'warn', `theme:${path}`, 'JSON-LD 语法可能不对', `主题文件 ${path}`, '手写的 application/ld+json 内容不是合法 JSON（模板变量除外）。', '检查引号/逗号，或改用 content.faq / tool_jsonld 自动生成。');
        }
      }
    }
  }
  // ---- 首页 canonical / 图片 alt / 图片宽高 / 标题与 H1 / 关键词（P2 规则）----
  for (const p of postsToRender) {
    const data = pageToData(site, settings, p);
    const body = data.body_html;
    const content = data.content;
    // canonical（首页/每页）：首页有 canonical 且不是自己 → error
    if (content.canonical && content.canonical !== 'none' && content.canonical !== data.url && !/^https?:\/\//.test(String(content.canonical)) && !String(content.canonical).startsWith('/')) {
      add('canonical_invalid', 'warn', p.path, 'canonical 写法不对', `页面 ${p.path}`, `content.canonical = ${String(content.canonical)} 不是站内路径或完整网址。`, '写 "/" 或 https:// 完整地址，或 "none" 关闭。');
    }
    // 图片 alt（建议）
    const imgs = [...body.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
    const noAlt = imgs.filter((tag) => !/\balt\s*=/i.test(tag));
    if (noAlt.length) add('img_alt_missing', 'warn', p.path, `${noAlt.length} 张图片缺少 alt`, `页面 ${p.path}`, '图片没有 alt 属性，屏幕阅读器和图片加载失败时看不到说明。', '给每个 <img> 加简洁的 alt 描述。');
    // 首页 H1（必须）与标题过长（按渲染后文字算）
    if (p.path === '/') {
      if (p.kind !== 'legal' && !/<h1[\s>]/i.test(body)) add('home_h1_missing', 'error', '/', '首页没有 H1', '页面 /', '首页少了 H1，搜索引擎不知道页面主题。', '在首页正文顶部加 <h1>主关键词…</h1>。');
    }
    const renderedTitle = p.title.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    if (renderedTitle.length > 70) add('title_long', 'warn', p.path, '标题过长', `页面 ${p.path}`, `标题渲染后 ${renderedTitle.length} 字符，超过 70 会被截断。`, '把 title 精简到 60 字符以内。');
    // 标题与 H1 关键词不一致（启发式：H1 文本与标题应有共同 token）
    const h1m = body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (h1m && renderedTitle && p.kind !== 'legal') {
      const h1Text = htmlToText(h1m[1]).toLowerCase();
      const titleTok = tokenizeWords(renderedTitle.toLowerCase());
      const h1Tok = tokenizeWords(h1Text);
      if (titleTok.size && h1Tok.size && ![...titleTok].some((w) => h1Tok.has(w) && w.length >= 2)) {
        add('title_h1_mismatch', 'warn', p.path, '标题和 H1 没有共同关键词', `页面 ${p.path}`, `title「${renderedTitle.slice(0, 30)}」与 H1「${h1Text.slice(0, 30)}」没有共同的关键词，主题不聚焦。`, '让 title 和 H1 共享主关键词。');
      }
    }
    // 正文过短（页面级）
    const txt = htmlToText(body);
    if (txt.length < 100 && p.path !== '/' && p.kind !== 'legal' && p.kind !== 'page' && p.status === 'ready') {
      add('page_thin', 'warn', p.path, '页面内容太少', `页面 ${p.path}`, `正文只有 ${txt.length} 字符，搜索引擎可能判为低价值页。`, '补充说明、截图、FAQ 或合并到其它页面。');
    }
    // 链接到带斜杠非规范地址（link_not_canonical）
    for (const m of body.matchAll(/<a[^>]+href=["']([^"']+)["']/gi)) {
      const href = m[1];
      if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/#') || href.startsWith('/_') || href.startsWith('/api')) continue;
      const cleanHref = href.split('?')[0].split('#')[0];
      if (cleanHref.length > 1 && cleanHref.endsWith('/') && !(BUILTIN_PATHS as readonly string[]).includes(cleanHref.toLowerCase())) {
        add('link_not_canonical', 'warn', p.path, `站内链接带尾斜杠：${href}`, `页面 ${p.path}`, `链接 ${href} 与规范地址（不带尾斜杠）不一致，访客会被 301 一次。`, `改成 ${cleanHref.slice(0, -1)}。`);
      }
    }
    // 链接到不存在/草稿页的启发式：锚文本 "更多"/"阅读更多" 等（不额外报错，已有 dead_link）
    // 引擎名字出现（content 里也算）
    const allText = `${p.title}\n${p.description}\n${txt}`.toLowerCase();
    if (passedEngineName.has(p.path)) {
      /* 已在上方报 engine_name_in_content */
    } else {
      for (const name of ENGINE_NAMES) { if (allText.includes(name)) { passedEngineName.add(p.path); break; } }
    }
    // P2: 如果页面写了 noscript/clock/过期日期 等不必查
    void imgs;
  }
  // ---- P11 stealth 检查：主题/页面里写死了引擎「交出给访客的名字」（window.GF 换名后别处写死）----
  if (only === null) {
    const themeText = Object.values(theme).join('\n');
    const adjusted = themeText.replace(/GF\.(me|pay|checkin|orders|credits|ai|deleteAccount|promo|ticket|geo|restore|comment|like|share|push)\b/g, '');
    const pageTexts = postsToRender.map((p) => `${p.path}\n${p.title}\n${p.description}\n${p.body}`).join('\n');
    const adjustedPage = pageTexts.replace(/GF\.(me|pay|checkin|orders|credits|ai|deleteAccount|promo|ticket|geo|restore|comment|like|share|push)\b/g, '');
    const outward = matchStealthOutwardName(adjusted + '\n' + adjustedPage);
    if (outward) {
      add('stealth_outward_name', 'warn', '*', '写死了社站别名（stealth 映射别名）', '主题/页面', `内容里出现 ${outward}，像是从线上网页源代码抄出来的改后名字（升级或 re-publish 后会变）。`, '改回引擎写法（GF.xxx / data-zl-*）让映射层自己换，或调整 stealth 设置。');
    }
    // P11: stealth_gf_name — var w = window; w.GF 之类的绕过写法
    const gfWrap = matchStealthGfBypass(themeText + '\n' + pageTexts);
    if (gfWrap.length) {
      add('stealth_gf_name', 'warn', '*', 'GF 全局名被变量绕过（无法映射）', '主题/页面', `发现 ${gfWrap.length} 处写法把 window 存进变量再用（如 ${gfWrap[0].slice(0, 60)}），stealth 无法自动替换。`, '直接写 window.GF.xxx(...) 或 GF.xxx(...)，不要先 var w = window 再 w.GF。');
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
    if (!skipEngineName) {
      for (const name of ENGINE_NAMES) {
        if (llmsLower.includes(name)) {
          add('engine_name_in_llms', 'error', 'llms.txt', `llms.txt 出现引擎名字「${name}」`, '站点设置 llms_txt / llms_txt_extra', '引擎名字会被 AI 助手读到并归因。', '删掉 llms.txt 里的引擎名字。');
          break;
        }
      }
    }
  }
  // ---- 草稿页提醒 ----
  const draftPages = postsToRender.filter((p) => p.status === 'draft');
  const draftNonHome = draftPages.filter((p) => p.path !== '/');
  if (draftNonHome.length && only === null) {
    add('draft_pages', 'info', '*', `有 ${draftNonHome.length} 个草稿页不会发布`, '页面列表', `草稿页：${draftNonHome.slice(0, 5).map((p) => p.path).join('、')}${draftNonHome.length > 5 ? ' 等' : ''}。`, '要上线就 page_edit 把 status 改为 ready；不需要就删掉。');
  }
  // ---- 站点相似度（P2：文案 shingles + 样式色板相似度）----
  if (input.others?.length) {
    const homeText = home ? `${home.title} ${htmlToText(pageToData(site, settings, home).body_html)}` : '';
    const mine = shingles(homeText);
    const myCss = (theme['style.css'] ?? '').slice(0, 4000);
    const myPalette = cssPalette(myCss);
    for (const other of input.others) {
      const sim = jaccard(mine, shingles(other.text));
      if (sim > 0.6) add('site_too_similar', 'error', '*', `与 ${other.domain} 太像`, '首页文案', `首页文案与 ${other.domain} 的相似度 ${(sim * 100).toFixed(0)}%（>60%），站群会被搜索引擎归为一类。`, '重写首页文案，做出本站在定位、结构、语气上的差异。');
      else if (sim > 0.4) add('site_similar', 'warn', '*', `与 ${other.domain} 有点像`, '首页文案', `首页文案与 ${other.domain} 相似度 ${(sim * 100).toFixed(0)}%（>40%）。`, '再改一改首页文案。');
      const cssSim = myCss && other.css ? jaccard(shingles(myCss), shingles(other.css)) : 0;
      if (cssSim > 0.85) add('site_css_similar', 'error', '*', `样式与 ${other.domain} 几乎一样`, 'style.css', `style.css 与 ${other.domain} 相似度 ${(cssSim * 100).toFixed(0)}%。`, '为这个站单独写一套样式（配色、字号、布局）。');
      // 色板相似度
      const otherPalette = cssPalette(other.css ?? '');
      if (myPalette.size >= 3 && otherPalette.size >= 3) {
        const palSim = jaccard(myPalette, otherPalette);
        if (palSim > 0.8) add('site_palette_similar', 'warn', '*', `配色与 ${other.domain} 太接近`, 'style.css', `主色板与 ${other.domain} 重合 ${(palSim * 100).toFixed(0)}%（>80%），访客一眼看出同一套模板。`, '换主色/辅助色，做出自己的识别度。');
      }
    }
  }
  // ---- P1: AI 爬虫放行 / ads.txt / 404 描述等 SEO 规则 ----
  if (only === null) {
    const robotsTxt = buildRobots(site, settings).text;
    const ai = aiCrawlersStatus(robotsTxt);
    if (ai.blocked_all || ai.blocked.length) {
      add('ai_crawlers', 'warn', 'robots.txt', 'AI 爬虫可能被拦', 'robots.txt', ai.blocked_all ? 'robots.txt 禁止了全部爬虫（Disallow: /），ChatGPT / Claude 等 AI 爬虫也抓不到页面。' : `robots.txt 拦了 AI 爬虫：${ai.blocked.join('、')}，它们无法引用你的页面。`, '在 robots_extra 里给 GPTBot / ChatGPT-User / ClaudeBot 等加 Allow: /。');
    }
    const ads = getAdsTxt(settings);
    if (ads.redirect && !/^https?:\/\//.test(ads.redirect)) add('ads_txt_invalid', 'warn', '/ads.txt', 'ads.txt 跳转地址不合法', '站点设置 ads_txt_redirect', 'ads.txt 的 301 目标必须是 https:// 完整地址。', '改成广告联盟给的 https 地址，或改用 ads_txt_put 写内容。');
    // 404 描述长度
    const nf = settings.not_found_description;
    if (typeof nf === 'string' && nf.length > 300) add('not_found_desc_long', 'warn', '/404', '404 描述过长', '站点设置 not_found_description', `not_found_description ${nf.length} 字符，超过 300 会被截断。`, '精简到 300 字符以内。');
    // gone_paths 与现有 ready 页面冲突
    const gone = Array.isArray(settings.gone_paths) ? (settings.gone_paths as string[]) : [];
    for (const g of gone) {
      const hit = pages.find((p) => !p.deleted_at && p.status === 'ready' && (p.path === g || (g.endsWith('/*') && p.path.startsWith(g.slice(0, -1)))));
      if (hit) add('gone_path_has_page', 'warn', g, `gone_paths 里 ${g} 还有在线页面`, `页面 ${hit.path}`, '页面还在可发布状态，但 gone_paths 会把它变成 410，访客打不开。', '删掉这个页面 / 改为 draft，或从 gone_paths 移除。');
    }
    // 设置里的引擎名字（head_html / footer_html）
    if (!skipEngineName) {
      for (const k of ['head_html', 'footer_html', 'head_html_top'] as const) {
        const v = settings[k];
        if (typeof v === 'string') {
          for (const name of ENGINE_NAMES) if (v.toLowerCase().includes(name)) add('engine_name_in_settings', 'error', `settings.${k}`, `设置 ${k} 出现引擎名字`, `站点设置 ${k}`, '访客页面会带上引擎名字，暴露站群。', '删掉引擎名字。');
        }
      }
    }
    // 站点有 PWA 但没图标
    if (settings.pwa && typeof settings.pwa === 'object' && !settings.brand) {
      add('pwa_icons_missing', 'info', '/manifest.webmanifest', 'PWA 开了但没有图标', '站点设置 pwa', '主屏幕图标会缺，装上后是灰图标。', '调用 brand_set 生成图标后再发布。');
    }
    // 多语言配置检查（P4）
    if (Array.isArray(settings.languages)) {
      const langs = settings.languages as Array<{ code?: string; mode?: string; host?: string; path?: string }>;
      const seen = new Set<string>();
      for (const l of langs) {
        if (!l.code || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/i.test(l.code)) add('lang_code_invalid', 'warn', '*', `语言代码不合法：${String(l.code)}`, '站点设置 languages', '语言代码应像 en / zh-CN / zh-Hant / pt-BR。', '改 code 为合法 BCP-47 写法。');
        const key = String(l.code ?? '').toLowerCase();
        if (seen.has(key)) add('lang_duplicate', 'warn', '*', `语言重复：${l.code}`, '站点设置 languages', '同一种语言登记了两次。', '删掉重复项。');
        seen.add(key);
        if ((l.mode === 'subdomain' || l.mode === 'domain') && !l.host) add('lang_host_missing', 'warn', '*', `语言 ${l.code} 缺少域名 host`, '站点设置 languages', 'subdomain/domain 模式必须写 host。', '补上 host，例如 ja.example.com。');
        if ((l.mode === 'subdir' || l.mode === 'path' || !l.mode) && l.host) add('lang_path_missing', 'warn', '*', `语言 ${l.code} 子目录缺少 path`, '站点设置 languages', 'subdir 模式要写 path（如 /zh），写了 host 不会生效。', '补 path 或改 mode="domain"。');
      }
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

// ---------------- P2 规则辅助 ----------------
const passedEngineName = new Set<string>();

function escapeReCheck(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenizeWords(s: string): Set<string> {
  const out = new Set<string>();
  for (const m of s.matchAll(/[a-z0-9]+|[\u4e00-\u9fff]{2,}|[\u3040-\u30ff]{2,}|[\uac00-\ud7af]{2,}/g)) {
    out.add(m[0]);
    if (m[0].length >= 4) for (let i = 0; i <= m[0].length - 2; i++) out.add(m[0].slice(i, i + 2));
  }
  return out;
}

function normalizeColor(c: string): string | null {
  const v = c.trim().toLowerCase();
  if (v.startsWith('#')) {
    let h = v.slice(1);
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if (h.length === 4) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if (h.length === 8) h = h.slice(0, 6);
    return '#' + h;
  }
  const m = v.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (m) return '#' + [m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, '0')).join('');
  return null;
}

function hexToRgbArr(h: string): [number, number, number] | null {
  const v = h.replace('#', '');
  if (v.length !== 6) return null;
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}
function luminance([r, g, b]: [number, number, number]): number {
  const f = (x: number) => { const v = x / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const l1 = luminance(a), l2 = luminance(b);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}
/** 启发式对比度：找 color 与 background 在同一个规则块里且对比度 < 3:1 的 */
function computeContrastIssues(vars: Record<string, string>, css: string): string[] {
  const out: string[] = [];
  const expand = (v: string): string => {
    let s = v;
    for (let i = 0; i < 4 && /var\(/.test(s); i++) s = s.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)/g, (_m, name: string, fb?: string) => vars[name] ? vars[name] : (fb ?? ''));
    return s;
  };
  for (const m of css.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    const sel = m[1].trim();
    if (/::?(before|after)/.test(sel) || /^@/.test(sel)) continue;
    const body = m[2];
    const colorM = body.match(/(?:^|[;{\s])color\s*:\s*([^;!}]+)/i);
    if (!colorM) continue;
    const bgM = body.match(/background(?:-color)?\s*:\s*([^;!}]+)/i);
    if (!bgM) continue;
    const fgStr = expand(colorM[1]).trim();
    if (/color-mix|gradient|transparent|currentcolor/i.test(fgStr + bgM[1])) continue;
    const bgToks = expand(bgM[1]).trim().split(/\s+/).map((x) => normalizeColor(x)).filter(Boolean) as string[];
    const bg = bgToks[0];
    const fg = normalizeColor(fgStr);
    if (!fg || !bg) continue;
    const cFg = hexToRgbArr(fg), cBg = hexToRgbArr(bg);
    if (!cFg || !cBg) continue;
    const ratio = contrastRatio(cFg, cBg);
    if (ratio < 3) out.push(`${sel.slice(0, 40)} ${ratio.toFixed(1)}:1`);
  }
  return out;
}

/** stealth_outward_name：主题/页面里写死了线上别名（形如 data-<rand>- / 某站别名 window.GXxx） */
function matchStealthOutwardName(text: string): string | null {
  // 形如 data-<5位随机>-（不是 data-zl- 也不是常见 data-*）
  const m = text.match(/\bdata-[a-z]{5}-[a-z]/);
  if (m) return m[0];
  // window.G<大写>= 引擎字节出的别名（GF 以外的 4~6 位大写全局名）
  const m2 = text.match(/\bwindow\.G[A-Z0-9]{4,6}\b/);
  if (m2) return m2[0];
  return null;
}

/** stealth_gf_name：把 window 存进变量再取 GF（var w = window; w.GF.login / const g = window['GF']） */
function matchStealthGfBypass(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:var|let|const)\s+(\w+)\s*=\s*(?:window|globalThis|self)\s*[;\n]/g)) {
    const name = m[1];
    const re = new RegExp(`\\b${escapeReCheck(name)}\\s*(?:\\.\\s*GF\\b|\\[\\s*['"]GF['"]\\s*\\])`);
    if (re.test(text)) out.push(m[0].trim());
  }
  if (/window\s*\[\s*['"]GF['"]\s*\]/.test(text)) out.push("window['GF']");
  return out;
}

export { DEFAULT_LAYOUT, parseJson };
