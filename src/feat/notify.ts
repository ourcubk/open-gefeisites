// P5 通知适配器（8 渠道）+ 待确认队列 + 协作锁
import type { Env, SiteRow } from '../types';
import { nowIso, parseJson, uid, ToolError } from '../types';

export type NotifyChannelType = 'feishu' | 'dingtalk' | 'wecom' | 'slack' | 'discord' | 'telegram' | 'bark' | 'webhook';

export interface NotifyConfig {
  type: NotifyChannelType;
  url?: string;
  token?: string;          // telegram / bark
  chat_id?: string;        // telegram
  secret?: string;         // 钉钉/企微加签
  events?: string[];       // 订阅事件；不写 = 全部
  site_id?: string;        // 站点级通知
}

export interface NotifyEvent {
  type: string;            // publish / publish_blocked / issue_new / order_paid / ticket / weekly / domain ...
  site?: SiteRow;
  title: string;
  text: string;
  url?: string;
}

/** 构造各渠道请求体（纯函数，便于测试） */
export function buildNotifyRequest(cfg: NotifyConfig, ev: NotifyEvent): { url: string; init: RequestInit; okStatus?: number[] } {
  const title = ev.title;
  const text = ev.text + (ev.url ? `\n${ev.url}` : '');
  const full = `${title}\n${text}`;
  switch (cfg.type) {
    case 'feishu':
      return {
        url: cfg.url ?? '',
        init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msg_type: 'text', content: { text: full } }) },
      };
    case 'dingtalk': {
      const sign = cfg.secret ? `&sign=${encodeURIComponent(cfg.secret)}` : '';
      return {
        url: (cfg.url ?? '') + sign,
        init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'text', text: { content: full } }) },
      };
    }
    case 'wecom':
      return {
        url: cfg.url ?? '',
        init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'text', text: { content: full } }) },
      };
    case 'slack':
      return {
        url: cfg.url ?? '',
        init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: full }) },
      };
    case 'discord':
      return {
        url: cfg.url ?? '',
        init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: full.slice(0, 1900) }) },
      };
    case 'telegram':
      return {
        url: `https://api.telegram.org/bot${cfg.token ?? ''}/sendMessage`,
        init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: cfg.chat_id ?? cfg.url ?? '', text: full }) },
      };
    case 'bark':
      // Bark: GET/POST https://api.day.app/<key>/<title>/<body>
      return {
        url: `${(cfg.url ?? 'https://api.day.app').replace(/\/$/, '')}/${cfg.token ?? cfg.url ?? ''}`,
        init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, body: text }) },
      };
    default:
      return {
        url: cfg.url ?? '',
        init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event: ev.type, title, text, url: ev.url ?? '', site: ev.site?.domain ?? '' }) },
      };
  }
}

/** 发送结果判定：按渠道语义（Bark 200 + code 200；Slack 200 纯文本也算成功；HTTP 2xx 兜底） */
export function judgeNotifyResponse(cfg: NotifyConfig, status: number, bodyText: string): { ok: boolean; detail: string } {
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(bodyText || '{}'); } catch { body = {}; }
  if (status < 200 || status >= 300) {
    const err = body.Message ?? body.errmsg ?? body.message ?? body.description ?? bodyText.slice(0, 200);
    return { ok: false, detail: `HTTP ${status}: ${err}` };
  }
  switch (cfg.type) {
    case 'feishu':
      if (body.code !== undefined && body.code !== 0) return { ok: false, detail: `飞书错误码 ${body.code}: ${body.msg ?? ''}` };
      if (body.StatusCode !== undefined && body.StatusCode !== 0) return { ok: false, detail: `飞书错误码 ${body.StatusCode}: ${body.StatusMessage ?? ''}` };
      return { ok: true, detail: '已发送' };
    case 'dingtalk':
      if (body.errcode !== undefined && body.errcode !== 0) return { ok: false, detail: `钉钉错误码 ${body.errcode}: ${body.errmsg ?? ''}` };
      return { ok: true, detail: '已发送' };
    case 'wecom':
      if (body.errcode !== undefined && body.errcode !== 0) return { ok: false, detail: `企微错误码 ${body.errcode}: ${body.errmsg ?? ''}` };
      return { ok: true, detail: '已发送' };
    case 'telegram':
      if (body.ok === false) return { ok: false, detail: `Telegram: ${body.description ?? ''}` };
      return { ok: true, detail: '已发送' };
    case 'bark':
      if (body.code !== undefined && body.code !== 200) return { ok: false, detail: `Bark 错误码 ${body.code}: ${body.message ?? ''}` };
      if (body.code === 200) return { ok: true, detail: '已发送' };
      return { ok: true, detail: '已发送' };
    case 'slack':
      // Slack 成功回 "ok" 或 2xx 纯文本
      if (body.ok === false || (bodyText && bodyText !== 'ok' && body.error)) return { ok: false, detail: `Slack: ${body.error ?? bodyText.slice(0, 100)}` };
      return { ok: true, detail: '已发送' };
    default:
      return { ok: true, detail: '已发送' };
  }
}

export async function sendToChannel(env: Env, cfg: NotifyConfig, ev: NotifyEvent): Promise<{ ok: boolean; detail: string }> {
  const f = env.__TEST_FETCH__ ?? fetch;
  if (!cfg || !cfg.type) return { ok: false, detail: '渠道类型缺失' };
  const req = buildNotifyRequest(cfg, ev);
  if (!req.url) return { ok: false, detail: `渠道 ${cfg.type} 缺少地址` };
  try {
    const res = await f(req.url, req.init);
    const text = await res.text().catch(() => '');
    const j = judgeNotifyResponse(cfg, res.status, text);
    await logNotify(env, ev.site?.id ?? cfg.site_id ?? '', cfg.type, ev.type, j.ok, j.detail);
    return j;
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    await logNotify(env, ev.site?.id ?? cfg.site_id ?? '', cfg.type, ev.type, false, detail);
    return { ok: false, detail };
  }
}

async function logNotify(env: Env, siteId: string, channel: string, event: string, ok: boolean, detail: string): Promise<void> {
  await env.DB.prepare('INSERT INTO notify_log (id, site_id, channel, event, ok, detail, created_at) VALUES (?,?,?,?,?,?,?)')
    .bind(uid('ntf'), siteId, channel, event, ok ? 1 : 0, detail.slice(0, 500), nowIso()).run().catch(() => {});
}

/** 列出站点的通知渠道：站点 settings.notify 优先，其次引擎级 KV notify:channels */
export async function siteChannels(env: Env, settings: Record<string, unknown>): Promise<NotifyConfig[]> {
  const list: NotifyConfig[] = [];
  if (Array.isArray(settings.notify)) {
    for (const n of settings.notify) if (n && typeof n === 'object' && (n as NotifyConfig).type) list.push(n as NotifyConfig);
  }
  const global = await env.KV.get('engine:notify', 'json').catch(() => null) as NotifyConfig[] | null;
  if (Array.isArray(global)) list.push(...global);
  return list;
}

/** 事件分发：过滤 events（不写=全部），并发发送 */
export async function notifyEvent(env: Env, settings: Record<string, unknown>, ev: NotifyEvent): Promise<Array<{ channel: string; ok: boolean; detail: string }>> {
  const chs = await siteChannels(env, settings);
  const out: Array<{ channel: string; ok: boolean; detail: string }> = [];
  for (const c of chs) {
    if (c.events && c.events.length && !c.events.includes(ev.type) && !c.events.includes('*')) continue;
    const r = await sendToChannel(env, c, ev);
    out.push({ channel: c.type, ...r });
  }
  return out;
}

// ---------------- 待确认队列（confirmations） ----------------
export interface ConfirmationRow {
  id: string;
  site_id: string;
  action: string;
  detail: string;
  actor: string;
  status: string;
  result: string;
  created_at: string;
  decided_at: string;
}

export async function createConfirmation(env: Env, siteId: string, action: string, detail: Record<string, unknown>, actor: string): Promise<ConfirmationRow> {
  const row: ConfirmationRow = { id: uid('cfm'), site_id: siteId, action, detail: JSON.stringify(detail), actor, status: 'pending', result: '', created_at: nowIso(), decided_at: '' };
  await env.DB.prepare('INSERT INTO confirmations (id, site_id, action, detail, actor, status, result, created_at, decided_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(row.id, row.site_id, row.action, row.detail, row.actor, row.status, row.result, row.created_at, row.decided_at).run();
  return row;
}

export async function listConfirmations(env: Env, status = 'pending'): Promise<ConfirmationRow[]> {
  const rows = await env.DB.prepare('SELECT * FROM confirmations WHERE status = ? ORDER BY created_at').bind(status).all<ConfirmationRow>();
  return rows.results ?? [];
}

export async function decideConfirmation(env: Env, id: string, approve: boolean): Promise<ConfirmationRow> {
  const row = await env.DB.prepare('SELECT * FROM confirmations WHERE id = ?').bind(id).first<ConfirmationRow>();
  if (!row) throw new ToolError('not_found', `待确认操作 ${id} 不存在`);
  if (row.status !== 'pending') throw new ToolError('conflict', `待确认操作 ${id} 已经处理过（${row.status}）`);
  const status = approve ? 'confirmed' : 'rejected';
  const result = approve ? '已执行' : '已拒绝';
  await env.DB.prepare('UPDATE confirmations SET status=?, result=?, decided_at=? WHERE id=?').bind(status, result, nowIso(), id).run();
  return { ...row, status, result, decided_at: nowIso() };
}

// ---------------- 协作锁（if-match 语义） ----------------
export interface LockCheck { holder: string; matched: string; expires_at: string }

export async function acquireLock(env: Env, siteId: string, resource: string, holder: string, ifMatch?: string | number | null): Promise<{ ok: true } | { ok: false; current: LockCheck | null; diff?: string }> {
  const key = resource;
  const cur = await env.DB.prepare('SELECT * FROM locks WHERE site_id = ? AND resource = ?').bind(siteId, key).first<{ holder: string; matched: string; expires_at: string }>();
  const now = nowIso();
  if (cur && cur.expires_at > now && cur.holder && cur.holder !== holder) {
    // 别人的锁未过期：if-match 必须匹配「当前持锁者记录的版本」（server-side current），否则拒绝
    // ifMatch 语义：调用方读到的版本号；匹配才放行（乐观锁），不匹配 / 没带都拒
    if (ifMatch === undefined || ifMatch === null || String(ifMatch) !== cur.matched) return { ok: false, current: cur };
    return { ok: true };
  }
  await env.DB.prepare('INSERT INTO locks (site_id, resource, holder, matched, expires_at) VALUES (?,?,?,?,?) ON CONFLICT(site_id, resource) DO UPDATE SET holder=excluded.holder, matched=excluded.matched, expires_at=excluded.expires_at')
    .bind(siteId, key, holder, String(ifMatch ?? ''), new Date(Date.now() + 60_000).toISOString()).run();
  return { ok: true };
}

export function lockResource(kind: 'page' | 'theme', path: string): string {
  return `${kind}:${path}`;
}

export function parseNotifyConfigs(raw: unknown): NotifyConfig[] {
  return Array.isArray(raw) ? (raw as NotifyConfig[]).filter((x) => x && typeof x === 'object' && x.type) : [];
}
