// D1 访问层：分批 IN 查询（D1 单条 SQL 最多 100 个绑定参数）
import type {
  AuditRow, Env, IssueRow, PageRow, SiteRow, ThemeFileRow, TokenRow, TrashRow, VersionRow,
} from './types';
import { nowIso, parseJson, uid } from './types';

const IN_BATCH = 90;

/** 把 ids 分批查询，避免超过 D1 参数上限 */
export async function queryInBatches<T>(
  db: D1Database,
  sqlPrefix: string,
  ids: string[],
  suffix = '',
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += IN_BATCH) {
    const chunk = ids.slice(i, i + IN_BATCH);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(',');
    const res = await db.prepare(`${sqlPrefix} IN (${placeholders})${suffix}`).bind(...chunk).all<T>();
    out.push(...(res.results ?? []));
  }
  return out;
}

// ---------- sites ----------
export async function getSiteByDomain(db: D1Database, domain: string): Promise<SiteRow | null> {
  return db.prepare('SELECT * FROM sites WHERE domain = ?').bind(domain.toLowerCase()).first<SiteRow>();
}
export async function getSiteById(db: D1Database, id: string): Promise<SiteRow | null> {
  return db.prepare('SELECT * FROM sites WHERE id = ?').bind(id).first<SiteRow>();
}
/** 工具入参归一化：填域名或填 id 认到同一个站 */
export async function resolveSite(db: D1Database, ref: string): Promise<SiteRow | null> {
  const r = (ref ?? '').trim();
  if (!r) return null;
  const byId = await getSiteById(db, r);
  if (byId) return byId;
  const cleaned = r.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  const byDomain = await getSiteByDomain(db, cleaned);
  if (byDomain) return byDomain;
  const noWww = cleaned.replace(/^www\./, '');
  if (noWww !== cleaned) return getSiteByDomain(db, noWww);
  return null;
}
export async function listSites(db: D1Database): Promise<SiteRow[]> {
  const res = await db.prepare('SELECT * FROM sites ORDER BY updated_at DESC').all<SiteRow>();
  return res.results ?? [];
}
export async function createSiteRow(db: D1Database, site: SiteRow): Promise<void> {
  await db
    .prepare(
      'INSERT INTO sites (id, domain, name, type, lang, status, settings, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
    )
    .bind(site.id, site.domain, site.name, site.type, site.lang, site.status, site.settings, site.created_at, site.updated_at)
    .run();
}
export async function updateSiteRow(db: D1Database, site: SiteRow): Promise<void> {
  await db
    .prepare('UPDATE sites SET name=?, type=?, lang=?, status=?, settings=?, updated_at=? WHERE id=?')
    .bind(site.name, site.type, site.lang, site.status, site.settings, site.updated_at, site.id)
    .run();
}

// ---------- pages ----------
export async function listPages(db: D1Database, siteId: string, includeDeleted = false): Promise<PageRow[]> {
  const sql = includeDeleted
    ? 'SELECT * FROM pages WHERE site_id = ? ORDER BY path'
    : 'SELECT * FROM pages WHERE site_id = ? AND deleted_at IS NULL ORDER BY path';
  const res = await db.prepare(sql).bind(siteId).all<PageRow>();
  return res.results ?? [];
}
export async function getPage(db: D1Database, siteId: string, path: string, includeDeleted = false): Promise<PageRow | null> {
  const sql = includeDeleted
    ? 'SELECT * FROM pages WHERE site_id = ? AND path = ?'
    : 'SELECT * FROM pages WHERE site_id = ? AND path = ? AND deleted_at IS NULL';
  return db.prepare(sql).bind(siteId, normalizePath(path)).first<PageRow>();
}
export async function getPageById(db: D1Database, id: string): Promise<PageRow | null> {
  return db.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first<PageRow>();
}

// ---------- theme files ----------
export async function listThemeFiles(db: D1Database, siteId: string): Promise<ThemeFileRow[]> {
  const res = await db.prepare('SELECT * FROM theme_files WHERE site_id = ? ORDER BY path').bind(siteId).all<ThemeFileRow>();
  return res.results ?? [];
}
export async function getThemeFile(db: D1Database, siteId: string, path: string): Promise<ThemeFileRow | null> {
  return db.prepare('SELECT * FROM theme_files WHERE site_id = ? AND path = ?').bind(siteId, normalizeThemePath(path)).first<ThemeFileRow>();
}
export async function putThemeFile(
  db: D1Database,
  siteId: string,
  path: string,
  content: string,
  sha: string,
  updatedBy: string,
): Promise<ThemeFileRow> {
  const p = normalizeThemePath(path);
  const existing = await getThemeFile(db, siteId, p);
  const now = nowIso();
  if (existing) {
    const version = existing.version + 1;
    await db
      .prepare('UPDATE theme_files SET content=?, sha=?, version=?, updated_at=?, updated_by=? WHERE id=?')
      .bind(content, sha, version, now, updatedBy, existing.id)
      .run();
    return { ...existing, content, sha, version, updated_at: now, updated_by: updatedBy };
  }
  const row: ThemeFileRow = {
    id: uid('tf'), site_id: siteId, path: p, content, sha, version: 1, updated_at: now, updated_by: updatedBy,
  };
  await db
    .prepare('INSERT INTO theme_files (id, site_id, path, content, sha, version, updated_at, updated_by) VALUES (?,?,?,?,?,?,?,?)')
    .bind(row.id, row.site_id, row.path, row.content, row.sha, row.version, row.updated_at, row.updated_by)
    .run();
  return row;
}
export async function deleteThemeFile(db: D1Database, siteId: string, path: string): Promise<boolean> {
  const r = await db.prepare('DELETE FROM theme_files WHERE site_id = ? AND path = ?').bind(siteId, normalizeThemePath(path)).run();
  return (r.meta.changes ?? 0) > 0;
}

// ---------- versions ----------
export async function listVersions(db: D1Database, siteId: string): Promise<VersionRow[]> {
  const res = await db.prepare('SELECT * FROM versions WHERE site_id = ? ORDER BY number DESC').bind(siteId).all<VersionRow>();
  return res.results ?? [];
}
export async function getVersion(db: D1Database, siteId: string, number: number): Promise<VersionRow | null> {
  return db.prepare('SELECT * FROM versions WHERE site_id = ? AND number = ?').bind(siteId, number).first<VersionRow>();
}
export async function latestVersion(db: D1Database, siteId: string): Promise<VersionRow | null> {
  return db.prepare('SELECT * FROM versions WHERE site_id = ? ORDER BY number DESC LIMIT 1').bind(siteId).first<VersionRow>();
}

// ---------- issues ----------
export async function listIssues(db: D1Database, siteId: string, status?: string): Promise<IssueRow[]> {
  if (status) {
    const res = await db.prepare('SELECT * FROM issues WHERE site_id = ? AND status = ? ORDER BY level, path').bind(siteId, status).all<IssueRow>();
    return res.results ?? [];
  }
  const res = await db.prepare('SELECT * FROM issues WHERE site_id = ? ORDER BY CASE level WHEN \'error\' THEN 0 WHEN \'warn\' THEN 1 ELSE 2 END, path').bind(siteId).all<IssueRow>();
  return res.results ?? [];
}

// ---------- tokens ----------
export async function getTokenByHash(db: D1Database, hash: string): Promise<TokenRow | null> {
  return db.prepare('SELECT * FROM tokens WHERE hash = ?').bind(hash).first<TokenRow>();
}
export async function listTokens(db: D1Database): Promise<TokenRow[]> {
  const res = await db.prepare('SELECT * FROM tokens ORDER BY created_at DESC').all<TokenRow>();
  return res.results ?? [];
}

// ---------- trash ----------
export async function listTrash(db: D1Database, siteId?: string): Promise<TrashRow[]> {
  const sql = siteId ? 'SELECT * FROM trash WHERE site_id = ? ORDER BY deleted_at DESC' : 'SELECT * FROM trash ORDER BY deleted_at DESC';
  const stmt = siteId ? db.prepare(sql).bind(siteId) : db.prepare(sql);
  const res = await stmt.all<TrashRow>();
  return res.results ?? [];
}

// ---------- audit ----------
export async function logAudit(db: D1Database, action: string, detail: string, actor: string, siteId = ''): Promise<void> {
  await db
    .prepare('INSERT INTO audit_log (id, site_id, action, detail, actor, created_at) VALUES (?,?,?,?,?,?)')
    .bind(uid('log'), siteId, action, detail, actor, nowIso())
    .run();
}
export async function listAudit(db: D1Database, siteId?: string, limit = 50): Promise<AuditRow[]> {
  const sql = siteId
    ? 'SELECT * FROM audit_log WHERE site_id = ? ORDER BY created_at DESC LIMIT ?'
    : 'SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?';
  const stmt = siteId ? db.prepare(sql).bind(siteId, limit) : db.prepare(sql).bind(limit);
  const res = await stmt.all<AuditRow>();
  return res.results ?? [];
}

// ---------- helpers ----------
/** 路径归一化：必须以 / 开头；去掉查询串；去重斜杠；去掉尾斜杠（"/" 保留） */
export function normalizePath(p: string): string {
  let s = (p ?? '').trim().split('?')[0].split('#')[0];
  if (!s) return '/';
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/** 主题文件名规范化：小写路径，补默认扩展名 */
export function normalizeThemePath(p: string): string {
  let s = (p ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (!s) return 'layout.html';
  if (s === 'layout' || s === 'layout.html') return 'layout.html';
  if (s.startsWith('partials/')) {
    if (!/\.\w+$/.test(s)) s += '.html';
    return s;
  }
  if (s === 'style' || s === 'style.css' || s === 'styles.css') return 'style.css';
  if (s === 'script' || s === 'script.js' || s === 'scripts.js') return 'script.js';
  return s;
}

/** 主题文件名写错时给的改正提示 */
export function hintThemePath(input: string): string | null {
  const raw = (input ?? '').trim();
  const lower = raw.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const valid = /^(layout\.html|style\.css|script\.js|partials\/[a-z0-9_-]+\.html)$/;
  if (valid.test(lower)) return null;
  let guess = lower;
  if (guess.startsWith('partials/') && !/\.\w+$/.test(guess)) guess += '.html';
  if (guess === 'layout' || guess === 'style' || guess === 'script') guess += guess === 'layout' ? '.html' : guess === 'style' ? '.css' : '.js';
  const allowed = /^(layout\.html|style\.css|script\.js|partials\/[a-z0-9_-]+\.html)$/;
  if (!allowed.test(guess)) {
    for (const ext of ['.html', '.css', '.js']) {
      if (allowed.test(guess + ext)) { guess += ext; break; }
    }
  }
  return allowed.test(guess) ? guess : null;
}

export function getSettings(site: SiteRow): Record<string, unknown> {
  return parseJson<Record<string, unknown>>(site.settings, {});
}
