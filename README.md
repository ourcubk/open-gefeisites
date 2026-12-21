# open-gefeisites

> 项目官网：https://www.opengefeisites.com/ ｜ 源码仓库：https://github.com/ourcubk/open-gefeisites/

> 版本状态：v0.2（完成 [docs/roadmap.md](docs/roadmap.md) 的 **P1–P12**；P6 仅实现 Stripe/PayPal/`custom` 收款适配的**协议面与幂等回调逻辑**，前端 SDK 走 `window.GF`；生态类依赖仍为可插拔适配器）。

一个 Cloudflare Workers 上的 AI 建站引擎（开源实现）。一个 Worker 承载多个站点：MCP 工具供 AI 客户端调用，运营者用同一 Worker 内的后台管理站点；站点按 Host 路由访问。

> 说明：本项目基于 gefeisites 公开信息进行分析与独立实现。

## 特性

- **一个 Worker 多站**：按 `Host` 路由；站点 = 主题文件（`layout.html` / `partials/*.html` / `style.css` / `script.js`）+ 页面（`body` + `content` JSON）+ 设置
- **模板引擎**：`{{ expr | filter }}`、`{{{ }}}` 不转义、`{{@fragment}}`（内置 `head`/`meta`/`jsonld`/`icon`/`body`/`body_end`/`hreflang`/`languages` + `partials/*`）、`{{#each}}`/`{{#if}}`/`{{else}}`/`{{#with}}`；保存时即校验模板语法，错误带行号拒收
- **渲染管线**：自动 head/meta/canonical/og/twitter/JSON-LD（含 FAQ、tool_jsonld）与内置产物 `robots.txt` / `sitemap.xml` / `llms.txt` / `llms-full.txt` / `rss.xml` / `ads.txt` / `manifest.webmanifest` / `verify_files`；每页 `.md` 镜像（`/about.md`、`?format=md`、`Accept: text/markdown`）；重定向与 410 Gone；ETag/304 与缓存头；安全响应头
- **体检 check**：error / warn / info 三级，每条带 `where` / `why` / `how` 与聚合 `copy_text`；问题落库 `issues` 表，发布前阻断 error；覆盖 SEO/设计/一致性 40+ 条规则（含 AI 爬虫放行、字体、对比度、断点、canonical、stealth 检查）
- **发布 / 版本 / 回滚**：快照存 D1，超过 200KB 自动分块存 KV（单块 < 25MB 校验）；版本号递增且并发安全（UNIQUE 冲突重试）；内容不变时**幂等返回当前版本**；回滚 = 用旧快照生成新版本；回收站 30 天；发布后自动推 IndexNow（开关）
- **预览**：签名 URL（1 小时有效），沙箱路径 `/__preview/<siteId>/...`
- **MCP 服务端**：`/mcp`（JSON-RPC：`initialize` / `ping` / `tools/list` / `tools/call`）+ `/mcp/api/tools`、`/mcp/api/tools/:name`（Bearer 令牌）；**76 个工具**，权限分级 `read` < `draft` < `publish`
- **多语言**：子目录 / 子域名 / 独立域名三种形态，`lang_put` 配置，hreflang（只写真实存在的语言 + x-default）、sitemap 互指、语言切换 `page.languages`；语言前缀大小写敏感（非规范 301）
- **品牌素材**：`brand_set` 生成 favicon.ico / favicon-32.png / favicon-96.png / favicon.svg / apple-touch-icon / manifest 图标 / og.png；素材走 R2（`/_assets/`、`img.<域名>` 图片桶、`asset_upload_url` 一次性上传）
- **增长**：内置自托管统计（同源 `/_gf/stats.js`）、A/B 实验（稳定分组、`min_exposures`、自动倒量）、PWA、浏览器推送、邮件订阅、评论/点赞/分享
- **商业**：会员/积分/签到/积分包/订阅/订单（幂等回调、退款按比例收回积分、测试单不计收入）；AI 工具框架（字段校验、扣分/失败退分、并发名额、上游错误码）；`window.GF` 前端 SDK（`me` / `pay.buy` / `checkin` / `orders` / `credits` / `ai.run` / `comment` / `share` / `newsletter` / `geo` / `deleteAccount`）
- **运营**：8 渠道通知（飞书/钉钉/企微/Slack/Discord/Telegram/Bark/Webhook，按渠道语义判成功）、待确认队列、协作锁（if-match）、工单/收件箱、周报、请求拦截规则、域名绑定与迁移评估、stealth 名称映射层、游戏玩家服务（排行榜/存档）、多引擎
- **后台**：Hono JSX 服务端渲染（无前端构建链）：站点列表、页面、主题文件编辑、设置、体检结果、待办、发布历史、预览、回收站、令牌、引导文档、待确认、订单、工单

## 快速开始

```bash
npm install

# 1. 创建资源配置（首次）：把输出的 id 填进 .env（参考 .env.example）
npx wrangler d1 create open-gefeisites
npx wrangler kv namespace create KV
npx wrangler r2 bucket create open-gefeisites-assets

# 2. 准备环境变量：复制 .env.example 为 .env，填写 ADMIN_PASSWORD 与资源 ID
cp .env.example .env

# 3. 初始化 D1 表结构
npx wrangler d1 execute open-gefeisites --remote --file=./migrations/0001_init.sql

# 4. 本地开发（自动读取 .env）
npm run db:local
npm run dev

# 5. 部署（校验 ADMIN_PASSWORD 与资源 ID，并同步运行参数到 Worker secrets）
npm run deploy
```

### 环境变量（.env）

运行参数与资源 ID 都放在 `.env`（已被 git 忽略，勿提交），参数清单见 `.env.example`：

| 变量 | 说明 |
| --- | --- |
| `ADMIN_PASSWORD` | **必填**。后台登录密码 + 预览签名密钥；未设置时 `npm run deploy` 直接失败，Worker 后台与预览也会拒绝服务（不再有默认密码） |
| `D1_DATABASE_ID` | **必填（部署时）**。D1 数据库 ID，用于 `npm run deploy` 渲染 [wrangler.toml](wrangler.toml) 占位符 |
| `KV_NAMESPACE_ID` | **必填（部署时）**。KV 命名空间 ID，同上 |
| `ADMIN_PATH` | 后台路径前缀，默认 `/admin`（可改名） |
| `PREVIEW_ORIGIN` | 预览独立源，留空用当前 origin + `/__preview` |
| `DEFAULT_DOMAIN` | 默认主域名（workers.dev 或自定义域） |
| `ENGINE_VERSION` | 引擎版本（`get_guide` 开头会写明） |
| `ENGINE_NAME_CHECK` | 引擎名体检开关，默认 `true` |
| `ALLOW_DEV_TOKEN` | 仅本地/测试：`true` 时可用 `Authorization: Bearer dev-token`（publish 权限）；部署脚本不会上传 |

`wrangler.toml` 中的资源 ID 是占位符（`__D1_DATABASE_ID__` / `__KV_NAMESPACE_ID__`）：本地 `npm run dev` 与测试直接用占位符走 miniflare；`npm run deploy` 会用 `.env` 里的真实 ID 临时渲染配置并部署。

### 绑定

| 绑定 | 说明 |
| --- | --- |
| `DB` (D1) | 元数据：sites / pages / theme_files / versions / issues / tokens / trash / audit_log |
| `KV` | 大站版本快照分块（单块 512KB，key `snap:<siteId>:v<N>:<i>`） |
| `R2` | 素材存储（v0.1 预留绑定） |

## 接入 MCP 客户端（Claude Code / Codex / Cursor 等）

1. 首次启动（空库）会自动生成一个 `bootstrap-admin` 令牌（明文只打印一次在 Worker 日志；也可在后台「令牌」页创建新令牌）。
2. 客户端配置：

```json
{
  "mcpServers": {
    "open-gefeisites": {
      "type": "http",
      "url": "https://<你的-worker>/mcp",
      "headers": { "Authorization": "Bearer ogf_xxxxxxxxxxxx" }
    }
  }
}
```

工具清单（76 个）：

- 站点：`create_site` `list_sites` `get_site` `update_site`
- 主题：`theme_get` `theme_put` `theme_edit`
- 页面：`page_get` `page_list` `page_upsert` `page_edit` `page_delete`
- 体检：`check` `issue_list` `issue_update`
- 发布：`publish` `list_versions` `rollback` `preview`
- 素材：`asset_put` `asset_list` `asset_delete` `asset_upload_url`
- 重定向：`redirect_list` `redirect_put` `redirect_delete` `redirect_check`
- 引导：`get_guide` `prompt_template`
- SEO：`indexnow_submit` `verify_files` `ads_txt_put` `brand_set` `media_sync`
- 多语言：`lang_put` `lang_list` `lang_delete`
- 通知/协作：`notify_test` `owner_confirm_status`
- 会员/收款：`member_list` `member_delete` `orders_list` `orders_reconcile` `order_repair`
- AI 工具：`ai_tool_set` `ai_tool_get` `ai_run` `ai_jobs_list`
- 增长：`stats_report` `experiment_put` `experiment_list` `experiment_rebalance` `push_send` `remind_schedule` `newsletter_send` `share_record`
- 运营：`request_rules` `mail_domain_setup` `ticket_list` `ticket_reply` `ticket_close`
- 域名/迁移：`domain_check` `domain_bind` `other_domains` `other_domains_redirect` `migration_assess`
- 规模：`site_store_shards` `site_store_verify`
- 去特征：`stealth_put` `stealth_status`
- 游戏/多引擎：`play_game_put` `confirm_playable` `game_score_put` `game_save_put` `list_engines` `engine_put`

常用调用顺序：`get_guide` → `create_site` → `theme_put` / `page_upsert` → `check` → `publish` → `preview`。

## 数据库迁移

除 `migrations/0001_init.sql` 外，v0.2 新增 `migrations/0002_v02.sql`（P1–P12 的全部增量表：`indexnow_queue`、`site_assets`、`confirmations`、`locks`、`members`、`credit_ledger`、`orders`、`subscriptions`、`ai_tools`、`ai_jobs`、`stats_daily`、`experiments`、`push_subscriptions`、`newsletter_subs`、`comments`、`share_records`、`tickets`、`request_rules`、`site_domains`、`migrations`、`site_store_shards`、`stealth_map`、`game_sources`、`game_scores`、`game_saves`、`game_records`、`engines` 等）。旧库可重复执行：

```bash
npx wrangler d1 execute open-gefeisites --remote --file=./migrations/0002_v02.sql
```

## 定时任务

部署配置里可启用 `[triggers] crons = ["0 * * * *"]`；Worker 导出 `scheduled()` 每小时跑：

- 实验自动倒量（`rebalanceExperiments`）
- IndexNow 队列重推（`runIndexNow`，仅 `settings.indexnow=true` 的站）
- UTC 01:00 额外：巡检（`runPatrolCron`：游戏源可用性）与周报（`runWeeklyReportCron`）

## 自托管本地预览（可选）

`docker compose up` 用 `wrangler dev --local`（miniflare 本地 D1/KV/R2）起一个预览 Worker，用于本地开发与验收；核心运行模型仍是 Cloudflare Workers。

## 后台

访问 `https://<你的-worker>/admin`，用 `.env` 中的 `ADMIN_PASSWORD` 登录（未设置时后台与预览直接返回 503；测试注入的 `test-password` 仅限测试）。页面包括：

- 站点列表 / 新建站点
- 站点详情：页面、主题文件、设置、体检、待办、发布历史（含回滚）、预览链接
- 待确认（敏感操作集中确认）、订单（含测试单标记与收入合计）、工单
- 回收站（30 天内可恢复）、令牌管理、建站指南

## 站点访问

- 线上：`https://<站点域名>/`（站点需先 `publish`，未发布返回 404）
- 预览：`https://<worker>/__preview/<siteId>/<path>?exp=<ts>&sig=<sig>`（`preview` 工具返回完整 URL，1 小时过期）
- 主题资源：`/_theme/style.css`、`/_theme/script.js`
- 内置文件：`/robots.txt` `/sitemap.xml` `/llms.txt` `/llms-full.txt` `/rss.xml` `/ads.txt` `/manifest.webmanifest`、verify_files、图标（favicon.ico 等）、每页 `.md` 镜像
- 前端 SDK（同源）：`/_gf/sdk.js`（`window.GF`）、`/_gf/stats.js`（自托管统计）、`/_gf/*` API（登记 / 支付 / 积分 / AI / 评论 / 分享 / 订阅 / 工单）
- 素材：`/_assets/...`（R2 直出）、`/_assets/upload`（一次性上传）、`img.<域名>` 图片桶

## 测试与校验

```bash
npm test          # vitest + @cloudflare/vitest-pool-workers（miniflare 环境）
npm run typecheck # tsc --noEmit
npm run dry-run   # wrangler deploy --dry-run 打包验证
```

测试覆盖：MCP 协议与权限、建站主干链路、体检阻断与待办闭环、JSON-LD/FAQ、1200 页大站 KV 分块、内置产物与设置、partial 缺失、素材、page_edit 乐观锁与局部替换、theme_edit、版本回滚、回收站、重定向、预览签名与过期、内部 API、SELF 全入口（后台登录 + 站点访问）；**新增 `test/roadmap-v02.test.ts` 覆盖 P1–P12 全部验收场景，`test/guard.test.ts` 覆盖文档与契约守卫（settings 键 / window.GF 接口 / 工具 schema 无重复 enum / 工具名长度）**。

## 目录结构

```
src/
  index.ts          Worker 入口：/mcp、/admin、/__preview、站点 Host 路由、scheduled()
  runtime.ts        站点运行时：已发布版本、内置文件、重定向/410、主题资源、预览、前端 SDK/API、图片桶、stealth
  render/
    template.ts     模板引擎
    context.ts      renderPage / 上下文 / head / JSON-LD / hreflang
    builtin.ts      robots / sitemap（含语言）/ llms / llms-full / rss / verify_files
  check.ts          体检引擎（40+ 规则 + 待办同步 + copy_text + stealth 检查）
  publish.ts        发布 / 快照 / 版本（幂等+并发）/ 回滚 / 回收站 / 预览签名 / redirect_check
  db.ts             数据访问层
  paths.ts          路径与工具函数（内置路径、shingle/Jaccard 相似度）
  mcp.ts            MCP JSON-RPC 与 /api/tools
  tools/
    index.ts        v0.1 基础工具（26）
    feat.ts         P1–P12 新增工具（50）
  feat/
    seo.ts          IndexNow / ads.txt / 404·gone / .md 镜像 / verify_files / AI 爬虫 / 图标链接
    brand.ts        brand_set（PNG/ICO 生成 + 全套图标/分享图）
    lang.ts         多语言前缀 / 大小写 301 / 语言域名 / hreflang
    notify.ts       8 渠道通知 + 待确认队列 + 协作锁
    commerce.ts     会员 / 积分 / 签到 / 订单 / 退款 / AI 工具框架
    growth.ts       统计 / A/B 实验 / PWA / 推送 / 邮件订阅 / 评论·点赞·分享
    ops.ts          工单 / 周报 / 请求规则 / 巡检 / 邮件域名 / 域名·迁移 / 分片存储 / 游戏玩家服务
    stealth.ts      stealth 名称映射层（每站别名）
  admin.tsx         后台（Hono JSX 服务端渲染）
  guide.ts          get_guide 分段指南（10 段）+ prompt_template 模板
  tokens.ts         令牌
  types.ts          类型与常量
migrations/0001_init.sql
test/               vitest 测试
scripts/
  deploy.mjs        部署入口：校验 ADMIN_PASSWORD、渲染资源 ID、同步 secrets
```

## 数据模型

见 `migrations/0001_init.sql`：`sites`、`pages`（软删除 + 版本号乐观锁）、`theme_files`、`versions`（快照，`drive = d1 | kv`）、`published_pages`、`published_meta`（内置产物/重定向/gone）、`issues`、`tokens`、`trash`、`audit_log`。

v0.2 增量见 `migrations/0002_v02.sql`（见上文「数据库迁移」）。

## v0.2 范围

- 已完成 P1–P12（对照 [docs/roadmap.md](docs/roadmap.md)）：
  - P1 SEO 与 AI 搜索（IndexNow、ads.txt、自定义 404/gone、每页 .md 镜像、verify_files、ai_crawlers、@icon）
  - P2 体检 40+ 规则、相似度（文案 + 色板）、增量发布/体检、发布幂等与并发、redirect_check、守卫测试
  - P3 brand_set 图标全家桶 + R2 素材（/_assets/、img.<域名>、asset_upload_url、类型/大小校验）
  - P4 多语言（子目录/子域名/独立域名、hreflang、语言 sitemap、大小写 301）
  - P5 通知 8 渠道、待确认队列、协作锁 if-match、后台待确认/订单/工单页、get_guide 10 段、prompt_template
  - P6 会员/积分/签到/积分包/订阅/订单（幂等回调、退款收回积分、测试单不计收入）、AI 工具框架、custom 收款协议
  - P7 自托管统计、A/B 实验（倒量）、PWA、浏览器推送、邮件订阅、评论/点赞/分享
  - P8 工单/收件箱、周报、请求拦截规则、巡检、邮件域名引导
  - P9 域名绑定校验、other_domains 301、换域名、迁移评估
  - P10 快照单块上限校验、ETag/304、缓存头、安全响应头、site_store_shards / site_store_verify
  - P11 stealth 名称映射层（每站别名、window.GF / data-zl-* / 事件名 / 脚本目录）
  - P12 游戏玩家服务（play_game_put、嵌入检查、confirm_playable、排行榜、存档）、多引擎（list_engines / engine_put）、docker compose 本地预览
- 生态依赖（Web.Cafe / PVUV / PVEarn / Spaceship 等）保持可插拔适配器，默认不绑定；Stripe/PayPal 以协议面 + 幂等回调逻辑实现（测试用 mock fetch），其余收款渠道留接口。
