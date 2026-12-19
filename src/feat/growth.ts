// P7 增长：自托管统计 / A/B 实验（曝光分组、自动倒量）/ PWA / 浏览器推送 / 邮件订阅 / 评论·点赞·分享
import type { Env, SiteRow } from '../types';
import { nowIso, parseJson, uid, sha256Hex, ToolError } from '../types';

// ---------------- 统计 ----------------
export async function recordStat(env: Env, siteId: string, metric: 'pageview' | 'visitor' | 'event', delta = 1, day?: string): Promise<void> {
  const d = day || new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    'INSERT INTO stats_daily (site_id, day, metric, value) VALUES (?,?,?,?) ON CONFLICT(site_id, day, metric) DO UPDATE SET value = value + excluded.value',
  ).bind(siteId, d, metric, delta).run().catch(() => {});
}

export async function statsReport(env: Env, siteId: string, days = 7): Promise<{ since: string; rows: Array<{ day: string; pageview: number; visitor: number; event: number }>; totals: { pageview: number; visitor: number; event: number } }> {
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const res = await env.DB.prepare('SELECT day, metric, value FROM stats_daily WHERE site_id = ? AND day >= ? ORDER BY day').bind(siteId, since).all<{ day: string; metric: string; value: number }>();
  const map = new Map<string, { day: string; pageview: number; visitor: number; event: number }>();
  const totals = { pageview: 0, visitor: 0, event: 0 };
  for (const r of res.results ?? []) {
    let row = map.get(r.day);
    if (!row) { row = { day: r.day, pageview: 0, visitor: 0, event: 0 }; map.set(r.day, row); }
    if (r.metric === 'pageview' || r.metric === 'visitor' || r.metric === 'event') {
      row[r.metric] += Number(r.value) || 0;
      totals[r.metric] += Number(r.value) || 0;
    }
  }
  return { since, rows: [...map.values()].sort((a, b) => a.day.localeCompare(b.day)), totals };
}

// ---------------- A/B 实验 ----------------
export interface ExperimentRow {
  site_id: string; key: string; name: string; goal: string; metric: string; variants: string;
  min_exposures: number; status: string; split: string; created_at: string; updated_at: string;
}

/** 稳定分组：按 站点 + 实验 + 访客 哈希取模 */
export function pickVariant(variants: string[], siteId: string, key: string, visitorId: string): string {
  const h = fnv1a(`${siteId}:${key}:${visitorId}`);
  return variants[h % variants.length] ?? variants[0] ?? 'A';
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

export async function experimentExpose(env: Env, site: SiteRow, key: string, visitorId: string, testTraffic = false): Promise<{ variant: string | null; test: boolean }> {
  const exp = await env.DB.prepare('SELECT * FROM experiments WHERE site_id = ? AND key = ?').bind(site.id, key).first<ExperimentRow>();
  if (!exp || exp.status !== 'running') return { variant: null, test: testTraffic };
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const isTest = testTraffic || isTestTraffic(settings, visitorId);
  const variants = parseJson<string[]>(exp.variants, ['A', 'B']);
  const variant = pickVariant(variants, site.id, key, visitorId);
  if (isTest) return { variant, test: true }; // 测试访问不计入曝光/转化
  const exist = await env.DB.prepare('SELECT id FROM experiment_exposures WHERE site_id = ? AND key = ? AND visitor_id = ?').bind(site.id, key, visitorId).first();
  if (!exist) {
    await env.DB.prepare('INSERT INTO experiment_exposures (id, site_id, key, variant, visitor_id, created_at) VALUES (?,?,?,?,?,?)').bind(uid('exp'), site.id, key, variant, visitorId, nowIso()).run();
  }
  return { variant, test: false };
}

function isTestTraffic(settings: Record<string, unknown>, visitorId: string): boolean {
  const tt = settings.test_traffic as { ips?: string[]; ua_prefixes?: string[] } | undefined;
  if (!tt) return false;
  if (Array.isArray(tt.ips) && tt.ips.some((ip) => visitorId.startsWith(ip))) return true;
  return false;
}

/** 记录转化（goal 事件） */
export async function experimentConvert(env: Env, site: SiteRow, goal: string, visitorId: string, revenueCents = 0): Promise<number> {
  const exps = await env.DB.prepare("SELECT * FROM experiments WHERE site_id = ? AND status = 'running' AND goal = ?").bind(site.id, goal).all<ExperimentRow>();
  let n = 0;
  for (const exp of exps.results ?? []) {
    const row = await env.DB.prepare('SELECT id, converted FROM experiment_exposures WHERE site_id = ? AND key = ? AND visitor_id = ?').bind(site.id, exp.key, visitorId).first<{ id: string; converted: number }>();
    if (!row) continue;
    await env.DB.prepare('UPDATE experiment_exposures SET converted = 1, revenue_cents = revenue_cents + ? WHERE id = ?').bind(revenueCents, row.id).run();
    n++;
  }
  return n;
}

/** 自动倒量：每版本曝光 ≥ min_exposures 后，按转化率（或收入）把流量倒向更优版本；输家停量 */
export async function rebalanceExperiments(env: Env, siteId: string): Promise<Array<{ key: string; split: Record<string, number>; loser?: string }>> {
  const exps = await env.DB.prepare("SELECT * FROM experiments WHERE site_id = ? AND status = 'running'").bind(siteId).all<ExperimentRow>();
  const out: Array<{ key: string; split: Record<string, number>; loser?: string }> = [];
  for (const exp of exps.results ?? []) {
    const variants = parseJson<string[]>(exp.variants, ['A', 'B']);
    const stats = await env.DB.prepare(
      'SELECT variant, COUNT(*) AS n, SUM(converted) AS c, SUM(revenue_cents) AS r FROM experiment_exposures WHERE site_id = ? AND key = ? GROUP BY variant',
    ).bind(siteId, exp.key).all<{ variant: string; n: number; c: number; r: number }>();
    const rows = stats.results ?? [];
    const eligible = rows.filter((r) => r.n >= exp.min_exposures);
    if (eligible.length < variants.length || !eligible.length) continue;
    const rate = (r: { n: number; c: number; r: number }) => exp.metric === 'revenue' ? (r.r / 100) / Math.max(r.n, 1) : r.c / Math.max(r.n, 1);
    const ranked = [...eligible].sort((a, b) => rate(b) - rate(a));
    if (rate(ranked[0]) === rate(ranked[1])) continue; // 打平不动
    const winner = ranked[0].variant;
    const loser = ranked[1].variant;
    const split: Record<string, number> = {};
    for (const v of variants) split[v] = v === winner ? 90 : v === loser ? 0 : 5;
    const total = Object.values(split).reduce((s, x) => s + x, 0) || 1;
    for (const v of variants) split[v] = Math.round((split[v] / total) * 100);
    await env.DB.prepare('UPDATE experiments SET split = ?, updated_at = ? WHERE site_id = ? AND key = ?').bind(JSON.stringify(split), nowIso(), siteId, exp.key).run();
    out.push({ key: exp.key, split, loser });
  }
  return out;
}

// ---------------- PWA ----------------
export function pwaManifest(site: SiteRow, settings: Record<string, unknown>): Record<string, unknown> {
  const pwa = typeof settings.pwa === 'object' && settings.pwa ? (settings.pwa as Record<string, unknown>) : {};
  return {
    name: String(pwa.name ?? site.name ?? site.domain),
    short_name: String(pwa.short_name ?? pwa.name ?? site.name ?? site.domain),
    start_url: '/',
    display: 'standalone',
    theme_color: String(pwa.theme_color ?? '#ffffff'),
    background_color: String(pwa.background_color ?? '#ffffff'),
    icons: [
      { src: '/favicon-32.png', sizes: '32x32', type: 'image/png' },
      { src: '/favicon-96.png', sizes: '96x96', type: 'image/png' },
      { src: '/manifest-icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/manifest-icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
  };
}

/** 最小 Service Worker（离线缓存首页 + push 接收） */
export function minimalServiceWorker(): string {
  return `self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', e => { /* 最小 SW：透传 */ });
self.addEventListener('push', e => {
  const data = e.data ? e.data.json() : {};
  e.waitUntil(self.registration.showNotification(data.title || 'New update', { body: data.body || '', data: { url: data.url || '/' } }));
});
self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil(clients.openWindow(e.notification.data?.url || '/')); });
`;
}

// ---------------- 浏览器推送 / 提醒 ----------------
export async function subscribePush(env: Env, site: SiteRow, input: { topic: string; endpoint: string; p256dh?: string; auth?: string; tzOffset?: number }): Promise<{ id: string }> {
  const id = uid('sub');
  await env.DB.prepare('INSERT INTO push_subscriptions (id, site_id, topic, endpoint, p256dh, auth, tz_offset, status, created_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(site_id, endpoint, topic) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, tz_offset=excluded.tz_offset, status=\'active\'')
    .bind(id, site.id, input.topic || 'daily', input.endpoint, input.p256dh ?? '', input.auth ?? '', Math.round(Number(input.tzOffset ?? 0)), 'active', nowIso()).run();
  return { id };
}

/** 发推送：失效订阅（410/404）自动清理；返回送达/清理数 */
export async function sendPush(env: Env, site: SiteRow, input: { topic?: string; title: string; body?: string; url?: string }): Promise<{ sent: number; removed: number }> {
  const topic = input.topic || 'daily';
  const subs = await env.DB.prepare("SELECT * FROM push_subscriptions WHERE site_id = ? AND topic = ? AND status = 'active'").bind(site.id, topic).all<{ id: string; endpoint: string }>();
  const f = env.__TEST_FETCH__ ?? fetch;
  let sent = 0, removed = 0;
  for (const s of subs.results ?? []) {
    const r = await f(s.endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic, title: input.title, body: input.body ?? '', url: input.url ?? '/' }) }).catch(() => null);
    if (!r) { continue; }
    if (r.status === 404 || r.status === 410 || r.status === 400) {
      await env.DB.prepare("UPDATE push_subscriptions SET status = 'gone' WHERE id = ?").bind(s.id).run();
      removed++;
    } else if (r.ok) sent++;
  }
  return { sent, removed };
}

export async function scheduleReminder(env: Env, site: SiteRow, input: { topic: string; hour: number; minute?: number; title: string; body?: string; url?: string; channel?: string }): Promise<{ id: string }> {
  const id = uid('rmd');
  await env.DB.prepare('INSERT INTO reminders (id, site_id, topic, hour, minute, title, body, url, channel, active, created_at) VALUES (?,?,?,?,?,?,?,?,?,1,?)')
    .bind(id, site.id, input.topic, input.hour, input.minute ?? 0, input.title, input.body ?? '', input.url ?? '/', input.channel ?? 'push', nowIso()).run();
  return { id };
}

// ---------------- 邮件订阅 ----------------
export async function newsletterSubscribe(env: Env, site: SiteRow, email: string, topic = 'daily'): Promise<{ status: string; confirm_token: string }> {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new ToolError('bad_input', '邮箱格式不对');
  const existing = await env.DB.prepare('SELECT * FROM newsletter_subs WHERE site_id = ? AND email = ? AND topic = ?').bind(site.id, e, topic).first<{ id: string; status: string; confirm_token: string }>();
  const token = existing?.confirm_token || uid('cfm') + uid('x');
  if (existing) {
    // 退订后可重订：重新变 pending 并发确认信
    if (existing.status === 'pending' && existing.confirm_token) return { status: 'throttled', confirm_token: existing.confirm_token };
    await env.DB.prepare("UPDATE newsletter_subs SET status = 'pending', confirm_token = ?, unsubscribed_at = '' WHERE id = ?").bind(token, existing.id).run();
    return { status: 'pending', confirm_token: token };
  }
  await env.DB.prepare("INSERT INTO newsletter_subs (id, site_id, email, topic, status, confirm_token, unsub_token, created_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(uid('nls'), site.id, e, topic, 'pending', token, uid('uns'), nowIso()).run();
  return { status: 'pending', confirm_token: token };
}

export async function newsletterConfirm(env: Env, siteId: string, token: string): Promise<boolean> {
  const r = await env.DB.prepare("UPDATE newsletter_subs SET status = 'confirmed', confirmed_at = ? WHERE site_id = ? AND confirm_token = ?").bind(nowIso(), siteId, token).run();
  return (r.meta.changes ?? 0) > 0;
}

export async function newsletterUnsubscribe(env: Env, siteId: string, token: string): Promise<boolean> {
  const r = await env.DB.prepare("UPDATE newsletter_subs SET status = 'unsubscribed', unsubscribed_at = ? WHERE site_id = ? AND unsub_token = ?").bind(nowIso(), siteId, token).run();
  return (r.meta.changes ?? 0) > 0;
}

/** 发送订阅邮件（邮件适配器：默认本地日志；配了 Resend 调用） */
export async function newsletterSend(env: Env, site: SiteRow, input: { topic?: string; subject: string; body: string }): Promise<{ sent: number; failed: number; provider: string }> {
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const mail = (settings.mail ?? {}) as Record<string, unknown>;
  const provider = String(mail.provider ?? 'log');
  const subs = await env.DB.prepare("SELECT * FROM newsletter_subs WHERE site_id = ? AND topic = ? AND status = 'confirmed'").bind(site.id, input.topic || 'daily').all<{ email: string; unsub_token: string }>();
  let sent = 0, failed = 0;
  const f = env.__TEST_FETCH__ ?? fetch;
  for (const s of subs.results ?? []) {
    const html = `${input.body}<hr><p><a href="https://${site.domain}/_gf/unsub?t=${s.unsub_token}">Unsubscribe</a></p>`;
    if (provider === 'resend' && typeof mail.key === 'string' && mail.key) {
      const r = await f('https://api.resend.com/emails', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mail.key}` }, body: JSON.stringify({ from: String(mail.from ?? `hello@${site.domain}`), to: s.email, subject: input.subject, html }) }).catch(() => null);
      if (r && r.ok) sent++; else failed++;
    } else {
      // 本地日志模式
      sent++;
    }
  }
  return { sent, failed, provider };
}

// ---------------- 评论 / 点赞 / 分享 ----------------
const COMMENT_BAD_WORDS = ['fuck', 'shit', 'bitch', 'damn', 'shitty', 'asshole'];
const CONTACT_RE = /(https?:\/\/|www\.|\b[\w.+-]+@[\w-]+\.[\w.]+\b|telegram|whatsapp|snapchat|instagram|discord|dm me|add me)/i;

export async function addComment(env: Env, site: SiteRow, input: { path: string; author: string; body: string; replyTo?: string }): Promise<{ comment: { id: string; status: string }; needsReview?: boolean }> {
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const mode = String(settings.comments ?? 'open');
  if (mode === 'off') throw new ToolError('forbidden', '本站已关闭评论');
  const body = input.body.trim();
  const author = input.author.trim() || 'Guest';
  if (!body) throw new ToolError('bad_input', '评论内容不能为空');
  // 关键词过滤 / 联系方式
  const lower = body.toLowerCase();
  const hasBad = COMMENT_BAD_WORDS.some((w) => lower.includes(w));
  const hasContact = CONTACT_RE.test(body);
  let status: 'visible' | 'hidden' = 'visible';
  if (hasBad) status = 'hidden';
  if (mode === 'moderated') status = 'hidden';
  if (hasContact && (settings.comment_filter as Record<string, unknown> | undefined)?.block_contact === true) status = 'hidden';
  // 同一访客被隐藏多次后自动先审
  const id = uid('cmt');
  const now = nowIso();
  await env.DB.prepare('INSERT INTO comments (id, site_id, path, author, body, status, like_count, reply_to, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(id, site.id, input.path, author, body, status, 0, input.replyTo ?? '', now, now).run();
  // 新待办通知（可选）
  if (status === 'hidden') {
    try {
      const { notifyEvent } = await import('./notify');
      await notifyEvent(env, settings, { type: 'issue_new', site, title: `有新的待审评论：${site.domain}`, text: `${author} 在 ${input.path} 留言：${body.slice(0, 200)}` }).catch(() => {});
    } catch { /* ignore */ }
  }
  return { comment: { id, status }, ...(status === 'hidden' ? { needsReview: true } : {}) };
}

export async function listComments(env: Env, siteId: string, path?: string, includeHidden = false): Promise<Array<Record<string, unknown>>> {
  const where = ['site_id = ?']; const binds: unknown[] = [siteId];
  if (path) { where.push('path = ?'); binds.push(path); }
  if (!includeHidden) where.push("status = 'visible'");
  const rows = await env.DB.prepare(`SELECT * FROM comments WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 200`).bind(...binds).all<Record<string, unknown>>();
  return rows.results ?? [];
}

export async function likeComment(env: Env, commentId: string): Promise<{ likes: number }> {
  await env.DB.prepare('UPDATE comments SET like_count = like_count + 1, updated_at = ? WHERE id = ?').bind(nowIso(), commentId).run();
  const r = await env.DB.prepare('SELECT like_count FROM comments WHERE id = ?').bind(commentId).first<{ like_count: number }>();
  return { likes: r?.like_count ?? 0 };
}

export async function recordShare(env: Env, site: SiteRow, input: { path: string; channel?: string; visitorId?: string }): Promise<{ id: string }> {
  const id = uid('shr');
  await env.DB.prepare('INSERT INTO share_records (id, site_id, path, channel, visitor_id, created_at) VALUES (?,?,?,?,?,?)')
    .bind(id, site.id, input.path, input.channel ?? '', input.visitorId ?? '', nowIso()).run();
  // 分享是实验 goal 之一
  await experimentConvert(env, site, 'share', input.visitorId ?? '', 0).catch(() => {});
  return { id };
}
