// get_guide 引导文档（分段读；内容同时被后台与 docs/guide 复用）
export interface GuideSegment {
  name: string;
  title: string;
  preview: string;
  content: string;
}

const START = `# 快速上手（5 步建一个站）

1. create_site(domain="example.com", name="My Site", type="tool")
   → 返回 site_id；已带默认新手主题（layout.html + partials/header.html + partials/footer.html + style.css + script.js）与首页草稿。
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
- gone_paths：["/old", "/dir/*"] → 返回 410（sitemap/llms 也不列）
- not_found_description：404 / 410 页描述（最多 300 字，可用 {{ site.name }} 等）
- ads_txt：/ads.txt 内容（最多 512KB，用 ads_txt_put 分段写）；ads_txt_redirect：301 到联盟托管地址
- indexnow：true 时发布后自动推 IndexNow（Bing/Yandex/Naver）
- indexnow_visitor：false 时不在访客浏览器补推（默认 true）
- languages：[{ code, mode: 'subdir'|'subdomain'|'domain', host?, path?, default?, name? }] 多语言（hreflang/sitemap/切换）
- pwa：{ name, short_name, theme_color, background_color } 或 true → manifest + theme-color + apple-touch-icon
- notify：通知渠道数组 [{ type: 'feishu'|'dingtalk'|'wecom'|'slack'|'discord'|'telegram'|'bark'|'webhook', url|token, events? }]
- security_headers / response_headers：{ path: '*', headers: { 'X-Content-Type-Options': 'nosniff', ... } }（按路径加安全响应头）
- vapid_public / vapid_private：浏览器推送 VAPID 密钥（每站生成）
- media_host：false 时不用 img.<域名> 图片桶；other_domains：其它域名数组（最多 5，301 到主域名）；other_domains_redirect：all|move
- stealth：off | normal | strict（stealth 名称映射层）；gf_global：false 时去掉旧全局名
- maintenance：维护模式提示；stats：{ enabled, provider } 访问统计；analytics：统计适配器
- newsletter：{ enabled, provider } 邮件订阅；mail：{ from, provider, key, reply_to, topics } 发信
- comments：open | moderated | off；share：{ title, text } 分享默认文案
- payments：['stripe','paypal','custom'] 收款方式开关；stripe / paypal / custom_pay：收款账号
- plans：订阅套餐数组；products：积分包数组（含 expire_days / guest）；credits：{ free_per_day, signup_bonus, checkin_credits, checkin_schedule, order, unit, spend_max }
- free_per_day：每日免费积分（兼容旧写法）；free_block_countries：停发免费额度的国家代码数组
- ai：AI 全局配置（provider/endpoint/key/model/moderation/concurrency）；accounts：访客账号开关 { google, email }
- members：会员配置补充；promo：站内互推 { slots }；share_record：分享预览按访客记录换文案/图
- experiments：实验开关/默认；growth：增长开关；feature_flags：任意布尔开关
- launch_checklist：上线清单打勾状态；robots_mode：robots 模式；mail_domain / mail_auto：发信域名与自动开通状态
- contact_email：联系邮箱；tickets：{ email_notify } 工单邮件；inbox：来信收件箱配置
- domain_change：{ from, to, at } 换域名记录；sticky_notes：内部备注；member_daily_checked_at：日期口径
- archives：内容站自动归档页（标签 /tags/<tag>、分类 /category/<cat>、年份 /archive/<year>、/archive 索引，含分页 /page/2）；{ enabled?, page_size?: 10, tag_base?, category_base?, archive_base?, items?: ['tag','category','archive'] }，传 false 关闭。默认开启（有 kind=post 文章时生成）
- www_policy：www 相关补充；share_record_defaults：分享预览默认文案/图（share_record 缺省）
- verify_files 仍是最推荐写法：{ "/googleXXXX.html": "google-site-verification: …", "/BingSiteAuth.xml": "…", "/naverXXXX.html": "…", "/.well-known/security.txt": "…" }
- 另有 verify 相关：/apple-app-site-association、/assetlinks.json、/.well-known/apple-developer-merchantid-domain-association 等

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
create_site 会写入一套「默认新手主题」作为起点（header/footer partial + 极简响应式样式 + 轻量脚本），可直接用 theme_put/theme_edit 改成自己的风格；要和别的站区分开，建议至少改主色与首页文案。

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
- {{ tags }} / {{ categories }} / {{ archive_years }}：归档索引（每项有 name/slug/url/count），如 {{#each tags}}<a href="{{ url }}">{{ name }} ({{ count }})</a>{{/each}}
  （自动归档页 /tags/<标签>、/category/<分类>、/archive/<年>、/archive 由发布时生成，见站点设置 archives）

{{#each posts}}
  <li><a href="{{ this.path }}">{{ this.title }}</a> <time>{{ this.date }}</time></li>
{{/each}}

列表查询（写在 {{#each}} 表达式上用 | 串联；支持 where / sort / limit / offset / reverse）：
- 按标签筛：{{#each posts | where:tags=seo}}…{{/each}}（tags 是数组，命中即包含；也可 where:category=Tech、where:kind=post）
- 排序：{{#each posts | sort:-date}}（- 为倒序；也可 sort:title）
- 分页：{{#each posts | sort:-date | limit:10 | offset:10}}（第二页：offset 10）
- 组合：{{#each posts | where:tags=seo | sort:-date | limit:5}}…{{/each}}

{{#if page.kind}}
  <p>{{ page.kind }}</p>
{{else}}
  <p>—</p>
{{/if}}
在每个循环里：this 是当前项；@index / @first / @last 可用。

过滤器：{{ page.title | upper }}、{{ site.description | strip_html | truncate:120 }}、{{ page.content | json }}、{{ x | default:'—' }}、{{ x | url }}、{{ page.date | date }}、{{ year | year }}、{{ posts | where:tags=seo | limit:10 }}（列表过滤器也可在 {{ }} 里用）。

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
- engine_name_in_theme：主题里出现引擎名字（域名含 open-gefeisites/opengefeisites 的项目站自动跳过；ENGINE_NAME_CHECK=false 全局关闭）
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

const GUIDE_SEGMENTS_RAW: GuideSegment[] = [
  { name: 'start', title: '快速上手', preview: '5 步建站流程与基本约定', content: START },
  { name: 'site', title: '站点与设置', preview: 'create_site/update_site 参数、settings 全部键、错误码', content: SITE },
  { name: 'theme', title: '主题与模板', preview: 'layout/partials/style.css/script.js 与模板变量、过滤器、JSON-LD', content: THEME },
  { name: 'page', title: '页面与 content', preview: 'page_upsert/page_edit/page_delete 与 content 字段', content: PAGE },
  { name: 'check', title: '体检与规则', preview: '三级问题、全部规则清单、增量体检', content: CHECK },
  { name: 'publish', title: '发布与回滚', preview: 'publish/list_versions/rollback/preview/回收站', content: PUBLISH },
  { name: 'tools', title: '工具速查', preview: '全部工具清单、只读标注、权限等级', content: TOOLS },
];

const SEO_SEG = `# SEO 与 AI 搜索规则

发布时自动生成（不需要手写）：
- /sitemap.xml：只列可发布（ready）页；草稿、offline、gone_paths、noindex 不列；lastmod 用 content.modified > content.published > 页面更新时间（只写日期）
- /robots.txt：User-agent: * 允许全站 + robots_extra + Sitemap；不能给所有爬虫 Disallow /
- /llms.txt（llms_txt 自定义整份 / llms_txt_extra 追加 / llms_full_txt / llms-full.txt）
- /rss.xml：settings.rss=true 时输出最新 20 篇 kind=post
- /ads.txt：settings.ads_txt 内容（最多 512KB）或 ads_txt_redirect 301 到联盟托管地址（ads_txt_put 工具）
- verify_files：根目录验证文件（Google / Bing / Yandex / Naver / .well-known）
- 每页 .md 镜像：/page.md、/?format=md、Accept: text/markdown
- 多语言 hreflang：{{@hreflang}} 或 {{@head}} 自动输出（只写该页真有的语言 + x-default）；sitemap 互指
- in-page JSON-LD：WebPage / BlogPosting / WebApplication / Game；content.faq → FAQPage；content.tool_jsonld 覆盖

IndexNow：
- settings.indexnow=true：发布后自动把 URL 进队列并推送 Bing/Yandex/Naver
- 手动：indexnow_submit(site, paths=["/"])；失败留在队列可重试
- 密钥文件 /<key>.txt 由引擎生成

404 与 410：
- settings.not_found_description：404 页描述（也用于 410 和空 404）
- settings.gone_paths：["/old", "/dir/*"] → 410 Gone；sitemap 不列
- page_delete 可带 redirect_to 自动 301

AI 爬虫（ai_crawlers 体检项）：
robots_extra 里给 GPTBot / ChatGPT-User / ClaudeBot / PerplexityBot 写 Allow: /，否则告警。
`;

const ERRORS_SEG = `# 常见错误与排查

错误码（MCP 工具统一）：
- bad_input：参数不对 / 校验失败 / 体检有 error 阻止发布（看 hint 与 copy_text）
- not_found：对象不存在（hint 列出可用对象）
- conflict：冲突（域名已存在、old_string 出现多处、并发写冲突）
- stale：expected_version / expected_sha 不一致（先重读最新再改）
- forbidden：令牌权限不足（read < draft < publish）
- upstream_error：外部服务（AI 上游 / 支付平台）出错，看 upstream_message
- internal_error：引擎内部错误（可重试；持续失败看后台日志）

常见场景：
1. publish 被拦：先 check 读 copy_text，逐条修 error 再发布
2. old_string 找不到：page_get / theme_get 读最新内容后复制原文片段
3. 并发覆盖：改字段用 page_edit / theme_edit；整份写带 expected_version / base_sha
4. 预览 403：链接过期（1 小时）或签名无效，重新 preview 拿新链接
5. 域名冲突：domain_bind / create_site 报 conflict，先用 domain_check 查占用
6. MCP 无回应：检查 Authorization: Bearer 令牌权限与 /mcp 路径
`;

const DESIGN_SEG = `# 设计规范（主题 / 样式）

体检的设计类规则（全部 warn/info，不拦发布）：
- design_colors_many：style.css 颜色 > 12 种（先展开 var(--x)，Tailwind 产物跳过）
- design_fonts_many：字体族 > 3 种（sans-serif / monospace / system-ui 等通用族不算）
- design_font_not_loaded：font-family 写了字体名但没有 @font-face / link 加载
- design_contrast：同一规则里文字与背景对比度 < 3:1
- design_mobile：有 @media 但没有宽度断点（min-width / max-width / 范围写法）
- design_font_small：font-size < 12px
- css_unbalanced / js_syntax / jsonld_syntax

主题结构：
- layout.html 必须 {{@head}} {{@body}} {{@body_end}}，可选 {{@icon}} {{@hreflang}} {{@jsonld}} {{@meta}}
- 图标：brand_set 生成 favicon.ico / favicon-32.png / favicon-96.png / favicon.svg / apple-touch-icon / manifest 图标 / og.png
- PWA：settings.pwa=true → manifest.webmanifest + theme-color + apple-touch-icon
- 安全响应头：settings.security_headers = {"path":"*","headers":{"X-Content-Type-Options":"nosniff"}}
- 性能：页面响应带 ETag / 304；/_assets/ 与 img.<域名> 走 R2 长缓存
- 去特征：settings.stealth = off | normal | strict → 脚本目录、window.GF、data-zl-*、事件名按站 seed 换名
`;

export interface PromptTemplate { title: string; prompt: string }

/** P5: 按网站类型给建站/改站提示词（prompt_template 工具用） */
export function promptTemplates(type: string, kind: string): PromptTemplate[] {
  const t = (type || 'content').toLowerCase();
  const goal = kind === 'improve' ? '改进现有站点' : kind === 'seo' ? '提升搜索引擎排名' : '从零建站';
  const base: Record<string, { create: string; improve: string; seo: string }> = {
    game: {
      create: '你是一个小游戏站站长。用 create_site 建站后（内置默认新手主题，可直接改），先 theme_put 写游戏风格页面，首页 (/) 直接是游戏入口，配 H1 主关键词、玩法说明、FAQ（content.faq），用 play_game_put 挂游戏来源，加排行榜和分享按钮。',
      improve: '读取 get_site 与 check，优先修复 error；给首页加「玩法/控制/技巧/FAQ」内容块，把游戏加载失败的提示与重试写好，用 page_edit 局部改文案。',
      seo: '围绕主关键词做长尾页（/how-to-play、/tricks），设置 title 60 字符内、description 150 字符内，发布前 check 无 error，申请 IndexNow。',
    },
    tool: {
      create: '你是一个在线工具站站长。首页聚焦工具本身（输入→输出→复制/下载），配一句话说明和使用步骤，content.faq 输出 FAQ，JSON-LD 用 tool_jsonld；工具逻辑放 script.js 或页面内联。',
      improve: '检查工具是否移动端可用、状态清晰；补常见问题与示例；page_edit 优化标题描述。',
      seo: '生成工具长尾页（/xxx-vs-yyy、/how-to-xxx），加结构化数据与内部链接，sitemap 全量提交。',
    },
    ai: {
      create: '你是一个 AI 工具站站长。先 ai_tool_set 定义工具字段/模型/积分价格/免费次数，再写首页与定价页（settings.products / plans），用 GF.ai.run / GF.pay.buy 前端调用；法务页（隐私/条款）必建。',
      improve: '检查定价、积分、登录流程；补 token 计费说明、失败退款提示、示例输出。',
      seo: '为每个 AI 功能做一个落地页（/ai/xxx-generator），标题带动作词，加 FAQPage 与 HowTo 结构化数据。',
    },
    multilingual: {
      create: '你是多语言站长。用 lang_put 配默认语言与其它语言（子目录/子域名/独立域名），每页 page_upsert 带 content.lang；hreflang 与 sitemap 由引擎生成。先做默认语言首页，再逐语言复制改写。',
      improve: '核对语言切换链接与 hreflang，检查非规范大小写 301；补翻译文案与本地化关键词。',
      seo: '每种语言分别做关键词调研与标题描述，确认 sitemap 语言互指与 x-default 正确。',
    },
    migrate: {
      create: '你是负责老站迁移的助手。先 migration_assess 逐项问卷评估，可行则 create_site(type="migrate")，按原 URL 结构重建页面，配置 settings.redirects 与 gone_paths，redirect_check 校验无循环/死链后 publish。',
      improve: '对比老站与新站 URL，补 301 映射，保留原 canonical；修复 redirect_check 报的问题。',
      seo: '优先保证老 URL 301 到新 URL、sitemap 只列新规范 URL、IndexNow 推送变更。',
    },
    content: {
      create: '你是内容站站长。首页是目录型（推荐结构+最新文章），文章页 kind="post" 带 content.published 与 tags/category，更新 RSS（settings.rss=true）与 llms.txt。',
      improve: '用 page_edit 优化旧文章标题描述、补内链、修正错别字；新增文章用 page_upsert。',
      seo: '按 content.canonical 与重复标题体检，做主题聚合页与 FAQ，内链指向高价值页。',
    },
  };
  const pack = base[t] ?? base.content;
  const prompt = kind === 'improve' ? pack.improve : kind === 'seo' ? pack.seo : pack.create;
  return [
    { title: `${goal}（${t}）`, prompt },
    { title: '发布前检查', prompt: '跑一遍 check，确认 error=0（copy_text 逐条修），再 publish；发布后用 preview 检查首页移动端效果。' },
  ];
}

/** 必须在 SEO_SEG / ERRORS_SEG / DESIGN_SEG 声明之后构造（TDZ 安全） */
export const GUIDE_SEGMENTS: GuideSegment[] = [
  ...GUIDE_SEGMENTS_RAW,
  { name: 'seo', title: 'SEO 规则', preview: 'sitemap/robots/llms/ads.txt/IndexNow/verify_files/多语言 hreflang/.md 镜像', content: SEO_SEG },
  { name: 'errors', title: '常见错误', preview: '错误码表、失败排查、并发与权限', content: ERRORS_SEG },
  { name: 'design', title: '设计规范', preview: '配色/字体/对比度/断点/安全响应头/stealth 去特征', content: DESIGN_SEG },
];
