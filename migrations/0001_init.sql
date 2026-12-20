-- open-gefeisites v0.1 初始表结构
-- 约定：DATETIME 字段存 ISO8601 字符串；布尔用 INTEGER 0/1；JSON 字段存 TEXT。
-- v0.2 增量表见 migrations/0002_v02.sql（只加表，可重复执行）。

CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL UNIQUE,          -- 主域名（不带协议，小写）
  name TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'content', -- game / tool / ai / content / multilingual / migrate
  lang TEXT NOT NULL DEFAULT 'en',
  status TEXT NOT NULL DEFAULT 'draft', -- draft / published / offline
  settings TEXT NOT NULL DEFAULT '{}',  -- 站点设置 JSON（head_html、rss、www、trailing_slash 等）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  path TEXT NOT NULL,                   -- "/" 或 "/about"
  kind TEXT NOT NULL DEFAULT 'page',    -- page / post / tool / game / legal
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',        -- 正文（HTML 或 Markdown，按 format）
  format TEXT NOT NULL DEFAULT 'html',  -- html / md
  content TEXT NOT NULL DEFAULT '{}',   -- 结构化 content JSON（faq / category / tags / published / modified / canonical / noindex...）
  status TEXT NOT NULL DEFAULT 'draft', -- draft / ready / offline
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  deleted_at TEXT,                      -- 软删（回收站 30 天）
  UNIQUE (site_id, path)
);

CREATE INDEX IF NOT EXISTS idx_pages_site ON pages(site_id);

CREATE TABLE IF NOT EXISTS theme_files (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  path TEXT NOT NULL,                   -- layout.html / partials/header.html / style.css / script.js
  content TEXT NOT NULL DEFAULT '',
  sha TEXT NOT NULL,                    -- 内容指纹（sha256 hex 前 16 位）
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  UNIQUE (site_id, path)
);

CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  drive TEXT NOT NULL DEFAULT '',       -- '' 或 'd1' / 'kv'
  snapshot TEXT,                        -- 小站直接存快照 JSON（大站存 KV 分块引用）
  chunk_count INTEGER NOT NULL DEFAULT 0,
  kv_key TEXT NOT NULL DEFAULT '',      -- KV 分块前缀
  byte_size INTEGER NOT NULL DEFAULT 0,
  pages_count INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',     -- 「改了什么」
  diff TEXT NOT NULL DEFAULT '{}',      -- 结构化 diff JSON
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  UNIQUE (site_id, number)
);

CREATE TABLE IF NOT EXISTS published_pages (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,   -- 0 表示下线/删除标记
  path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'page',
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL DEFAULT 'html',
  content TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT '',
  UNIQUE (site_id, path)
);

CREATE TABLE IF NOT EXISTS published_meta (
  site_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0,
  published_at TEXT NOT NULL DEFAULT '',
  builtin TEXT NOT NULL DEFAULT '{}',   -- 发布时生成的 robots.txt / sitemap.xml / llms.txt 等
  redirects TEXT NOT NULL DEFAULT '{}', -- { "/old": "/new" | {"status":301,"to":"..."} }
  gone TEXT NOT NULL DEFAULT '[]'       -- 410 路径列表
);

CREATE TABLE IF NOT EXISTS issues (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  rule TEXT NOT NULL,                   -- 规则名，如 title_missing
  level TEXT NOT NULL DEFAULT 'error',  -- error(必须改) / warn(建议) / info(提醒)
  path TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  "where" TEXT NOT NULL DEFAULT '',       -- 在哪
  why TEXT NOT NULL DEFAULT '',         -- 为什么
  how TEXT NOT NULL DEFAULT '',         -- 怎么改
  status TEXT NOT NULL DEFAULT 'open',  -- open / done / verified / dismissed
  fingerprint TEXT NOT NULL,            -- site_id + rule + path
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (site_id, fingerprint)
);

CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,            -- sha256(token)
  prefix TEXT NOT NULL,                 -- 前 8 位，便于辨认
  permission TEXT NOT NULL DEFAULT 'read', -- read / draft / publish
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS trash (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- site / page / theme_file
  ref_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '{}',   -- 删除前的完整数据
  deleted_by TEXT NOT NULL DEFAULT '',
  deleted_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trash_site ON trash(site_id);
CREATE INDEX IF NOT EXISTS idx_issues_site ON issues(site_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
