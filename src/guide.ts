// get_guide 引导文档（分段读；内容同时被后台与 docs/guide 复用）
export interface GuideSegment {
  name: string;
  title: string;
  preview: string;
  content: string;
}

const START = `# 快速上手（5 步建一个站）

1. create_site(domain="example.com", name="My Site", type="tool")
   → 返回 site_id；已带默认首页草稿与默认主题。
2. get_guide(guide="theme") + get_guide(guide="page") 了解模板变量与 content 字段。
3. page_upsert(site="example.com", path="/", title="…", description="…", body="<h1>…</h1>…", status="ready")
   page_upsert(site="example.com", path="/faq", kind="page", …)
4. theme_put / theme_edit 改主题；改前先 theme_get 拿 sha。
5. check(site="…") → 看到【必须改】逐条修 → publish(site="…")。
   发布后用 preview(site="…", path="/") 拿 1 小时有效的签名预览链接。

常用约定：
- 站点参数 site 可以填域名，也可以填 site_id。
- 页面路径必须以 / 开头，不带尾斜杠；首页 path="/"。
- status：draft（草稿，不发布）→ ready（可发布）→ offline（已下线）。
- 一次失败的修改不要反复重试：先读报错里的 hint，再用 page_get / theme_get 读最新内容。

什么时候用 page_edit 而不是 page_upsert：
- 只改一小段文字：page_edit(path, body_old_string, body_new_string)（原文片段必须唯一）。
- 只改标题/描述：page_edit(path, title=…, description=…)。
- 整页重写：page_upsert(path, body=…)。

主题文件只有四类：
- layout.html（必须含 {{@head}}、{{@body}}、{{@body_end}}）
- partials/<名字>.html（layout 里用 {{@名字}} 引入）
- style.css（自动以 /_theme/style.css 输出）
- script.js（自动以 /_theme/script.js 输出）
`;

const SITE = `# 站点与设置

create_site 参数：domain、name、type（game/tool/ai/content/multilingual/migrate）、lang。

update_site 可改：name / type / lang / settings（部分更新，传 null 删除该键）。

settings 可用键（全部可选，未写用默认值）：
- head_html：追加在 </head> 前的自定义 HTML
- head_html_top：紧跟 <meta charset> 的 HTML
- footer_html：追加在 </body> 前的 HTML
- site_description：站点默认描述（首页没写时兜底）
- site_icon：站点图标（URL 或 data URL），用于 {{@icon}}
- site_logo：默认分享图 og:image
- site_data：任意 JSON 对象，模板里用 {{ site.data.<key> }} 读取
- rss：true 时发布输出 /rss.xml（取 kind=post 的最新 20 篇）
- www：true 时规范网址用 www.<domain>
- trailing_slash：true 时规范网址带尾斜杠
- noindex：true 时整站输出 noindex
- llms_txt：整份自定义 /llms.txt（不写则自动生成）
- llms_txt_extra：插在 /llms.txt 首页描述后的额外 Markdown
- llms_full_txt：/llms-full.txt 内容（不写则 404）
- robots_extra：追加到 robots.txt 的规则（不能给所有爬虫 Disallow: /）
- verify_files：{ "/google123.html": "google-site-verification: …" }
- redirects：{ "/old": "/new" 或 { "to": "/new", "status": 301 } }
- gone_paths：["/old"] → 返回 410
- not_found_description：404 页描述

发布时自动生成（无需手工写）：
/sitemap.xml、/robots.txt、/llms.txt、/llms-full.txt（按设置）、/rss.xml（按设置）、/manifest.webmanifest、favicon（按设置）、verify_files。

返回的错误：
- bad_input：参数不对（看 hint 里的正确用法）
- not_found：对象不存在（hint 会列出可选项）
- conflict：与现有数据冲突（如域名已存在、正文片段多处出现）
- stale（并发/多人协作）：expected_version/expected_sha 不一致，先读最新再改
- forbidden：当前令牌权限不够
`;

const THEME = `# 主题与模板

主题 = 主题文件（layout.html / partials/*.html / style.css / script.js）。没有默认外观，layout 决定整站骨架。

layout.html 必须包含：
- {{@head}}：输出 <meta charset>、viewport、title、description、og/twitter、canonical、robots、favicon、JSON-LD、head_html 等。
- {{@body}}：页面正文（page.body，或 content.html 优先）。
- {{@body_end}}：输出 <script src="/_theme/script.js" defer> 与 footer_html，必须在 </body> 前。
可选片段：{{@jsonld}}（只输出 JSON-LD）、{{@icon}}（只输出 icon link）。

变量（写在 {{ }} 里，默认 HTML 转义；{{{ }}} 不转义）：
- {{ site.name }}、{{ site.domain }}、{{ site.url }}、{{ site.description }}、{{ site.lang }}、{{ site.type }}、{{ site.icon.url }}、{{ site.icon.svg }}、{{ site.logo }}、{{ site.data.<key> }}
- {{ page.title }}、{{ page.description }}、{{ page.path }}、{{ page.url }}、{{ page.canonical }}、{{ page.kind }}、{{ page.slug }}、{{ page.date }}、{{ page.published }}、{{ page.modified }}
- {{ page.content.<key> }}：如 {{ page.content.category }}；{{ page.content.faq }} 可配 {{#each page.content.faq}}…{{/each}}
- {{ year }}
- {{ lang }}（<html lang="{{ lang }}">）

列表：
- {{ pages }}：全部可发布页面（每项有 path/title/description/url/date/kind/tags/category）
- {{ posts }}：kind=post 的页面（按日期倒序）

{{#each posts}}
  <li><a href="{{ this.path }}">{{ this.title }}</a> <time>{{ this.date }}</time></li>
{{/each}}

{{#if page.kind}}
  <p>{{ page.kind }}</p>
{{else}}
  <p>—</p>
{{/if}}
在每个循环里：this 是当前项；@index / @first / @last 可用。

过滤器：{{ page.title | upper }}、{{ site.description | strip_html | truncate:120 }}、{{ page.content | json }}、{{ x | default:'—' }}、{{ x | url }}、{{ page.date | date }}、{{ year | year }}。

局部片段：partials/header.html 写好之后，在 layout 里写 {{@header}} 即可引入（自动注入为页面渲染函数，能读同样变量）。

错误处理：{{ 没配对 }}、{{#if}} 没 {{/if}}、{{#each}} 没 {{/each}} 在 theme_put/theme_edit 时直接报错，不会保存。

样式与脚本：/_theme/style.css 与 /_theme/script.js 是引擎自动输出的固定地址；如果 layout 没写 <link rel="stylesheet" href="/_theme/style.css">，渲染时会在 </head> 前自动补上。不要写内联统计代码：统计由设置注入，预览里不会执行。

JSON-LD：{{@head}} 已按页面类型自动输出 WebPage / BlogPosting / WebApplication（tool/game）；要自定义就写 content.tool_jsonld（JSON 对象，或 "off" 关闭）；FAQ 写 content.faq=[{q,a}] 自动输出 FAQPage 结构。

不要做：
- 不要在主题里写引擎名字（open-gefeisites/gefeisites 等）——check 会报 engine_name_in_theme。
- 不要在 <script type="application/ld+json"> 里写 {{ 变量 }}（会被转义），用 {{{ 变量 | json }}}。
- 不要在模板里用 {{@不存在的片段}}——检查会报 partial_missing。
`;

const PAGE = `# 页面与 content

page_upsert 参数：
- path（必填）："/" 或 "/about"；不带尾斜杠、无空格。
- title / description：空标题 check 会报必须改。
- body：正文 HTML（或传 content.html；md 写成 format="md"）。
- kind：page / post / tool / game / legal（article/blog 是 post 的别名）。
- status：draft / ready / offline。只有 ready 才会进入发布产物与 sitemap。
- content：结构化数据（JSON 对象）：

content 常用字段：
- html：与 body 等价；模板里 page.body_html 与 {{@body}} 用同源正文。
- faq：[{ q, a }] → 自动输出 FAQPage JSON-LD
- tags：字符串数组；category：字符串（RSS 的 category）
- published：YYYY-MM-DD（post 必填，否则 page_upsert 报错）
- modified：YYYY-MM-DD（真正改了内容才更新，sitemap lastmod 用它）
- canonical：自定义规范地址；"none" 表示不输出 canonical
- noindex：true 时不进 sitemap、输出 noindex
- image：分享图 URL（og:image）
- tool_jsonld：JSON-LD 覆盖（对象）或 "off"
- head：页面级 </head> 前额外 HTML
- languages：[{ lang, url }] → 输出 hreflang
- home_type："index" 时首页按目录型检查（≥600 字符）

page_get 返回：title/description/body/format/content/status/version；改页面时把 version 传 expected_version，别人改过会报 stale，不会覆盖。

page_edit 局部修改：
- title / description / status 任选。
- body_old_string + body_new_string：原文片段必须唯一出现，否则报 not_found / conflict（报错里会给出最接近的片段）。
- content_merge：合并进 content 的字段（值为 null 删除该键）。
- expected_version：可选，乐观锁。

page_delete 进回收站 30 天；可带 redirect_to 自动把旧路径 301 到新地址（写入 settings.redirects）。

草稿规则：首页草稿可以发布并自动变「可发布」；其它草稿页不发布（发布结果里会告知数量，check 也会提醒）。
`;

const CHECK = `# 体检与规则（check）

输出三级：
- error「必须改」：不修不能 publish（publish 直接报错并返回 copy_text）。
- warn「建议」：不拦发布，但会写进待办（issues）。
- info「提醒」：信息类。

每条问题带：rule、level、path、title、where（在哪）、why（为什么）、how（怎么改）。
结果里的 copy_text 是「复制给 AI」的一段话，可直接贴给助手让它逐条修。

规则清单（v0.1）：
模板/主题：
- layout_missing：没有 layout.html
- template_syntax：模板 {{ }} 未配对或块标签不配对（带行号）
- body_missing / body_end_missing / head_missing：layout 缺 {{@body}} / {{@body_end}} / {{@head}}
- partial_missing：引用了不存在的 partials/<名>.html
- jsonld_escaped：ld+json 里用 {{ }} 被转义
- engine_name_in_theme：主题里出现引擎名字
- design_colors_many：style.css 颜色 >12 种（info）
- design_fonts_many：字体族 >3 种（info）
- css_unbalanced：style.css 花括号不配对
- js_syntax：script.js 语法错误
页面：
- home_missing：没有首页 /
- home_empty：首页正文为空
- home_thin：首页内容太少（目录型 <600 字符；落地页 <300 词）
- title_missing / title_too_long：标题为空 / >70 字符
- desc_missing / desc_too_long：描述为空 / >170 字符
- h1_missing / h1_multiple：正文没有或超过一个 H1
- heading_jump：标题层级跳跃（如 H1→H3）
- dead_link：站内链接没有对应页面
- link_to_draft / link_to_offline：链接指向草稿页/下线页
- engine_name_in_content：正文出现引擎名字
- builtin_path_shadow：页面占用了内置路径（如 /sitemap.xml）
- draft_pages：存在不会发布的草稿页（info）
设置/产物：
- robots_invalid：robots_extra 写错（含给 * 全站 Disallow）
- sitemap_invalid：sitemap 为空（没有可发布页）
- engine_name_in_llms：llms.txt 出现引擎名字
站点相似度：
- site_too_similar：与其它站首页文案相似度 >60%
- site_similar：>40%（warn）
- site_css_similar：style.css 相似度 >85%

增量体检：check(only_paths=["/about"]) 只查指定路径（模板/设置类规则仍会查）。

修复流程：改完（page_edit/theme_edit）→ 再 check → 直到 errors=0 → publish。
`;

const PUBLISH = `# 发布、版本、回滚、预览

publish(site)：
- 先跑一遍 check；有 error 就拒绝发布，返回 copy_text（必须改清单）。
- 通过后给整站做快照（settings + theme 全部文件 + 所有 ready/published 页面 + 内置产物），生成 vN。
- 返回 version 与 summary（相对上一版改了什么：新增/删除/修改了哪些页、模板样式改动、设置改动）。
- 发布是幂等的：重复 publish 若内容没变，summary 为「没有变化」，version 仍会递增且内容一致。
- 线上页面按版本快照重建；被删除或状态回 draft 的页不再输出。

list_versions(site)：返回历史版本（number、summary、pages、created_at、created_by、is_current）。
rollback(site, version=N)：把站点恢复成 vN 的快照（会新建 vN+1，不改历史）；settings 也回到该版本。

preview(site, path="/")：返回签名 URL：
- 有效期 1 小时（expires_at / ttl_seconds 在结果里），过期返回 403 并提示重新 preview。
- 独立预览源（PREVIEW_ORIGIN，留空时用当前站点域名 /__preview/）：只读单站当前草稿状态；资源（style.css/script.js）也在预览前缀下；不执行第三方统计脚本。
- 不要把预览链接公开给访客。

回收站：page_delete 进回收站 30 天，到期自动清理；后台「回收站」可恢复。
定时发布：v0.1 未内置（可外部定时调用 publish）。

发布失败常见原因：
- 有 error（看 copy_text 逐条修）
- redirects 写错（与现有页面同路径 / 指向自己 / 首页不能重定向）
- 权限不够（令牌需 publish 权限）
`;

const TOOLS = `# 工具速查（v0.1 共 26 个）

站点：create_site、list_sites、get_site、update_site
主题：theme_put、theme_get、theme_edit
页面：page_upsert、page_get、page_list、page_edit、page_delete
体检：check、issue_list、issue_update
发布：publish、list_versions、rollback
预览：preview
素材：asset_put、asset_list、asset_delete（R2）
重定向：redirect_put、redirect_list、redirect_delete
引导：get_guide

只读工具（readOnlyHint=true）：list_sites、get_site、theme_get、page_get、page_list、check、list_versions、preview、issue_list、asset_list、redirect_list、get_guide。

权限等级（MCP 令牌）：
- read：只读工具
- draft：read + 写主题/页面/设置/素材/重定向/待办
- publish：draft + publish / rollback

正确调用顺序建议：
get_guide("start") → create_site → page_upsert/page_edit/theme_put/theme_edit → check →（修）→ publish → preview。
`;

export const GUIDE_SEGMENTS: GuideSegment[] = [
  { name: 'start', title: '快速上手', preview: '5 步建站流程与基本约定', content: START },
  { name: 'site', title: '站点与设置', preview: 'create_site/update_site 参数、settings 全部键、错误码', content: SITE },
  { name: 'theme', title: '主题与模板', preview: 'layout/partials/style.css/script.js 与模板变量、过滤器、JSON-LD', content: THEME },
  { name: 'page', title: '页面与 content', preview: 'page_upsert/page_edit/page_delete 与 content 字段', content: PAGE },
  { name: 'check', title: '体检与规则', preview: '三级问题、全部规则清单、增量体检', content: CHECK },
  { name: 'publish', title: '发布与回滚', preview: 'publish/list_versions/rollback/preview/回收站', content: PUBLISH },
  { name: 'tools', title: '工具速查', preview: '工具清单、只读标注、权限等级', content: TOOLS },
];
