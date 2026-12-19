# open-gefeisites 差距盘点与分阶段落地计划

> 基线：`v0.1.0`（26 个 MCP 工具，覆盖建站主干闭环）
> 对照依据：gefeisites 公开信息
> 原则：基于公开信息独立实现**功能与契约**；gfeisites 依赖的生态产品（Web.Cafe / PVUV / PVEarn / SEO Agent / Spaceship）一律做成**可插拔适配器**，默认关闭或内置替代，不绑定。

---

## 0. 现状基线（v0.1 已有）

| 能力面 | 已有 |
|---|---|
| 运行时 | 单 Worker 多站，按 Host 路由；`/mcp` JSON-RPC + `/mcp/api/tools`；`/_theme/*` 静态资源；`/__preview/<siteId>/...` 签名预览 |
| 数据模型 | `sites / pages / theme_files / versions / published_pages / published_meta / issues / tokens / trash / audit_log` |
| 渲染 | `{{ expr \| filter }}`、`{{{ }}}`、`{{@head/meta/jsonld/icon/body/body_end}}`、partials、`{{#each}}/{{#if}}/{{else}}/{{#with}}`；过滤器 json/upper/lower/esc/url/length/strip_html/truncate/default/date/year；模板保存即校验 |
| SEO 产物 | sitemap.xml / robots.txt / llms.txt / llms-full.txt / rss.xml / manifest.webmanifest / verify_files；JSON-LD（含 FAQ）；`?format=md` 镜像 |
| 体检 | error/warn/info 三级，每条 where/why/how + 聚合 copy_text；issues 表同步（open→done）；发布前阻断 error |
| 发布 | 快照存 D1，>200KB 分块存 KV（512KB/块）；版本号递增；回滚 = 旧快照生成新版本；回收站 30 天；重定向校验 |
| 预览 | 签名 URL 1h；按真实 innerPath 校验 |
| 权限 | 令牌 `ogf_` 前缀 + sha256 存 D1；`read < draft < publish`；`annotations.readOnlyHint`；dev-token 旁路 |
| 后台 | Hono JSX 服务端渲染：站点/页面/主题/设置/体检/待办/发布历史/预览/回收站/令牌/引导 |
| 工具 | 26 个：create_site / list_sites / get_site / update_site / theme_get / theme_put / theme_edit / page_get / page_list / page_upsert / page_edit / page_delete / check / issue_list / issue_update / publish / list_versions / rollback / preview / asset_put / asset_list / asset_delete / redirect_list / redirect_put / redirect_delete / get_guide |

---

## 1. 差距总表与优先级

| # | 阶段 | 对标 gfeisites 模块 | 优先级 | 价值 |
|---|---|---|---|---|
| P1 | SEO 与 AI 搜索补齐 | seo() | 最高 | 建站闭环完整性，改动小 |
| P2 | 体检升级 + 增量发布 + 发布可靠性 | publish() / 体检 | 最高 | 质量与规模底线 |
| P3 | 品牌素材 + R2 素材存储 | brand_set / scale() | 高 | 上线必备（图标/分享图/图片桶） |
| P4 | 多语言 hreflang | seo() / 多语言 | 高 | 出海站核心卖点 |
| P5 | 通知 + 后台引导 + 协作锁 | run() / 后台 | 高 | 可运营，多 AI 不互踩 |
| P6 | 成员与收款 + AI 工具框架 | earn() | 中高 | 变现能力，工作量最大 |
| P7 | 增长：统计 / 实验 / PWA / 推送 / 订阅 | grow() | 中 | 拉新增长 |
| P8 | 商户运营：收件箱 / 工单 / 周报 / 请求规则 | run() | 中 | 日常运营 |
| P9 | 域名与老站迁移 | domain() | 中 | 站群与搬家 |
| P10 | 规模：增量体检查询 / DO 分片 / 缓存 | scale() | 中 | 千页大站不 1102 |
| P11 | 去引擎特征命中：stealth 名称映射层 | own() / 站群 | 中 | 站群差异化 |
| P12 | 游戏玩家服务 / 多引擎 / 自托管（可选） | scale() / 生态 | 低 | 差异化，按需 |

> 依赖顺序：P1 → P2 → P3 → P4 → P5 → P6 → P7 → P8 → P9 → P10 → P11 → P12
> 每个阶段可独立发布，工具增量向后兼容（不改已有 26 个工具的入参语义）。

---

## 2. 分阶段落地计划

### P1 · SEO 与 AI 搜索补齐（工作量 S）

**目标**：把 v0.1 的 SEO 产物补齐到 gfeisites 功能页描述的水平（缺 hreflang 的归 P4）。

**任务**
- [ ] IndexNow 推送：`indexnow_submit` 工具 + 发布后自动推送（队列存 KV，失败可重试；Bing/Yandex/Naver 共用 endpoint；settings 开关 `indexnow`）。
- [ ] `site.settings` 增加：`head_html`、`footer_html`、`not_found_description`、`rss`、`ads_txt`、`robots_extra`、`gone_paths`、`llms_txt_extra`、`pwa`。
- [ ] `ads.txt` 内置产物：支持直写或 301 到联盟托管 URL。
- [ ] 自定义 404：`not_found_description` → 生成带描述与返回首页的 404 页；`gone_paths` 返回 410。
- [ ] 每页 `.md` 镜像：已支持 `?format=md`，补 `path + '.md'` 的运行时路由别名。
- [ ] `verify_files` 工具（读取/写入站点根验证文件，用于 GSC/Bing 校验）。
- [ ] `ai_crawlers` 体检项：robots 未放行 GPTBot / ChatGPT-User / ClaudeBot 时给 warn。
- [ ] `{{@icon}}` 在 head 中直接输出 favicon + apple-touch-icon 链接（与 manifest 保持一致）。

**验收**
- 发布后 KV 中产生 indexnow 队列记录，`indexnow_submit` 可手动重推；重复提交幂等。
- 访问 `/ads.txt` 返回 200 或 301；`/不存在` 返回自定义 404；`gone_paths` 返回 410。
- `sitemap.xml` 不含草稿页、不含 `gone_paths`；`lastmod` 用 `content.modified` 优先于发布时刻。

**工具增量**：`indexnow_submit`、`verify_files`、`ads_txt_put`、`ai_crawlers`（4）

---

### P2 · 体检升级 + 增量发布 + 发布可靠性（工作量 M）

**目标**：对标 gfeisites 体检维度与发布鲁棒性，大站不超时、不撞版本号。

**任务**
- [ ] 体检规则补到 40+：`body_end` 缺失（必须改）、H1→H3 跳跃、canonical、图片 alt（建议）、颜色过多 / 对比度 / 字号 / 字体加载（设计类，解析 `style.css` + layout 内联样式）、JSON-LD 语法、引擎名字出现（`gefeisites` / `open-gefeisites` 原型词）、`robots` 合法、sitemap 可生成。
- [ ] 相似度对比升级：除文案 shingles/Jaccard 外，加样式色板相似度（提取主色集合比较）。
- [ ] 增量检查：`check(page_filter)` / 按 `site.updated_at` 增量；结果只更新变化页的 issues。
- [ ] 增量发布：`publish` 只序列化与上一版 diff 过的页面/主题；`versions.diff` 存 "改了什么"（首次 / 只加内页 / 改了 N 页 / 模板样式 / 设置）。
- [ ] 发布幂等与并发：版本号用 `INSERT ... ON CONFLICT` + 事务内取 `MAX(number)+1`；`publish` 重复调用返回同一版本而非新建；中断发布检测（`versions.status='publishing'` 超时自动标记 failed）。
- [ ] `page_delete` 支持 `redirect_to`（删页同时写 redirect），`redirect_check` 工具校验重定向链与内置 URL 不误报。
- [ ] 诊断日 #163/#164：D1 参数上限 100 → 所有 `IN`/批量查询分批 ≤ 90（当前 `queryInBatches` 已有，补审计）。
- [ ] 守卫测试：新增 `data-*`、`window.GF` 接口、settings 键必须同步写进 `get_guide` / 工具说明，否则 CI 失败。

**验收**
- 1200 页站：改 1 页后 `publish` 只 diff 1 页；增量 `check` 返回增量结果；耗时与 SQL 参数不触上限。
- 并发两次 `publish` 不产生同号版本；中途失败后重发布不重复计版本。
- 体检对 40+ 条规则有单测样本；每条规则至少 1 正 1 负用例。

**工具增量**：`redirect_check`（1），其余为已有工具增强

---

### P3 · 品牌素材 + R2 素材存储（工作量 M）

**目标**：上线必备的图标/分享图全家桶 + 图片桶直出。

**任务**
- [ ] `brand_set`：输入一个 SVG（或文字 + 品牌色），生成 favicon.ico / favicon-32.png / apple-touch-icon / manifest icons / og:image / twitter:image；存 R2 + 写 `sites.brand` JSON。
- [ ] `app-html` 头标签：`{{@icon}}` 读 brand 输出全套 `<link rel>`；`meta` 输出 og:image / twitter:card。
- [ ] R2 素材接入：`asset_put` / `asset_list` / `asset_delete` 真正读写 R2（去掉占位）；运行时 `/_assets/<key>` 读 R2 直出并带缓存头；`img.<domain>` 图片桶选项（按 Host 前缀路由）。
- [ ] `asset_upload_url`：生成预签名上传 URL（R2 multipart 或 Worker 代理）。
- [ ] 素材校验：content-type 白名单（图片/PDF/字体/JS/CSS），大小上限，超限报错说清。

**验收**
- `brand_set` 后首页 head 含全部 icon 链接且可访问；`/og.png` 200。
- `asset_put` 写 R2，站点页面引用 `/_assets/xxx.png` 200 且带 `cache-control`。
- 删除素材后线上 404；预览里旧版本仍可用。

**工具增量**：`brand_set`、`asset_upload_url`、`media_sync`（3）

---

### P4 · 多语言 hreflang（工作量 L）

**目标**：一个站支持子目录 / 子域名 / 独立域名三种语言形态。

**任务**
- [ ] `settings.languages`：`[{ code, mode: 'subdir'|'subdomain'|'domain', host?, default? }]`；语言前缀允许大小写（`/zh-Hant`、`/pt-BR`），非规范大小写 301。
- [ ] 路由解析：按 Host + path 前缀定位语言；默认语言在子目录时 `/` 永跳。
- [ ] 页面归属：`pages.lang`（空 = 默认语言）；`page_upsert` 接受 `lang`。
- [ ] hreflang：`{{@hreflang}}` 片段 + 自动 head 注入（只写该页真有的语言 + x-default）；sitemap 互指；语言切换 `page.languages`。
- [ ] `posts`/`pages` 列表按当前语言过滤；RSS/sitemap 分语言输出。
- [ ] 迁移站保留原语言路径大小写，访问大小写不一致 301 到规范。

**验收**
- 配置 `zh` 子目录后，`/zh` 可访问，`/` head 含 `hreflang="zh"` 与 `x-default`。
- `/zh-Hant` 精确匹配，`/zh-hant` 301 到 `/zh-Hant`。
- 每种语言独立 sitemap URL 集合，互不混入。

**工具增量**：`lang_put` / `lang_list` / `lang_delete`（3）

---

### P5 · 通知 + 后台引导 + 协作锁（工作量 M）

**目标**：可运营的后台与多人/多 AI 不互踩的编辑。

**任务**
- [ ] 通知适配器层：飞书 / 钉钉 / 企业微信 / Slack / Discord / Telegram / Bark / Webhook；`settings.notify[]`；事件类型可配（发布成功、体检阻断、新待办、收款、工单、周报）；测试消息按渠道语义判成功（不再把 200 当错误）。
- [ ] 待确认队列：AI 发起的敏感操作（改域名、存收款密钥、删站）进 `confirmations` 表，后台集中确认，确认一件自动跳下一件；MCP 工具 `owner_confirm_status`。
- [ ] 协作锁：`pages.version` / `theme_files.version` 乐观锁已有部分 → 统一为 `if-match` 语义；冲突返回 `conflict` 并给出当前版本与 diff；后台编辑同样校验。
- [ ] 后台补页：待办总览（按站折叠）、通知配置、升级提示（generator version）、MCP 客户端接入引导（Claude Code / Codex / Cursor / ChatGPT / Manus 分步）。
- [ ] `get_guide` 分段读（`section` 参数），章节补全到 10 段（快速开始/数据模型/模板语法/页面类型/SEO 规则/体检规则/发布回滚/常见错误/设计规范/工具速查）。
- [ ] `prompt_template`：按站点类型（游戏/工具/内容/AI/多语言/老站）给建站与改站提示词。

**验收**
- 渠道测试消息成功/失败判定正确；发布阻断时通知到达（mock fetch 断言）。
- 两个会话并发改同一页不同字段不覆盖；同字段返回 conflict。
- get_guide 按 section 返回子集；10 段齐全。

**工具增量**：`owner_confirm_status`、`prompt_template`、`notify_test`（3）

---

### P6 · 成员与收款 + AI 工具框架（工作量 XL）

**目标**：对标 earn()：会员、积分、订阅、收款、AI 工具。按「先通用协议，后具体渠道」拆分，避免一次铺太大。

**子阶段 6a 会员与积分**
- [ ] `members` 表：邮箱+密码（可选邮箱确认）、谷歌 OAuth（可插拔 provider）；`GF.me()` / `GF.login` 前端 SDK 最小面。
- [ ] 积分：`credit_ledger`、每日免费额度（`free_per_day` / `free_per_day_paid` / `free_block_countries`）、签到连续奖励、积分包（含 `expire_days`）、订阅套餐。
- [ ] 前端 SDK：`window.GF.me / pay.buy / checkin / orders / credits.spend / credits.unlocked / ai.run / ai.jobs / deleteAccount`；`data-zl-if-paid` / `data-zl-if-pending` 等 data 属性。
- [ ] GDPR：`GF.deleteAccount`、`member_delete`（MCP）。

**子阶段 6b 收款**
- [ ] Stripe（Checkout + Webhook 幂等键；退款按比例扣回积分；测试单不计收入、订阅按不含税口径）。
- [ ] PayPal + `custom` 自建收款协议（`docs/custom-pay.md`：地址、接口密钥、回调签名密钥）。
- [ ] 订单状态机、`orders_list`/`orders_reconcile`/`order_repair`；回调失败重放补发且不重复。
- [ ] 其余渠道（Dodo/Waffo/Subotiz/Creem）只留适配器接口。

**子阶段 6c AI 工具框架**
- [ ] `ai_tools` 定义（字段 JSON Schema、模型路由、积分价格、并发 `ai.concurrency`、每日免费/付费额度、国家限制）；`ai_tool_set`/`ai_tool_get`。
- [ ] `GF.ai.run` → `ai_jobs` 记录（含 `inputs`）、任务状态机、`ai_jobs_list`。
- [ ] 审核 `ai.moderation`：审前缩图（长边 >1536 或比例 >4:1）；可只审图不审文。
- [ ] 错误码区分 `upstream_error` / `bad_input`；空结果/取不到文件不扣分；扣分失败当场退分。
- [ ] 上传图保留 `ai_upload_keep_days`（1～3650，0=不删，默认 24h）；删任务时无人用的图一起删。
- [ ] AI Provider 适配器：OpenAI 兼容 + 自定义 HTTP；上游错误带上游原话与 request id。

**验收**（对应分析 §7 第 7～9、15 条）
- 重复 webhook 只加一次积分；退款按比例扣；测试单不计收入；`order_repair` 能补漏。
- 上游 500 → `upstream_error` 不扣分或回滚；审核前缩图通过；`ai_upload_keep_days=0` 不删。
- 并发 5 请求只建名额内任务；免费额度按国家停发；扣分写库失败自动退分。

**工具增量**：约 20～25 个（member_* / orders_* / ai_tool_* / credit_* / checkin_* …）

---

### P7 · 增长：统计 / 实验 / PWA / 推送 / 订阅（工作量 L）

**任务**
- [ ] 统计适配器 `analytics.inject(site)`；内置最小自托管统计（页面曝光 + 事件，D1 计数），保留 `stats_report` 同构工具；可选 Umami/Plausible/PVUV 适配器；会员身份与统计关联。
- [ ] A/B 实验：`experiments` + `experiment_exposures`；按曝光分组、自动倒量（`min_exposures`）、`metric: revenue`、测试访问不计入；`experiment_*` 工具。
- [ ] PWA：`settings.pwa` → manifest + 最小 SW + theme-color + apple-touch-icon；`data-zl-install`。
- [ ] 浏览器推送：每站 VAPID 密钥、`remind_schedule` 按时区、失效订阅清理、`data-zl-push`。
- [ ] 邮件订阅：邮件适配器（Resend/Postmark/Cloudflare Email，默认本地日志）；确认信 + 退订 + 退订可重订；导出/删除订阅者；`newsletter_send`。
- [ ] 互动：评论（关键词过滤、多次隐藏先审）、点赞、分享（`share_record`）、`data-zl-*` 属性。

**验收**
- 统计脚本注入且走站点自己域名代理（不出现第三方域名）。
- 实验分组稳定、倒量触发；推送失效订阅自动清理；退订后可重订且收到确认信。

**工具增量**：`stats_report`、`experiment_*`（3）、`push_send`、`remind_schedule`、`newsletter_send`、`share_record`（约 8）

---

### P8 · 商户运营：收件箱 / 工单 / 周报 / 请求规则（工作量 M）

**任务**
- [ ] 访客留言收件箱 + 工单：表单提交、后台列表、回复、关闭；通知到 P5 渠道。
- [ ] 周报：待办/体检/流量/订单摘要，定时生成（Cron Trigger）；`issue` 按站刷新 + 折叠记忆。
- [ ] `request_rules`：按 referrer / UA / 扩展 ID / IP 段拦截；后台配置；命中返回 403 并记录。
- [ ] 巡检：`cron` 定时跑体检 + 外链/游戏源可用性检查，结果进待办。
- [ ] `mail_domain_setup`：Resend 发送域名 DNS 记录引导与验证；`email_routing` 收信（只存）。

**验收**
- 工单提交 → 后台可见 → 通知到达；周报按 cron 生成且含待办/流量/订单块；拦截规则命中返回 403。

**工具增量**：`request_rules`、`mail_domain_setup`、`ticket_*`（约 5）

---

### P9 · 域名与老站迁移（工作量 M）

**任务**
- [ ] 域名适配器接口：`search / register / dns`；默认只做「手工 DNS 指引 + 验证」（`domain_check`）；Spaceship 适配器可选。
- [ ] `other_domains` / `other_domains_redirect`：多域名统一 301 到主域名；`www` 开关、尾斜杠开关。
- [ ] 换域名：老访客跟随（`domain_change` + 迁移期 301 映射）；绑定校验（域名被别站/回收站占用则拒）。
- [ ] 老站迁移：`migration_assess`（逐项问卷 + 抓取老站首页/列表/CSS）；`redirect_put` 批量导入；`gone_paths` 410；`redirect_check` 识别内置 URL 不误报；老服务器 CSS 下载地址由引擎抓取。

**验收**
- 绑定已被占用的域名显式报错；换域名后旧域名 301 到新域名路径一致；迁移评估输出可执行清单，逐项不重复问。

**工具增量**：`domain_search` / `domain_bind` / `domain_check` / `other_domains` / `other_domains_redirect` / `migration_assess`（约 6）

---

### P10 · 规模：增量体检查询 / DO 分片 / 缓存（工作量 L）

**任务**
- [ ] 校验层：发布前检查单块 < 25MB 并指出大头（哪些页/主题最大）。
- [ ] 后台列表分页；重活拆到 Queue/DO；CPU 预算配置；大站 `get_site` 不 1102（分页返回摘要）。
- [ ] 访客数据 `Durable Object`：`site_store` 对象 + `site_store_shards`（2～16）；读走 KV/缓存（榜单 top100、空榜 60s、配置 60s），对象只写；`site_store_verify` 核对。
- [ ] 访问级缓存头：页面 `cache-control` / `ETag` / 304；`/_assets/` R2 直出缓存。
- [ ] 安全响应头：`settings.security_headers` 注入（HSTS/CSP/X-Frame-Options 等）。

**验收**
- 1200 页站体检/发布/后台列表不超时；分片后每对象写入量下降；`site_store_verify` 报一致。

**工具增量**：`site_store_shards`、`site_store_verify`（2）

---

### P11 · 去引擎特征命中：stealth 名称映射层（工作量 L）

**目标**：对标「站和站查不出关联」，做成独立模块而非散落硬编码。

**任务**
- [ ] 运行时名称注册表（路径、cookie、localStorage 键、window 全局名、data 属性、事件名、请求头、robots 目录）→ 按站点 seed 生成别名映射。
- [ ] 渲染时替换：脚本/样式目录名、`window.GF` → 站点别名、`data-zl-*`、`data-release`、robots 目录组。
- [ ] 旧名过渡保留 3 天（`strict` 立即关）；升级未重新发布的站按线上版本自动重算映射。
- [ ] 体检：`stealth_outward_name`（主题里写死线上名）、`stealth_gf_name`（`var w = window` 等无法自动映射的写法）。
- [ ] `settings.stealth`：`off | normal | strict`；后台可见当前映射表。

**验收**（对应分析 §7 第 13 条）
- 开启后线上 HTML 无引擎统一路径/名字；`window.GF` 在脚本里被换成站点名；`GF.xxx` 源码照用生效；`stealth_gf_name` 能指出绕过写法；旧地址 3 天/严格立即关闭。

**工具增量**：`stealth_put` / `stealth_status`（2）

---

### P12 · 游戏玩家服务 / 多引擎 / 自托管（可选，低优先级）

**任务**
- [ ] `play_game_put`（多来源、嵌入检查、坏了自动换源、全屏退出 `data-zl-exit-fullscreen`）、`confirm_playable`。
- [ ] 排行榜（服务端回放校验）、存档（匿名→账号合并 `GFS.claim`）、选择统计、访客记录（主人钥匙）。
- [ ] 多引擎：主引擎管多个部署（`list_engines`、权限分级、敏感操作本地确认）。
- [ ] 自托管：`docker compose` 本地/预览模式（storage 接口抽象后），核心仍 Workers-first；PVEarn 类流量互换只做开放协议适配器，默认关。

**验收**
- 匿名存档登录后合并；榜单每人一行取最高；嵌入失败有提示；多引擎切换权限正确。

---

## 3. 排期依赖与里程碑

```
P1 ──▶ P2 ──▶ P3 ──▶ P4 ──▶ P5 ──▶ P6 ──▶ P7 ──▶ P8
                                  │
                                  └─▶ P9 ─▶ P10 ─▶ P11 ─▶ P12
```

| 里程碑 | 含阶段 | 工具数（累计约） | 备注 |
|---|---|---|---|
| M1 上线闭环 | P1～P3 | ~37 | 一个站可完整做到「有图标/分享图/图片桶 + IndexNow + 40 条体检 + 增量发布」 |
| M2 多语言与协作 | P4～P5 | ~46 | 多语言站 + 通知 + 协作 + 引导 |
| M3 变现与增长 | P6～P8 | ~80 | 会员/收款/AI 工具/统计/实验/订阅/运营 |
| M4 规模与差异化 | P9～P11 | ~100 | 域名迁移、DO 分片、stealth |
| M5 可选扩展 | P12 | ~115 | 游戏玩家服务、多引擎、自托管 |

> 目标：覆盖 gfeisites 公开 158 个工具的主干能力面（生态类适配器不计入工具数），并与 v0.2 / v0.3 / v0.4 边界一致。

---

## 4. 不做 / 只做适配器

| gfeisites 依赖 | 本仓库策略 |
|---|---|
| Web.Cafe（销售/连接/引擎列表） | 不做；引擎自带 `list_engines`（P12 可选） |
| SEO Agent（查词/审页） | 抽象为 issue provider：任意 MCP 客户端调 `issue_create` 走同一状态机 |
| PVUV（统计） | analytics adapter + 内置最小自托管统计（P7） |
| PVEarn（流量互换） | promo network adapter，默认关闭，协议开放（P12） |
| Spaceship（域名购买） | 域名注册商适配器（P9），默认手工 DNS 指引 + 验证 |
| Stripe/PayPal/Dodo/Waffo/Subotiz/Creem | 只实现 Stripe + PayPal + `custom` 协议（P6b），其余留接口 |
| Resend/Postmark/Cloudflare Email | 邮件适配器（P7），默认本地日志模式 |
| 通知 8 渠道 | 渠道适配器（P5），逐个实现成本低 |
| AI 上游（SeeAPI/Kie/Suno/中转） | OpenAI 兼容 + 自定义 HTTP provider（P6c） |

---

## 5. 验收场景来源

各阶段验收条目对应 15 组场景：
- P2 → 场景 1、2、3、5、6、10、14
- P3 → 场景 5、6
- P4 → 场景 6、15
- P5 → 场景 2、11
- P6 → 场景 7、8、9、15
- P7 → 场景 11、12
- P10 → 场景 5、14
- P11 → 场景 13

---

## 6. 固定工程规则（所有阶段适用）

1. 工具入参用 zod 校验，错误码统一 `bad_input / not_found / conflict / upstream_error / forbidden`；工具说明为中文并带 `annotations.readOnlyHint`。
2. D1 批量查询分批 ≤ 90（参数上限 100）。
3. 大值分块：KV 单值 25MB 上限，站点快照分块（已有 SNAPSHOT_INLINE_LIMIT=200KB，单块 512KB）。
4. 发布/扣分/回调必须幂等：可重复调用、失败可补偿。
5. 新增 settings 键、`data-zl-*`、`window.GF` 方法必须同步进 `get_guide` 或工具说明（守卫测试）。
6. 每个阶段补齐 vitest 用例后，`npm test` + `npx tsc --noEmit` + `wrangler deploy --dry-run` 全绿才允许进入下一阶段。
7. 不搬运闭源源码；只按公开行为契约重新实现。
