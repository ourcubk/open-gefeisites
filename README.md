# open-gefeisites

一个 Cloudflare Workers 上的 AI 建站引擎（开源实现）。一个 Worker 承载多个站点：MCP 工具供 AI 客户端调用，运营者用同一 Worker 内的后台管理站点；站点按 Host 路由访问。

> 说明：本项目基于 gefeisites 公开信息进行分析与独立实现。

## 特性

- **一个 Worker 多站**：按 `Host` 路由；站点 = 主题文件（`layout.html` / `partials/*.html` / `style.css` / `script.js`）+ 页面（`body` + `content` JSON）+ 设置
- **模板引擎**：`{{ expr | filter }}`、`{{{ }}}` 不转义、`{{@fragment}}`（内置 `head`/`meta`/`jsonld`/`icon`/`body`/`body_end` + `partials/*`）、`{{#each}}`/`{{#if}}`/`{{else}}`/`{{#with}}`；保存时即校验模板语法，错误带行号拒收
- **渲染管线**：自动 head/meta/canonical/JSON-LD（含 FAQ、tool_jsonld）与内置产物 `robots.txt` / `sitemap.xml` / `llms.txt` / `llms-full.txt` / `rss.xml` / `manifest.webmanifest` / `verify_files`；`?format=md` 镜像；重定向与 410 Gone
- **体检 check**：error / warn / info 三级，每条带 `where` / `why` / `how` 与聚合 `copy_text`；问题落库 `issues` 表，发布前阻断 error
- **发布 / 版本 / 回滚**：快照存 D1，超过 200KB 自动分块存 KV；版本号递增；回滚 = 用旧快照生成新版本；回收站 30 天
- **预览**：签名 URL（1 小时有效），沙箱路径 `/__preview/<siteId>/...`
- **MCP 服务端**：`/mcp`（JSON-RPC：`initialize` / `ping` / `tools/list` / `tools/call`）+ `/mcp/api/tools`、`/mcp/api/tools/:name`（Bearer 令牌）；26 个工具，权限分级 `read` < `draft` < `publish`
- **后台**：Hono JSX 服务端渲染（无前端构建链）：站点列表、页面、主题文件编辑、设置、体检结果、待办、发布历史、预览、回收站、令牌、引导文档

## 快速开始

```bash
npm install

# 1. 创建资源配置（首次）：把输出的 id 填进 wrangler.toml
npx wrangler d1 create open-gefeisites
npx wrangler kv namespace create KV
npx wrangler r2 bucket create open-gefeisites-assets

# 2. 初始化 D1 表结构
npx wrangler d1 execute open-gefeisites --remote --file=./migrations/0001_init.sql

# 3. 本地开发
npm run db:local
npm run dev

# 4. 部署
npx wrangler deploy
```

### wrangler.toml 关键项

| 绑定 / 变量 | 说明 |
| --- | --- |
| `DB` (D1) | 元数据：sites / pages / theme_files / versions / issues / tokens / trash / audit_log |
| `KV` | 大站版本快照分块（单块 512KB，key `snap:<siteId>:v<N>:<i>`） |
| `R2` | 素材存储（v0.1 预留绑定） |
| `ADMIN_PATH` | 后台路径前缀，默认 `/admin`（可改名） |
| `ADMIN_PASSWORD` | 后台登录密码 + 预览签名密钥（建议 `wrangler secret put ADMIN_PASSWORD`；未设置时开发默认 `open-gefeisites-dev-secret`） |
| `PREVIEW_ORIGIN` | 预览独立源，留空用当前 origin + `/__preview` |
| `ALLOW_DEV_TOKEN` | 仅本地/测试：`true` 时可用 `Authorization: Bearer dev-token`（publish 权限） |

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

工具清单（26 个）：

- 站点：`create_site` `list_sites` `get_site` `update_site`
- 主题：`theme_get` `theme_put` `theme_edit`
- 页面：`page_get` `page_list` `page_upsert` `page_edit` `page_delete`
- 体检：`check` `issue_list` `issue_update`
- 发布：`publish` `list_versions` `rollback` `preview`
- 素材：`asset_put` `asset_list` `asset_delete`
- 重定向：`redirect_list` `redirect_put` `redirect_delete`
- 引导：`get_guide`

常用调用顺序：`get_guide` → `create_site` → `theme_put` / `page_upsert` → `check` → `publish` → `preview`。

## 后台

访问 `https://<你的-worker>/admin`，用 `ADMIN_PASSWORD` 登录（测试/本地默认 `test-password` 仅限测试注入）。页面包括：

- 站点列表 / 新建站点
- 站点详情：页面、主题文件、设置、体检、待办、发布历史（含回滚）、预览链接
- 回收站（30 天内可恢复）、令牌管理、建站指南

## 站点访问

- 线上：`https://<站点域名>/`（站点需先 `publish`，未发布返回 404）
- 预览：`https://<worker>/__preview/<siteId>/<path>?exp=<ts>&sig=<sig>`（`preview` 工具返回完整 URL，1 小时过期）
- 主题资源：`/_theme/style.css`、`/_theme/script.js`
- 内置文件：`/robots.txt` `/sitemap.xml` `/llms.txt` `/llms-full.txt` `/rss.xml` `/manifest.webmanifest`

## 测试与校验

```bash
npm test          # vitest + @cloudflare/vitest-pool-workers（miniflare 环境）
npm run typecheck # tsc --noEmit
npm run dry-run   # wrangler deploy --dry-run 打包验证
```

测试覆盖：MCP 协议与权限、建站主干链路、体检阻断与待办闭环、JSON-LD/FAQ、1200 页大站 KV 分块、内置产物与设置、partial 缺失、素材、page_edit 乐观锁与局部替换、theme_edit、版本回滚、回收站、重定向、预览签名与过期、内部 API、SELF 全入口（后台登录 + 站点访问）。

## 目录结构

```
src/
  index.ts          Worker 入口：/mcp、/admin、/__preview、站点 Host 路由
  runtime.ts        站点运行时：已发布版本、内置文件、重定向/410、主题资源、预览
  render/
    template.ts     模板引擎
    context.ts      renderPage / 上下文 / head / JSON-LD
    builtin.ts      robots / sitemap / llms / llms-full / rss / verify_files
  check.ts          体检引擎（规则 + 待办同步 + copy_text）
  publish.ts        发布 / 快照 / 版本 / 回滚 / 回收站 / 预览签名
  db.ts             数据访问层
  paths.ts          路径与工具函数（内置路径、shingle/Jaccard 相似度）
  mcp.ts            MCP JSON-RPC 与 /api/tools
  tools/            MCP 工具定义与注册表
  admin.tsx         后台（Hono JSX 服务端渲染）
  guide.ts          get_guide 分段指南
  tokens.ts         令牌
  types.ts          类型与常量
migrations/0001_init.sql
test/               vitest 测试
```

## 数据模型

见 `migrations/0001_init.sql`：`sites`、`pages`（软删除 + 版本号乐观锁）、`theme_files`、`versions`（快照，`drive = d1 | kv`）、`published_pages`、`published_meta`（内置产物/重定向/gone）、`issues`、`tokens`、`trash`、`audit_log`。

## v0.1 范围

- 已实现：主干链路（数据模型 + 渲染管线 + check + publish/rollback + MCP + 最小后台）+ 测试
- 未实现（留待后续）：R2 素材存储接入、多语言路由、站点模板/克隆、域名绑定自动化、用户/多租户、更多体检规则
