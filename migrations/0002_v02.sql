-- open-gefeisites v0.2 起：v0.1 之后的全部增量表（只加表 / 加列，不改已有列；旧库可重复执行）

-- ============ P1 ============
CREATE TABLE IF NOT EXISTS indexnow_queue (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  url TEXT NOT NULL,
  host TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',  -- pending / sent / failed / throttled
  attempts INTEGER NOT NULL DEFAULT 0,
  engines TEXT NOT NULL DEFAULT '{}',      -- {"bing":"202",...}
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (site_id, url, host)
);
CREATE INDEX IF NOT EXISTS idx_indexnow_site ON indexnow_queue(site_id);

CREATE TABLE IF NOT EXISTS site_assets (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  path TEXT NOT NULL,
  key TEXT NOT NULL,
  sha TEXT NOT NULL DEFAULT '',
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  bytes INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}',        -- {width,height}
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (site_id, path)
);

-- ============ P2 ============
-- 增量检查 / 增量发布用的线上页面指纹（changes 表）
CREATE TABLE IF NOT EXISTS page_fp (
  site_id TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  event TEXT NOT NULL DEFAULT 'created',  -- created / modified / restored
  is_id INTEGER NOT NULL DEFAULT 0,       -- 1 = 会进 sitemap 的线上页
  PRIMARY KEY (site_id, path)
);

-- 参数/值对比不了还是索引
CREATE TABLE IF NOT EXISTS page_fp_log (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  path TEXT NOT NULL,
  fp TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- ============ P4 多语言 ============
CREATE TABLE IF NOT EXISTS lang_codes (
  site_id TEXT NOT NULL,
  code TEXT NOT NULL,
  PRIMARY KEY (site_id, code)
);
CREATE TABLE IF NOT EXISTS lang_paths (
  site_id TEXT NOT NULL,
  code TEXT NOT NULL,
  path TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'subdir',    -- subdir / subdomain / domain
  name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (site_id, code)
);

-- ============ P5 通知 / 待确认 / 协作锁 ============
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,                   -- change_domain / save_secret / delete_site / member_delete ...
  detail TEXT NOT NULL DEFAULT '{}',
  actor TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending', -- pending / confirmed / rejected / expired
  result TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_confirmations_status ON confirmations(status);

CREATE TABLE IF NOT EXISTS locks (
  site_id TEXT NOT NULL,
  resource TEXT NOT NULL,                 -- page:<path> / theme:<path>
  holder TEXT NOT NULL DEFAULT '',
  matched TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  PRIMARY KEY (site_id, resource)
);

CREATE TABLE IF NOT EXISTS notify_log (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL,
  event TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

-- ============ P6 会员 / 积分 / 订单 / 订阅 / AI 工具 ============
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL DEFAULT '',
  google_sub TEXT NOT NULL DEFAULT '',
  email_verified INTEGER NOT NULL DEFAULT 0,
  visitor_id TEXT NOT NULL DEFAULT '',
  banned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  login_at TEXT NOT NULL DEFAULT '',
  deleted_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_members_site_email ON members(site_id, email);

CREATE TABLE IF NOT EXISTS member_sessions (
  token TEXT PRIMARY KEY,                 -- sha256
  site_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  site_id TEXT NOT NULL,
  key TEXT NOT NULL,
  role TEXT NOT NULL,                     -- product(积分包) / plan(订阅)
  name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'usd',
  credits INTEGER NOT NULL DEFAULT 0,
  period TEXT NOT NULL DEFAULT '',        -- one_time / week / month / year
  expire_days INTEGER NOT NULL DEFAULT 0,
  grants TEXT NOT NULL DEFAULT '[]',      -- 权益
  guest INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  provider_price_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (site_id, key)
);

CREATE TABLE IF NOT EXISTS credit_ledger (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  delta INTEGER NOT NULL,
  kind TEXT NOT NULL,                     -- free / pack / plan / spend / refund / expire / checkin / daily / clawback
  ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credit_ledger_member ON credit_ledger(site_id, member_id);

CREATE TABLE IF NOT EXISTS checkin_days (
  site_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  day TEXT NOT NULL,                      -- YYYY-MM-DD (UTC)
  streak INTEGER NOT NULL DEFAULT 1,
  credits INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (site_id, member_id, day)
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  member_id TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'pack',      -- pack / plan
  key TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',      -- stripe / paypal / custom / manual
  provider_order_id TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'usd',
  credits_given INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', -- pending / paid / failed / canceled / refunded / chargedback / expired
  test INTEGER NOT NULL DEFAULT 0,
  refunded_cents INTEGER NOT NULL DEFAULT 0,
  paid_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_site_status ON orders(site_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_provider ON orders(site_id, provider, provider_order_id);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  plan_key TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  provider_sub_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',  -- active / canceling / canceled / past_due
  current_period_end TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_tools (
  site_id TEXT NOT NULL,
  key TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL DEFAULT '{}',      -- fields / fixed / model / service / cost ...
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, key)
);

CREATE TABLE IF NOT EXISTS ai_jobs (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  member_id TEXT NOT NULL DEFAULT '',
  visitor_id TEXT NOT NULL DEFAULT '',
  tool_key TEXT NOT NULL,
  variant TEXT NOT NULL DEFAULT '',
  inputs TEXT NOT NULL DEFAULT '{}',
  outputs TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'queued',  -- queued / running / succeeded / failed
  error_code TEXT NOT NULL DEFAULT '',
  error_reason TEXT NOT NULL DEFAULT '',
  credits_cost INTEGER NOT NULL DEFAULT 0,
  job_token TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_site_member ON ai_jobs(site_id, member_id);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_token ON ai_jobs(job_token);

-- ============ P7 增长 ============
CREATE TABLE IF NOT EXISTS stats_daily (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  metric TEXT NOT NULL,                   -- pageview / event / visitor
  value INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day, metric)
);

CREATE TABLE IF NOT EXISTS experiments (
  site_id TEXT NOT NULL,
  key TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL DEFAULT 'purchase',  -- share / click / purchase / ...
  metric TEXT NOT NULL DEFAULT 'conversion',
  variants TEXT NOT NULL DEFAULT '["A","B"]',
  min_exposures INTEGER NOT NULL DEFAULT 50,
  status TEXT NOT NULL DEFAULT 'running', -- running / ended
  split TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, key)
);

CREATE TABLE IF NOT EXISTS experiment_exposures (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  key TEXT NOT NULL,
  variant TEXT NOT NULL,
  visitor_id TEXT NOT NULL DEFAULT '',
  converted INTEGER NOT NULL DEFAULT 0,
  revenue_cents INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exposures_exp ON experiment_exposures(site_id, key, variant);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT 'daily',
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL DEFAULT '',
  auth TEXT NOT NULL DEFAULT '',
  tz_offset INTEGER NOT NULL DEFAULT 0,   -- 分钟（UTC+8 = 480）
  last_ok_at TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',  -- active / gone
  created_at TEXT NOT NULL,
  UNIQUE (site_id, endpoint, topic)
);

CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  hour INTEGER NOT NULL DEFAULT 9,
  minute INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '/',
  channel TEXT NOT NULL DEFAULT 'push',   -- push / newsletter
  active INTEGER NOT NULL DEFAULT 1,
  last_run_day TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS newsletter_subs (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  email TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT 'daily',
  status TEXT NOT NULL DEFAULT 'pending', -- pending / confirmed / unsubscribed
  confirm_token TEXT NOT NULL DEFAULT '',
  unsub_token TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  confirmed_at TEXT NOT NULL DEFAULT '',
  unsubscribed_at TEXT NOT NULL DEFAULT '',
  UNIQUE (site_id, email, topic)
);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  path TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'visible', -- visible / hidden / flagged / deleted
  like_count INTEGER NOT NULL DEFAULT 0,
  reply_to TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comments_site_path ON comments(site_id, path, status);

CREATE TABLE IF NOT EXISTS share_records (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '/',
  channel TEXT NOT NULL DEFAULT '',
  visitor_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

-- ============ P8 运营 ============
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  page TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',    -- open / replied / closed
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ticket_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'visitor',   -- visitor / owner
  body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS request_rules (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  rule TEXT NOT NULL,                     -- { field: ua|referer|origin|ip|path, op: contains|equals|prefix|cidr..., value }
  action TEXT NOT NULL DEFAULT '403',
  active INTEGER NOT NULL DEFAULT 1,
  hits INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ============ P9 域名 / 迁移 ============
CREATE TABLE IF NOT EXISTS site_domains (
  site_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'main',      -- main / other / lang / old
  status TEXT NOT NULL DEFAULT 'bound',
  created_at TEXT NOT NULL,
  PRIMARY KEY (site_id, domain)
);
CREATE TABLE IF NOT EXISTS migrations (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '{}',      -- { url, answers }
  result TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ============ P10 规模 ============
CREATE TABLE IF NOT EXISTS site_store_state (
  site_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  shards INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS site_store_shards (
  site_id TEXT NOT NULL,
  shard INTEGER NOT NULL,
  rows INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, shard)
);

-- ============ P11 stealth ============
CREATE TABLE IF NOT EXISTS stealth_map (
  site_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'off',
  aliases TEXT NOT NULL DEFAULT '{}',
  old_aliases TEXT NOT NULL DEFAULT '[]',
  seed TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- ============ P12 游戏玩家服务 / 多引擎 ============
CREATE TABLE IF NOT EXISTS games (
  site_id TEXT NOT NULL,
  key TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  sources TEXT NOT NULL DEFAULT '[]',
  meta TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, key)
);
CREATE TABLE IF NOT EXISTS game_sources (
  site_id TEXT NOT NULL,
  game TEXT NOT NULL,
  sources TEXT NOT NULL DEFAULT '[]',
  meta TEXT NOT NULL DEFAULT '{}',
  board TEXT NOT NULL DEFAULT '{}',
  records TEXT NOT NULL DEFAULT '[]',
  playable INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, game)
);
CREATE TABLE IF NOT EXISTS game_scores (
  site_id TEXT NOT NULL,
  game TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'all',
  visitor_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  score INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, game, scope, visitor_id)
);
CREATE TABLE IF NOT EXISTS game_saves (
  site_id TEXT NOT NULL,
  game TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, game, visitor_id)
);
CREATE TABLE IF NOT EXISTS game_records (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  game TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  owner_key TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS engines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  token TEXT NOT NULL DEFAULT '',
  permission TEXT NOT NULL DEFAULT 'publish',
  created_at TEXT NOT NULL
);
