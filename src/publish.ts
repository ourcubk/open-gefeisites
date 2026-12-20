// 发布 / 版本 / 回滚 / 回收站 / 预览签名
import {
  getPageById, getSettings, getSiteById, latestVersion, listPages, listThemeFiles, logAudit, normalizePath,
} from './db';
import { runCheck, syncIssues, themeFromRows, type CheckResult } from './check';
import { buildAll, buildVerifyFiles } from './render/builtin';
import { DEFAULT_LAYOUT, canonicalUrl, htmlToText } from './render/context';
import { buildArchivePages } from './render/archives';
import { shingles, jaccard, BUILTIN_PATHS } from './paths';
import type { Env, IssueRow, PageRow, SiteRow, VersionRow } from './types';
import { parseJson, uid, nowIso, ToolError, sha256Hex } from './types';

/** KV 单值不能超过 25MB（实际留余量用 20MB 分块） */
export const KV_VALUE_LIMIT = 20 * 1024 * 1024;
/** 快照小于该值直接存 D1；超过则分块存 KV */
export const SNAPSHOT_INLINE_LIMIT = 200 * 1024;

export interface SnapshotPage {
  path: string;
  kind: string;
  title: string;
  description: string;
  body: string;
  format: string;
  content: string;
  updated_at: string;
  status?: string;
}
export interface Snapshot {
  site: { id: string; domain: string; name: string; type: string; lang: string };
  settings: Record<string, unknown>;
  theme: Record<string, string>;
  pages: SnapshotPage[];
  builtin: Record<string, unknown>;
  redirects: Record<string, unknown>;
  gone: string[];
  taken_at: string;
}

export function validateRedirects(settings: Record<string, unknown>, pages: PageRow[]): { redirects: Record<string, unknown>; errors: string[] } {
  const raw = settings.redirects;
  const errors: string[] = [];
  const redirects: Record<string, unknown> = {};
  const goneSet = new Set(Array.isArray(settings.gone_paths) ? (settings.gone_paths as string[]) : []);
  const builtin = (p: string) => (BUILTIN_PATHS as readonly string[]).some((b) => b.toLowerCase() === p.toLowerCase()) || ['/favicon.ico', '/favicon.svg', '/favicon.png', '/favicon-96.png', '/apple-touch-icon.png', '/manifest.webmanifest', '/ads.txt', '/sitemap.xml', '/rss.xml'].includes(p.toLowerCase());
  if (raw && typeof raw === 'object') {
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length > 5000) errors.push(`重定向最多 5000 条，现有 ${entries.length} 条`);
    const pagePaths = new Set(pages.filter((p) => !p.deleted_at).map((p) => p.path));
    const seenFrom = new Set<string>();
    for (const [fromRaw, toRaw] of entries) {
      const from = normalizePath(fromRaw);
      if (seenFrom.has(from)) { errors.push(`redirects ${from} 重复定义`); continue; }
      seenFrom.add(from);
      if (from === '/') { errors.push('redirects 不能重定向首页 /'); continue; }
      let to = '';
      let status = 301;
      if (typeof toRaw === 'string') to = toRaw;
      else if (toRaw && typeof toRaw === 'object') {
        const o = toRaw as { to?: string; status?: number };
        to = String(o.to ?? '');
        status = Number(o.status) || 301;
      } else continue;
      if (!to.startsWith('/') && !/^https?:\/\//.test(to)) { errors.push(`redirects ${from} 的目标必须是 / 开头或 http(s) 链接`); continue; }
      if (![301, 302, 307, 308].includes(status)) { errors.push(`redirects ${from} 的状态码 ${status} 不支持`); continue; }
      if (normalizePath(to) === from) { errors.push(`redirects ${from} 指向自己，会死循环`); continue; }
      // 循环链：A→B→A 最多跟 10 跳
      if (to.startsWith('/')) {
        let cur = normalizePath(to);
        const seenChain = new Set<string>([from]);
        let loop = false;
        for (let i = 0; i < 10; i++) {
          if (seenChain.has(cur)) { loop = true; break; }
          seenChain.add(cur);
          const nxtRaw = (raw as Record<string, unknown>)[cur] ?? (raw as Record<string, unknown>)[cur + '/'];
          if (!nxtRaw) break;
          const nxtTo = typeof nxtRaw === 'string' ? nxtRaw : String((nxtRaw as { to?: string }).to ?? '');
          if (!nxtTo.startsWith('/')) break;
          cur = normalizePath(nxtTo);
        }
        if (loop) { errors.push(`redirects ${from} 构成循环链`); continue; }
        if (goneSet.has(normalizePath(to))) errors.push(`redirects ${from} 的目标 ${to} 在 gone_paths 里（会 410）`);
      }
      // P2: 内置 URL（/sitemap.xml、/robots.txt 等）不该被当「与现有页面同路径」误报
      if (pagePaths.has(from) && !builtin(from)) errors.push(`redirects ${from} 与现有页面同路径，页面会覆盖重定向`);
      redirects[from] = { status, to };
    }
  }
  return { redirects, errors };
}

/** P2: redirect_check — 校验重定向链（死链 / 循环 / 与页面/内置冲突），识别内置 URL 不误报 */
export function checkRedirects(site: SiteRow, settings: Record<string, unknown>, pages: PageRow[]): {
  total: number;
  issues: Array<{ from: string; to: string; kind: 'loop' | 'chain_too_long' | 'target_missing' | 'target_gone' | 'page_conflict' | 'self' | 'home'; note: string }>;
  ok: boolean;
} {
  const raw = (settings.redirects && typeof settings.redirects === 'object') ? (settings.redirects as Record<string, unknown>) : {};
  const pagePaths = new Set(pages.filter((p) => !p.deleted_at && (p.status === 'ready' || (p.status as string) === 'published')).map((p) => p.path));
  const draftOrAny = new Set(pages.filter((p) => !p.deleted_at).map((p) => p.path));
  const goneSet = new Set(Array.isArray(settings.gone_paths) ? (settings.gone_paths as string[]) : []);
  const builtin = (p: string) => (BUILTIN_PATHS as readonly string[]).some((b) => b.toLowerCase() === p.toLowerCase()) || /^\/(favicon[^/]*|apple-touch-icon[^/]*|manifest\.webmanifest|ads\.txt)$/i.test(p) || p.startsWith('/llms') || p === '/rss.xml';
  const issues: Array<{ from: string; to: string; kind: 'loop' | 'chain_too_long' | 'target_missing' | 'target_gone' | 'page_conflict' | 'self' | 'home'; note: string }> = [];
  const resolveTo = (v: unknown): string => typeof v === 'string' ? v : (v && typeof v === 'object' ? String((v as { to?: string }).to ?? '') : '');
  for (const [fromRaw, toRaw] of Object.entries(raw)) {
    const from = normalizePath(fromRaw);
    const to = resolveTo(toRaw);
    if (from === '/') issues.push({ from, to, kind: 'home', note: '首页不能重定向' });
    if (normalizePath(to) === from) issues.push({ from, to, kind: 'self', note: '重定向指向自己' });
    if (to.startsWith('/')) {
      const target = normalizePath(to);
      // 跟链
      let cur = target; let hops = 0;
      const seenChain = new Set([from]);
      let loop = false; let last = target;
      while (hops < 12) {
        if (seenChain.has(cur)) { loop = true; break; }
        seenChain.add(cur); last = cur; hops++;
        const nxt = raw[cur] ?? raw[cur + '/'];
        if (!nxt) break;
        const nxtTo = resolveTo(nxt);
        if (!nxtTo.startsWith('/')) { break; }
        cur = normalizePath(nxtTo);
      }
      if (loop) { issues.push({ from, to, kind: 'loop', note: '构成循环链' }); continue; }
      if (hops >= 12) { issues.push({ from, to, kind: 'chain_too_long', note: `链路超过 10 跳，最后一跳到 ${last}` }); continue; }
      if (goneSet.has(last)) { issues.push({ from, to: last, kind: 'target_gone', note: `跳转目标 ${last} 是 410（gone_paths）` }); continue; }
      if (!pagePaths.has(last) && !builtin(last) && !raw[last] && !raw[last + '/']) {
        issues.push({ from, to: last, kind: 'target_missing', note: `目标 ${last} 没有可发布页面` + (draftOrAny.has(last) ? '（是草稿页）' : '') });
      }
      if (draftOrAny.has(from) && !builtin(from)) issues.push({ from, to, kind: 'page_conflict', note: `from ${from} 与现有页面同路径，页面会覆盖重定向` });
    }
  }
  return { total: Object.keys(raw).length, issues, ok: issues.length === 0 };
}

export function collectSnapshot(site: SiteRow, settings: Record<string, unknown>, pages: PageRow[], theme: Record<string, string>): Snapshot {
  const live = pages.filter((p) => !p.deleted_at && (p.status === 'ready' || (p.status as string) === 'published'));
  const themeOut: Record<string, string> = { ...theme };
  if (!themeOut['layout.html']) themeOut['layout.html'] = DEFAULT_LAYOUT;
  // 内容站自动归档页（标签 / 分类 / 年份 + 分页 + /archive 索引）：随发布写入快照与 published_pages，sitemap 自动收录
  const archives = buildArchivePages(site, settings, live);
  const liveWithArchives = [...live, ...archives];
  // 内置产物基于全部未删除页面生成（sitemap 只含可发布页；归档页也是可发布页，会被 sitemap 收录）
  const builtin = buildAll(settings, site, liveWithArchives) as unknown as Record<string, unknown>;
  const { redirects } = validateRedirects(settings, liveWithArchives);
  const gone = Array.isArray(settings.gone_paths) ? (settings.gone_paths as string[]).map(normalizePath) : [];
  return {
    site: { id: site.id, domain: site.domain, name: site.name, type: site.type, lang: site.lang },
    settings,
    theme: themeOut,
    pages: liveWithArchives.map((p) => ({
      path: p.path, kind: p.kind, title: p.title, description: p.description, body: p.body,
      format: p.format, content: p.content, updated_at: p.updated_at,
    })),
    builtin,
    redirects,
    gone,
    taken_at: nowIso(),
  };
}

/** 将快照写入 versions 表（大站自动分块到 KV）；P2：并发安全 + 单块 < 25MB 校验 */
export async function saveVersion(env: Env, siteId: string, snapshot: Snapshot, summary: string, diff: Record<string, unknown>, actor: string): Promise<VersionRow> {
  const json = JSON.stringify(snapshot);
  const bytes = new TextEncoder().encode(json).length;
  // P10: 校验层 — 单块 < 25MB（KV 单值上限），超限指出大头
  if (bytes > 24 * 1024 * 1024) {
    throw new ToolError('bad_input', `站点快照 ${(bytes / 1024 / 1024).toFixed(1)}MB 接近 KV 25MB 单值上限，无法保存`, `大头：页面 ${snapshot.pages.length} 个，模板 ${Object.keys(snapshot.theme).length} 个；请拆分站点或减少页面正文体积。`);
  }
  const now = nowIso();
  // 并发：用 INSERT ... ON CONFLICT 抢号（事务内 MAX+1 语义），最多重试 5 次
  let number = 0;
  let id = '';
  let drive = 'd1';
  let snapCol: string | null = json;
  let chunkCount = 0;
  let kvKey = '';
  let ok = false;
  for (let attempt = 0; attempt < 5 && !ok; attempt++) {
    const maxRow = await env.DB.prepare('SELECT COALESCE(MAX(number), 0) AS n FROM versions WHERE site_id = ?').bind(siteId).first<{ n: number }>();
    number = (maxRow?.n ?? 0) + 1;
    id = uid('ver');
    drive = 'd1';
    snapCol = json;
    chunkCount = 0;
    kvKey = '';
    if (bytes > SNAPSHOT_INLINE_LIMIT) {
      drive = 'kv';
      snapCol = null;
      kvKey = `snap:${siteId}:v${number}`;
      const chunks: string[] = [];
      const CHUNK = 512 * 1024;
      let cur = ''; let curBytes = 0;
      for (const ch of json) {
        const b = ch.length > 1 ? new TextEncoder().encode(ch).length : (ch.charCodeAt(0) < 128 ? 1 : ch.charCodeAt(0) < 2048 ? 2 : 3);
        if (curBytes + b > CHUNK && cur) { chunks.push(cur); cur = ''; curBytes = 0; }
        cur += ch; curBytes += b;
      }
      if (cur) chunks.push(cur);
      for (let i = 0; i < chunks.length; i++) await env.KV.put(`${kvKey}:${i}`, chunks[i]);
      await env.KV.put(`${kvKey}:meta`, JSON.stringify({ count: chunks.length, bytes }));
      chunkCount = chunks.length;
    }
    try {
      await env.DB.prepare(
        'INSERT INTO versions (id, site_id, number, drive, snapshot, chunk_count, kv_key, byte_size, pages_count, summary, diff, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ).bind(id, siteId, number, drive, snapCol, chunkCount, kvKey, bytes, snapshot.pages.length, summary, JSON.stringify(diff), now, actor).run();
      ok = true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/UNIQUE|constraint/i.test(msg) && attempt < 4) continue;
      throw e;
    }
  }
  return {
    id, site_id: siteId, number, drive, snapshot: snapCol, chunk_count: chunkCount, kv_key: kvKey,
    byte_size: bytes, pages_count: snapshot.pages.length, summary, diff: JSON.stringify(diff), created_at: now, created_by: actor,
  };
}

/** 读回版本快照（从 D1 或 KV 分块拼接） */
export async function loadSnapshot(env: Env, v: VersionRow): Promise<Snapshot> {
  if (v.drive === 'd1' && v.snapshot) return JSON.parse(v.snapshot) as Snapshot;
  const metaRaw = await env.KV.get(`${v.kv_key}:meta`);
  const count = metaRaw ? (JSON.parse(metaRaw) as { count: number }).count : v.chunk_count;
  let out = '';
  for (let i = 0; i < count; i++) {
    const c = await env.KV.get(`${v.kv_key}:${i}`);
    if (c === null) throw new ToolError('internal_error', `版本 v${v.number} 的 KV 分块 ${i} 缺失`);
    out += c;
  }
  return JSON.parse(out) as Snapshot;
}

/** 简单 diff：页面新增/删除/修改、模板、设置 */
export function diffSnapshots(prev: Snapshot | null, next: Snapshot): { summary: string; diff: Record<string, unknown> } {
  if (!prev) {
    return {
      summary: `首次发布：${next.pages.length} 个页面`,
      diff: { first: true, added: next.pages.map((p) => p.path), removed: [], changed: [], theme_changed: Object.keys(next.theme), settings_changed: Object.keys(next.settings) },
    };
  }
  const pm = new Map(prev.pages.map((p) => [p.path, p]));
  const nm = new Map(next.pages.map((p) => [p.path, p]));
  const added: string[] = []; const removed: string[] = []; const changed: string[] = [];
  for (const [path, p] of nm) {
    const q = pm.get(path);
    if (!q) added.push(path);
    else if (JSON.stringify([p.kind, p.title, p.description, p.body, p.format, p.content]) !== JSON.stringify([q.kind, q.title, q.description, q.body, q.format, q.content])) changed.push(path);
  }
  for (const path of pm.keys()) if (!nm.has(path)) removed.push(path);
  const themeChanged: string[] = [];
  for (const k of new Set([...Object.keys(prev.theme), ...Object.keys(next.theme)])) {
    if (prev.theme[k] !== next.theme[k]) themeChanged.push(k);
  }
  const settingsChanged: string[] = [];
  for (const k of new Set([...Object.keys(prev.settings), ...Object.keys(next.settings)])) {
    if (JSON.stringify(prev.settings[k]) !== JSON.stringify(next.settings[k])) settingsChanged.push(k);
  }
  // 排序键，保证 summary 稳定（键顺序不算改动）
  added.sort(); removed.sort(); changed.sort(); themeChanged.sort(); settingsChanged.sort();
  // P2: 中文展示名（/ → 首页）
  const fmtPaths = (list: string[]) => list.map((p) => (p === '/' ? '首页 /' : p));
  const parts: string[] = [];
  if (added.length) parts.push(`新增 ${added.length} 页${added.length <= 5 ? '（' + fmtPaths(added).join('、') + '）' : ''}`);
  if (removed.length) parts.push(`删除 ${removed.length} 页${removed.length <= 5 ? '（' + fmtPaths(removed).join('、') + '）' : ''}`);
  if (changed.length) parts.push(`修改 ${changed.length} 页${changed.length <= 5 ? '（' + fmtPaths(changed).join('、') + '）' : ''}`);
  if (themeChanged.length) parts.push(`模板样式改动：${themeChanged.join('、')}`);
  if (settingsChanged.length) parts.push(`设置改动：${settingsChanged.join('、')}`);
  const summary = parts.join('；') || '没有变化';
  return { summary, diff: { first: false, added, removed, changed, theme_changed: themeChanged, settings_changed: settingsChanged } };
}

/** 发布：前置 check（有 error 拦下）→ 快照 → 写 published_pages/published_meta。P2：增量发布（只重写改过的页）+ 幂等（没改不发新版本）+ 失败状态 */
export async function publishSite(env: Env, site: SiteRow, actor: string, opts: { skipCheck?: boolean; force?: boolean } = {}): Promise<{ version: number; summary: string; warnings: IssueRow[] | CheckIssueLite[]; check: CheckResult; diff?: Record<string, unknown>; unchanged?: boolean }> {
  const settings = getSettings(site);
  const allPages = await listPages(env.DB, site.id);
  const theme = themeFromRows(await listThemeFiles(env.DB, site.id));
  const redir = validateRedirects(settings, allPages);
  if (redir.errors.length) {
    throw new ToolError('bad_input', `设置里有错误，无法发布：${redir.errors.join('；')}`, '用 update_site 修正 settings.redirects 后再发布。');
  }
  const check = opts.skipCheck ? null : runCheck({ site, settings, pages: allPages, theme, env: env as unknown as { ENGINE_NAME_CHECK?: string } });
  if (check) await syncIssues(env.DB, site.id, check);
  if (check && !check.ok) {
    // P5: 体检阻断时通知
    try {
      const { notifyEvent } = await import('./feat/notify');
      await notifyEvent(env, settings, { type: 'publish_blocked', site, title: `发布被阻断：${site.domain}`, text: `体检有 ${check.errors} 个必须改的问题，发布已阻止。` }).catch(() => {});
    } catch { /* ignore */ }
    throw new ToolError('bad_input', `体检有 ${check.errors} 个必须改的问题，已阻止发布。`, check.copy_text);
  }
  const snapshot = collectSnapshot(site, settings, allPages, theme);
  const prevRow = await latestVersion(env.DB, site.id);
  const prev = prevRow ? await loadSnapshot(env, prevRow) : null;
  const { summary, diff } = diffSnapshots(prev, snapshot);
  // 幂等：连续两次 publish 且内容未变时复用当前线上版本（只有当「上一版快照」和「线上当前版本」是同一个、且没有残留的未发布改动时才复用；
  // 否则继续发布新版本，保证重复调用与老行为一致、中断后重发能补上）
  const currentMeta = await env.DB.prepare('SELECT version FROM published_meta WHERE site_id = ?').bind(site.id).first<{ version: number }>();
  const unchanged = prev !== null && summary === '没有变化' && !opts.force
    && prevRow !== null && currentMeta?.version === prevRow.number;
  if (unchanged && currentMeta?.version) {
    return {
      version: currentMeta.version, summary, warnings: check ? check.issues.filter((i) => i.level !== 'info') : [],
      check: check ?? { ok: true, errors: 0, warns: 0, infos: 0, issues: [], copy_text: '' }, diff, unchanged: true,
    } as never;
  }
  const v = await saveVersion(env, site.id, snapshot, summary, diff, actor);

  // 增量写入：只更新变动的页（与当前线上比对），并删除已移除的页；最多 90 条一批
  try {
    const currentOnline = await env.DB.prepare('SELECT id, path, version, title, description, body, content FROM published_pages WHERE site_id = ?').bind(site.id).all<{ id: string; path: string; version: number; title: string; description: string; body: string; content: string }>();
    const onlineMap = new Map((currentOnline.results ?? []).map((r) => [r.path, r]));
    const nextMap = new Map(snapshot.pages.map((p) => [p.path, p]));
    const changedPaths: string[] = [];
    const toDelete = [...onlineMap.keys()].filter((p) => !nextMap.has(p));
    for (const path of toDelete) {
      await env.DB.prepare('DELETE FROM published_pages WHERE site_id = ? AND path = ?').bind(site.id, path).run();
    }
    for (const p of snapshot.pages) {
      const old = onlineMap.get(p.path);
      const mtime = String(p.updated_at ?? '');
      const same = old && old.title === p.title && old.description === p.description && old.body === p.body && old.content === p.content;
      if (same) continue; // 增量：没变的页不重写
      await env.DB.prepare(
        'INSERT INTO published_pages (id, site_id, version, path, kind, title, description, body, format, content, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(site_id, path) DO UPDATE SET version=excluded.version, kind=excluded.kind, title=excluded.title, description=excluded.description, body=excluded.body, format=excluded.format, content=excluded.content, updated_at=excluded.updated_at',
      ).bind(uid('pub'), site.id, v.number, p.path, p.kind, p.title, p.description, p.body, p.format, p.content, mtime).run();
      changedPaths.push(p.path);
    }
    await env.DB.prepare(
      'INSERT INTO published_meta (site_id, version, published_at, builtin, redirects, gone) VALUES (?,?,?,?,?,?) ON CONFLICT(site_id) DO UPDATE SET version=excluded.version, published_at=excluded.published_at, builtin=excluded.builtin, redirects=excluded.redirects, gone=excluded.gone',
    ).bind(site.id, v.number, nowIso(), JSON.stringify(snapshot.builtin), JSON.stringify(snapshot.redirects), JSON.stringify(snapshot.gone)).run();
    const updatedSite: SiteRow = { ...site, status: 'published', updated_at: nowIso() };
    await env.DB.prepare('UPDATE sites SET status=?, updated_at=? WHERE id=?').bind('published', updatedSite.updated_at, site.id).run();
    await logAudit(env.DB, 'publish', `v${v.number}: ${summary}（${snapshot.pages.length} 页，转 ${changedPaths.length} 页）`, actor, site.id);
    // 清缓存
    await env.KV.delete(`pubmeta:${site.id}`).catch(() => {});
    // P1: 发布后自动推 IndexNow（设置 indexnow=true 时）；把变化的页/新 URL 入队
    if (settings.indexnow === true) {
      try {
        const { enqueueIndexNow, runIndexNow } = await import('./feat/seo');
        const base = `https://${site.domain}`;
        const urls = snapshot.pages.map((p) => `${base}${p.path === '/' ? '/' : p.path}`);
        await enqueueIndexNow(env, site, urls);
        await runIndexNow(env, site).catch(() => {});
      } catch { /* ignore */ }
    }
    // P5: 发布成功通知
    try {
      const { notifyEvent } = await import('./feat/notify');
      await notifyEvent(env, settings, { type: 'publish', site, title: `发布成功：${site.domain} v${v.number}`, text: summary + `（${snapshot.pages.length} 页）`, url: `https://${site.domain}/` }).catch(() => {});
    } catch { /* ignore */ }
    return { version: v.number, summary, warnings: check ? check.issues.filter((i) => i.level !== 'info') : [], check: check ?? { ok: true, errors: 0, warns: 0, infos: 0, issues: [], copy_text: '' }, diff };
  } catch (e) {
    // 发布中断：记录失败状态，下次重发布补上（不撞号）
    await env.KV.put(`publish:failed:${site.id}`, JSON.stringify({ number: v.number, error: e instanceof Error ? e.message : String(e) }), { expirationTtl: 3600 }).catch(() => {});
    throw e;
  }
}

type CheckIssueLite = { level: string; rule: string; path: string; title: string };

/** 回滚：新建一个版本号（快照取目标版本）+ 全量重建 published_pages */
export async function rollbackSite(env: Env, site: SiteRow, toNumber: number, actor: string): Promise<{ version: number; from: number }> {
  const rows = await env.DB.prepare('SELECT * FROM versions WHERE site_id = ? AND number = ?').bind(site.id, toNumber).first<VersionRow>();
  if (!rows) throw new ToolError('not_found', `版本 v${toNumber} 不存在`, `已知版本：${(await env.DB.prepare('SELECT number FROM versions WHERE site_id = ? ORDER BY number').bind(site.id).all<{ number: number }>()).results?.map((r) => 'v' + r.number).join('、')}`);
  const snap = await loadSnapshot(env, rows);
  const siteNow = await getSiteById(env.DB, site.id);
  if (!siteNow) throw new ToolError('not_found', '站点不存在');
  const target: SiteRow = { ...siteNow, settings: JSON.stringify(snap.settings), name: snap.site.name || siteNow.name, type: snap.site.type || siteNow.type, lang: snap.site.lang || siteNow.lang };
  // 合并：以快照为准，生成新版本（不复用旧号）
  const { summary, diff } = diffSnapshots(null, snap);
  const v = await saveVersion(env, site.id, snap, `回滚到 v${toNumber}：${summary}`, { rollback_from: toNumber, ...diff }, actor);
  // 全量重写 published_pages
  await env.DB.prepare('DELETE FROM published_pages WHERE site_id = ?').bind(site.id).run();
  for (const p of snap.pages) {
    await env.DB.prepare(
      'INSERT INTO published_pages (id, site_id, version, path, kind, title, description, body, format, content, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    ).bind(uid('pub'), site.id, v.number, p.path, p.kind, p.title, p.description, p.body, p.format, p.content, p.updated_at ?? '').run();
  }
  await env.DB.prepare(
    'INSERT INTO published_meta (site_id, version, published_at, builtin, redirects, gone) VALUES (?,?,?,?,?,?) ON CONFLICT(site_id) DO UPDATE SET version=excluded.version, published_at=excluded.published_at, builtin=excluded.builtin, redirects=excluded.redirects, gone=excluded.gone',
  ).bind(site.id, v.number, nowIso(), JSON.stringify(snap.builtin ?? {}), JSON.stringify(snap.redirects ?? {}), JSON.stringify(snap.gone ?? [])).run();
  await env.DB.prepare('UPDATE sites SET status=?, settings=?, updated_at=? WHERE id=?').bind('published', target.settings, nowIso(), site.id).run();
  await logAudit(env.DB, 'rollback', `回滚到 v${toNumber}，生成 v${v.number}`, actor, site.id);
  return { version: v.number, from: toNumber };
}

/** 回收站：软删页面 → 30 天；过期自动清理 */
export const TRASH_DAYS = 30;
export async function purgeExpiredTrash(env: Env): Promise<number> {
  const cutoff = new Date(Date.now() - TRASH_DAYS * 86400 * 1000).toISOString();
  const r = await env.DB.prepare('DELETE FROM trash WHERE deleted_at < ?').bind(cutoff).run();
  return r.meta.changes ?? 0;
}

export async function softDeletePage(env: Env, siteId: string, path: string, actor: string, deletedBy: string): Promise<void> {
  const page = await env.DB.prepare('SELECT * FROM pages WHERE site_id = ? AND path = ? AND deleted_at IS NULL').bind(siteId, path).first<PageRow>();
  if (!page) throw new ToolError('not_found', `页面 ${path} 不存在`);
  const now = nowIso();
  await env.DB.prepare('UPDATE pages SET deleted_at = ? WHERE id = ?').bind(now, page.id).run();
  await env.DB.prepare('INSERT INTO trash (id, site_id, kind, ref_id, label, payload, deleted_by, deleted_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind(uid('trash'), siteId, 'page', page.id, page.path, JSON.stringify(page), deletedBy, now).run();
}

export async function restoreTrash(env: Env, trashId: string): Promise<{ kind: string; label: string }> {
  const row = await env.DB.prepare('SELECT * FROM trash WHERE id = ?').bind(trashId).first<{ id: string; site_id: string; kind: string; ref_id: string; label: string; payload: string }>();
  if (!row) throw new ToolError('not_found', `回收站条目 ${trashId} 不存在`);
  const payload = JSON.parse(row.payload);
  if (row.kind === 'page') {
    const p = payload as PageRow;
    const clash = await env.DB.prepare('SELECT id FROM pages WHERE site_id = ? AND path = ? AND deleted_at IS NULL').bind(p.site_id, p.path).first();
    if (clash) throw new ToolError('conflict', `路径 ${p.path} 已有页面，无法恢复回收站里的旧版本`, '先改掉现有页面的路径或删除它。');
    await env.DB.prepare('INSERT OR REPLACE INTO pages (id, site_id, path, kind, title, description, body, format, content, status, version, updated_at, updated_by, created_at, deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)')
      .bind(p.id, p.site_id, p.path, p.kind, p.title, p.description, p.body, p.format, p.content, p.status, p.version, nowIso(), p.updated_by, p.created_at).run();
  } else if (row.kind === 'theme_file') {
    const t = payload as { site_id: string; path: string; content: string; sha: string };
    await env.DB.prepare('INSERT INTO theme_files (id, site_id, path, content, sha, version, updated_at, updated_by) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(site_id, path) DO UPDATE SET content=excluded.content, sha=excluded.sha, version=excluded.version, updated_at=excluded.updated_at')
      .bind(uid('tf'), t.site_id, t.path, t.content, t.sha, 1, nowIso(), 'restore').run();
  }
  await env.DB.prepare('DELETE FROM trash WHERE id = ?').bind(trashId).run();
  return { kind: row.kind, label: row.label };
}

// ---------- 预览签名 URL ----------
export const PREVIEW_TTL_MS = 60 * 60 * 1000; // 1 小时

export async function signPreview(secret: string, siteId: string, path: string, exp: number): Promise<string> {
  const sig = await sha256Hex(`${secret}:${siteId}:${path}:${exp}`);
  return sig.slice(0, 32);
}
export async function verifyPreview(secret: string, siteId: string, path: string, exp: number, sig: string): Promise<{ ok: boolean; reason?: string }> {
  if (!sig || !exp) return { ok: false, reason: 'missing' };
  if (Date.now() > exp) return { ok: false, reason: 'expired' };
  const expect = await signPreview(secret, siteId, path, exp);
  // 常量时间比较
  let diff = 0;
  if (expect.length !== sig.length) return { ok: false, reason: 'bad_sig' };
  for (let i = 0; i < expect.length; i++) diff |= expect.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0 ? { ok: true } : { ok: false, reason: 'bad_sig' };
}

/** 从 KV 读站点相似度对照数据（其它站首页文本 + 样式） */
export async function othersForSimilarity(db: D1Database, selfId: string): Promise<Array<{ domain: string; text: string; css: string }>> {
  const res = await db.prepare('SELECT id, domain FROM sites WHERE id != ? LIMIT 20').bind(selfId).all<{ id: string; domain: string }>();
  const out: Array<{ domain: string; text: string; css: string }> = [];
  for (const s of res.results ?? []) {
    const home = await db.prepare("SELECT title, description, body FROM pages WHERE site_id = ? AND path = '/' AND deleted_at IS NULL").bind(s.id).first<{ title: string; description: string; body: string }>();
    const css = await db.prepare("SELECT content FROM theme_files WHERE site_id = ? AND path = 'style.css'").bind(s.id).first<{ content: string }>();
    out.push({ domain: s.domain, text: home ? `${home.title} ${htmlToText(home.body)}` : '', css: css?.content?.slice(0, 4000) ?? '' });
  }
  return out;
}

export { sha256Hex, shingles, jaccard, getPageById };
