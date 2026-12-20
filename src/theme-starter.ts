// 默认新手主题：create_site / 后台「新建站点」时写入的初始主题文件。
// 定位：极简、开箱能读、能过体检的新手起点（不是固定外观，AI / 站长可在此基础上大改）。
// 约束（与 check 规则对齐）：
// - 不出现引擎名字；不引用不存在的 partial；CSS 花括号配对；script.js 语法合法；
// - 颜色 ≤12 种、字体族 ≤3 种且只用系统字体栈、字号 ≥12px、对比度 ≥3:1、含宽度断点；
// - layout 必须含 {{@head}} {{@body}} {{@body_end}}，且 <main> 只出现一次（theme_edit 测试依赖）。

export const STARTER_THEME = {
  layout: `<!doctype html>
<html lang="{{ lang }}">
<head>
{{@head}}
</head>
<body>
{{@header}}
<main>
{{@body}}
</main>
{{@footer}}
{{@body_end}}
</body>
</html>
`,

  header: `<header class="site-header">
  <a class="brand" href="/">{{ site.name }}</a>
  <nav class="site-nav" aria-label="主导航">
    {{#each pages}}<a href="{{ path }}">{{ title }}</a>{{/each}}
  </nav>
</header>
`,

  footer: `<footer class="site-footer">
  <p>&copy; {{ year }} {{ site.name }}</p>
  {{#if site.description}}<p class="muted">{{ site.description }}</p>{{/if}}
</footer>
`,

  css: `:root {
  --fg: #1a1d21;
  --muted: #5a6472;
  --bg: #ffffff;
  --line: #e2e6ec;
  --accent: #0f6b5c;
}

* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 17px;
  line-height: 1.7;
  color: var(--fg);
  background: var(--bg);
}

a { color: var(--accent); }
h1 { font-size: 2rem; line-height: 1.25; margin: 0 0 0.5em; }
h2 { font-size: 1.35rem; line-height: 1.3; margin: 1.6em 0 0.5em; }
h3 { font-size: 1.1rem; margin: 1.3em 0 0.4em; }
p { margin: 0.8em 0; }

.site-header, .site-footer, main { max-width: 760px; margin: 0 auto; padding: 0 20px; }
.site-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 20px;
  padding-top: 18px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--line);
}
.brand { font-weight: 700; font-size: 1.15rem; color: var(--fg); text-decoration: none; }
.site-nav { display: flex; flex-wrap: wrap; gap: 16px; }
.site-nav a { color: var(--muted); text-decoration: none; }
.site-nav a:hover { color: var(--accent); }

main { padding-top: 28px; padding-bottom: 48px; }

.site-footer {
  border-top: 1px solid var(--line);
  padding-top: 18px;
  padding-bottom: 28px;
  font-size: 14px;
  color: var(--muted);
}
.site-footer p { margin: 4px 0; }
.muted { color: var(--muted); }

@media (max-width: 640px) {
  body { font-size: 16px; }
  h1 { font-size: 1.6rem; }
  .site-header { padding-top: 14px; padding-bottom: 14px; }
}
`,

  js: `// 站点脚本：只做轻量交互，不写死任何统计或引擎名字。
document.documentElement.classList.add('js');
`,
};

export type StarterTheme = typeof STARTER_THEME;

/** 默认首页正文（HTML）：首页草稿的起点，含 H1 与若干区块 */
export function starterHomeBody(siteName: string): string {
  return `<h1>${siteName}</h1>
<p>用一句话说清楚：这个站为谁解决什么问题。</p>

<h2>能做什么</h2>
<ul>
  <li>核心功能一：用一句话说明它帮访客完成什么。</li>
  <li>核心功能二：替换成真正的第二个卖点。</li>
  <li>核心功能三：替换成真正的第三个卖点。</li>
</ul>

<h2>怎么用</h2>
<ol>
  <li>第一步：访客进入后要做的第一个动作。</li>
  <li>第二步：需要输入或选择什么。</li>
  <li>第三步：得到结果或继续下一步。</li>
</ol>

<h2>常见问题</h2>
<p>这个网站是做什么的？用两三句话回答访客最常问的问题。</p>`;
}

/** 默认「关于」页正文（HTML） */
export function starterAboutBody(siteName: string): string {
  return `<h1>关于 ${siteName}</h1>
<p>用一段话介绍这个站是谁做的、想解决什么问题。</p>
<h2>联系方式</h2>
<p>留下一个可用的联系邮箱或反馈入口。</p>`;
}

/** 默认主题文件 → 写入 theme_files 的 (path, content) 列表 */
export function starterThemeFiles(): Array<{ path: string; content: string }> {
  return [
    { path: 'layout.html', content: STARTER_THEME.layout },
    { path: 'partials/header.html', content: STARTER_THEME.header },
    { path: 'partials/footer.html', content: STARTER_THEME.footer },
    { path: 'style.css', content: STARTER_THEME.css },
    { path: 'script.js', content: STARTER_THEME.js },
  ];
}
