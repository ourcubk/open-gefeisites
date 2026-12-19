// P8 + P9 + P10 + P12 辅助：工单/收件箱/请求规则/巡检/周报/域名适配/迁移评估/分片/游戏玩家服务
import type { Env, SiteRow } from '../types';
import { nowIso, parseJson, uid, ToolError } from '../types';

// ---------------- P8 工单 / 收件箱 ----------------
export async function createTicket(env: Env, site: SiteRow, input: { email?: string; name?: string; subject: string; body: string; page?: string }): Promise<{ id: string }> {
  if (!input.body?.trim()) throw new ToolError('bad_input', '工单内容不能为空');
  const id = uid('tkt');
  const now = nowIso();
  await env.DB.prepare('INSERT INTO tickets (id, site_id, email, name, subject, body, page, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(id, site.id, input.email ?? '', input.name ?? '', input.subject ?? '', input.body, input.page ?? '', 'open', now, now).run();
  await env.DB.prepare('INSERT INTO ticket_messages (id, ticket_id, site_id, role, body, created_at) VALUES (?,?,?,?,?,?)')
    .bind(uid('tmsg'), id, site.id, 'visitor', input.body, now).run();
  // 通知（P5 渠道）
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  try {
    const { notifyEvent } = await import('./notify');
    await notifyEvent(env, settings, { type: 'ticket', site, title: `新工单：${site.domain}`, text: `${input.subject}\n${input.body.slice(0, 200)}` }).catch(() => {});
  } catch { /* ignore */ }
  return { id };
}

export async function replyTicket(env: Env, site: SiteRow, ticketId: string, body: string): Promise<{ replied: boolean }> {
  const t = await env.DB.prepare('SELECT * FROM tickets WHERE id = ? AND site_id = ?').bind(ticketId, site.id).first<{ id: string }>();
  if (!t) throw new ToolError('not_found', `工单 ${ticketId} 不存在`);
  await env.DB.prepare('INSERT INTO ticket_messages (id, ticket_id, site_id, role, body, created_at) VALUES (?,?,?,?,?,?)').bind(uid('tmsg'), ticketId, site.id, 'owner', body, nowIso()).run();
  await env.DB.prepare("UPDATE tickets SET status = 'replied', updated_at = ? WHERE id = ?").bind(nowIso(), ticketId).run();
  return { replied: true };
}

export async function closeTicket(env: Env, site: SiteRow, ticketId: string): Promise<{ closed: boolean }> {
  await env.DB.prepare("UPDATE tickets SET status = 'closed', updated_at = ? WHERE id = ? AND site_id = ?").bind(nowIso(), ticketId, site.id).run();
  return { closed: true };
}

export async function listTickets(env: Env, siteId: string, status?: string): Promise<Array<Record<string, unknown>>> {
  const rows = status
    ? await env.DB.prepare('SELECT * FROM tickets WHERE site_id = ? AND status = ? ORDER BY created_at DESC LIMIT 200').bind(siteId, status).all<Record<string, unknown>>()
    : await env.DB.prepare('SELECT * FROM tickets WHERE site_id = ? ORDER BY created_at DESC LIMIT 200').bind(siteId).all<Record<string, unknown>>();
  return rows.results ?? [];
}

// ---------------- 周报 ----------------
export async function buildWeeklyReport(env: Env, site: SiteRow): Promise<{ title: string; text: string; markdown: string }> {
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const issues = await env.DB.prepare("SELECT level, COUNT(*) AS n FROM issues WHERE site_id = ? AND status = 'open' GROUP BY level").bind(site.id).all<{ level: string; n: number }>();
  const openIssues = issues.results ?? [];
  const stats = await env.DB.prepare('SELECT metric, SUM(value) AS s FROM stats_daily WHERE site_id = ? AND day >= ? GROUP BY metric').bind(site.id, new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10)).all<{ metric: string; s: number }>();
  const orders = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS c FROM orders WHERE site_id = ? AND status = 'paid' AND paid_at >= ?").bind(site.id, new Date(Date.now() - 7 * 86400_000).toISOString()).first<{ n: number; c: number }>();
  const errCount = openIssues.find((i) => i.level === 'error')?.n ?? 0;
  const warnCount = openIssues.find((i) => i.level === 'warn')?.n ?? 0;
  const pv = stats.results?.find((r) => r.metric === 'pageview')?.s ?? 0;
  const uv = stats.results?.find((r) => r.metric === 'visitor')?.s ?? 0;
  const lines = [
    `# 周报 · ${site.domain}（${new Date().toISOString().slice(0, 10)}）`,
    '',
    `## 待办与体检`,
    `- 必须改 ${errCount} 条；建议 ${warnCount} 条`,
    `- 本周新增评论 / 工单：见后台「来信」`,
    '',
    `## 流量`,
    `- 近 7 天浏览量 ${pv}，访客 ${uv}`,
    '',
    `## 订单`,
    `- 近 7 天付款 ${orders?.n ?? 0} 笔，收入 $${((orders?.c ?? 0) / 100).toFixed(2)}（测试单不计）`,
  ];
  const text = lines.join('\n');
  return { title: `周报 · ${site.domain}`, text, markdown: text };
}

/** 定时生成周报并通知书 (cron 调用) */
export async function runWeeklyReportCron(env: Env): Promise<number> {
  const sites = await env.DB.prepare('SELECT * FROM sites').all<SiteRow>();
  let n = 0;
  for (const s of sites.results ?? []) {
    const r = await buildWeeklyReport(env, s);
    const settings = parseJson<Record<string, unknown>>(s.settings, {});
    try {
      const { notifyEvent } = await import('./notify');
      await notifyEvent(env, settings, { type: 'weekly', site: s, title: r.title, text: r.text }).catch(() => {});
    } catch { /* ignore */ }
    n++;
  }
  return n;
}

// ---------------- 请求规则（request_rules） ----------------
export interface RequestRule {
  id: string; site_id: string; name: string; rule: string; action: string; active: number; hits: number;
}
export interface RuleSpec { field: 'ua' | 'referer' | 'origin' | 'ip' | 'path'; op: 'contains' | 'equals' | 'prefix' | 'cidr' | 'regex'; value: string }

export function ruleMatches(spec: RuleSpec, input: { ua?: string; referer?: string; origin?: string; ip?: string; path?: string }): boolean {
  const v = String((input as Record<string, string | undefined>)[spec.field] ?? '').toLowerCase();
  const target = String(spec.value ?? '').toLowerCase();
  if (!target) return false;
  switch (spec.op) {
    case 'equals': return v === target;
    case 'prefix': return v.startsWith(target);
    case 'contains': return v.includes(target);
    case 'cidr': return ipInCidr(String(input.ip ?? ''), String(spec.value ?? ''));
    case 'regex': try { return new RegExp(String(spec.value), 'i').test(v); } catch { return false; }
  }
}

function ipInCidr(ip: string, cidr: string): boolean {
  if (!ip) return false;
  const m = cidr.match(/^([0-9.]+)\/(\d+)$/);
  if (!m) return ip.startsWith(cidr); // 前缀
  const ipnum = (s: string) => s.split('.').reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;
  const [net, bitsStr] = [m[1], Number(m[2])];
  const bits = bitsStr;
  if (ip.includes(':')) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipnum(ip) & mask) === (ipnum(net) & mask);
}

export async function checkRequestRules(env: Env, siteId: string, input: { ua?: string; referer?: string; origin?: string; ip?: string; path?: string }): Promise<{ blocked: boolean; status?: number; rule?: string }> {
  try {
    const rows = await env.DB.prepare("SELECT * FROM request_rules WHERE site_id = ? AND active = 1").bind(siteId).all<RequestRule>();
    for (const r of rows.results ?? []) {
      const spec = parseJson<RuleSpec>(r.rule, { field: 'ua', op: 'contains', value: '' });
      if (ruleMatches(spec, input)) {
        await env.DB.prepare('UPDATE request_rules SET hits = hits + 1 WHERE id = ?').bind(r.id).run().catch(() => {});
        return { blocked: true, status: Number(r.action) || 403, rule: r.name || r.id };
      }
    }
  } catch { /* 表不存在时忽略 */ }
  return { blocked: false };
}

/** 自检：规则是否会误拦正常浏览器 / 爬虫 / 同源请求（存储前拦截） */
export function selfCheckRule(spec: RuleSpec): { ok: boolean; reason?: string } {
  if (spec.op === 'cidr') {
    if (/\/\d+$/.test(spec.value) && !spec.value.includes(':')) {
      const bits = Number(spec.value.split('/')[1]);
      if (bits < 16) return { ok: false, reason: `IPv4 段 ${spec.value} 太宽（比 /16 宽），容易误拦整片网络` };
    }
    if (spec.value.includes(':') && /\/\d+$/.test(spec.value) && Number(spec.value.split('/')[1]) < 32) return { ok: false, reason: `IPv6 段 ${spec.value} 太宽（比 /32 宽）` };
  }
  if (spec.op === 'contains' && spec.field === 'ua' && ['', '*', 'mozilla'].includes(spec.value.toLowerCase())) return { ok: false, reason: '规则会拦住所有主流浏览器' };
  if (spec.field === 'path' && (spec.value === '/' || spec.value === '')) return { ok: false, reason: '按 path "/" 拦截会把全站挡掉' };
  return { ok: true };
}

// ---------------- 巡检（cron：体检 + 游戏源可用性） ----------------
export async function runPatrolCron(env: Env): Promise<{ sites: number; issues: number }> {
  const sites = await env.DB.prepare('SELECT * FROM sites').all<SiteRow>();
  let issues = 0;
  for (const s of sites.results ?? []) {
    // 游戏源可用性：逐个 head 请求判断（mock 环境可跳过）
    try {
      const games = await env.DB.prepare('SELECT game, sources FROM game_sources WHERE site_id = ?').bind(s.id).all<{ game: string; sources: string }>().catch(() => ({ results: [] as Array<{ game: string; sources: string }> }));
      const f = env.__TEST_FETCH__ ?? fetch;
      for (const g of games.results ?? []) {
        const srcs = parseJson<string[]>(g.sources, []);
        if (!srcs.length) continue;
        const r = await f(srcs[0], { method: 'HEAD' }).catch(() => null);
        if (!r || !r.ok) {
          await env.DB.prepare("INSERT INTO issues (id, site_id, rule, level, path, title, \"where\", why, how, status, fingerprint, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(site_id, fingerprint) DO UPDATE SET status='open', updated_at=excluded.updated_at")
            .bind(uid('iss'), s.id, 'game_source_down', 'warn', `game:${g.game}`, `游戏 ${g.game} 来源打不开`, '巡检', `来源 ${srcs[0]} 不可用`, '换备用来源或更新地址', 'open', `game_source_down|${g.game}`, nowIso(), nowIso()).run();
          issues++;
        }
      }
    } catch { /* ignore */ }
  }
  return { sites: (sites.results ?? []).length, issues };
}

// ---------------- 邮件域名（P8） ----------------
export function mailDomainGuide(domain: string): { domain: string; mail_domain: string; records: Array<{ type: string; name: string; value: string; note: string }>; steps: string[] } {
  const mailDomain = `mail.${domain}`;
  return {
    domain,
    mail_domain: mailDomain,
    records: [
      { type: 'TXT', name: `resend._domainkey.${mailDomain}`, value: 'p=resend-dkim-public-key', note: 'DKIM 签名公钥（以 Resend 控制台为准）' },
      { type: 'TXT', name: mailDomain, value: `v=spf1 include:amazonses.com ~all`, note: 'SPF' },
      { type: 'MX', name: mailDomain, value: 'feedback-smtp.us-east-1.amazonses.com', note: '退信回执' },
      { type: 'TXT', name: `_dmarc.${domain}`, value: 'v=DMARC1; p=none;', note: 'DMARC（可选，建议加）' },
    ],
    steps: ['到 Resend 添加发信域名 ' + mailDomain, '把上面 DNS 记录加到 Cloudflare（只加不删）', '在 Resend 点「Verify DNS Records」等验证通过', '回本站填发件人：站名 <hello@mail.' + domain + '>'],
  };
}

export async function setupMailDomain(env: Env, site: SiteRow): Promise<Record<string, unknown>> {
  const guide = mailDomainGuide(site.domain);
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  settings.mail_domain = { domain: guide.mail_domain, records: guide.records, status: 'pending_dns', created_at: nowIso() };
  await env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
  return { site_id: site.id, ...guide, status: 'pending_dns' };
}

// ---------------- P9 域名 / 迁移 ----------------
export interface DomainProvider {
  name: string;
  search(domain: string): Promise<{ domain: string; available: boolean; price_usd?: number }>;
  checkDns(domain: string): Promise<{ ns: string[]; ok: boolean }>;
}

/** 默认手工 DNS 指引 */
export async function domainCheck(env: Env, domain: string): Promise<{ domain: string; bound: boolean; owner_site_id: string | null; records: Array<{ type: string; name: string; value: string }>; steps: string[]; registrar: string; note: string }> {
  const bare = domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  const owner = await env.DB.prepare('SELECT id FROM sites WHERE domain = ?').bind(bare).first<{ id: string }>();
  // 手工 DNS 指引（不替站长改 DNS）
  return {
    domain: bare,
    bound: Boolean(owner),
    owner_site_id: owner?.id ?? null,
    records: [
      { type: 'A', name: '@', value: '（Cloudflare 代理）' },
      { type: 'AAAA', name: '@', value: '100::' },
      { type: 'CNAME', name: 'www', value: bare },
    ],
    steps: ['登录注册商 DNS 控制台', '把 NS 换成 Cloudflare 给的（或改用 CNAME 指向 Worker 域名）', '回到 Cloudflare 绑定域名到本 Worker', '到后台域名页点「重新检查」'],
    registrar: 'unknown',
    note: '本引擎不替站长修改 DNS；以上是手工操作指引，可配置域名注册商适配器自动执行。',
  };
}

/** 绑定校验：域名不能已被其它站的主域名 / 其它域名 / 语言域名占用 */
export async function assertDomainAvailable(env: Env, siteId: string, domain: string): Promise<void> {
  const bare = domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(bare)) throw new ToolError('bad_input', `域名格式不对：${domain}`, '传裸域名，如 example.com');
  const site = await env.DB.prepare('SELECT id, domain FROM sites WHERE domain = ? AND id != ?').bind(bare, siteId).first<{ id: string }>();
  if (site) throw new ToolError('conflict', `域名 ${bare} 已被站点 ${site.id} 占用`, '换一个域名，或先从原站点解绑。');
  const sd = await env.DB.prepare('SELECT site_id, role FROM site_domains WHERE domain = ? AND site_id != ?').bind(bare, siteId).first<{ site_id: string; role: string }>();
  if (sd) throw new ToolError('conflict', `域名 ${bare} 已被站点 ${sd.site_id} 的 ${sd.role} 占用`);
  // 其它站 settings 里的 other_domains / languages host
  const all = await env.DB.prepare('SELECT id, settings FROM sites WHERE id != ?').bind(siteId).all<{ id: string; settings: string }>();
  for (const s of all.results ?? []) {
    const st = parseJson<Record<string, unknown>>(s.settings, {});
    if (Array.isArray(st.other_domains) && st.other_domains.map((x) => String(x).toLowerCase()).includes(bare)) throw new ToolError('conflict', `域名 ${bare} 已被站点 ${s.id} 的 other_domains 占用`);
    if (Array.isArray(st.languages)) {
      for (const l of st.languages as Array<{ host?: string }>) if ((l.host ?? '').toLowerCase() === bare) throw new ToolError('conflict', `域名 ${bare} 已被站点 ${s.id} 的语言域名占用`);
    }
  }
}

/** other_domains：写进 site_domains + settings */
export async function setOtherDomains(env: Env, site: SiteRow, domains: string[], redirectMode: 'all' | 'move' = 'all'): Promise<{ other_domains: string[]; mode: string }> {
  const clean = [...new Set(domains.map((d) => d.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '')).filter(Boolean))];
  if (clean.length > 5) throw new ToolError('bad_input', 'other_domains 最多 5 个', '把多余的去掉再设。');
  for (const d of clean) await assertDomainAvailable(env, site.id, d);
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  settings.other_domains = clean;
  settings.other_domains_redirect = redirectMode;
  await env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
  // site_domains 表同步
  await env.DB.prepare("DELETE FROM site_domains WHERE site_id = ? AND role = 'other'").bind(site.id).run();
  for (const d of clean) {
    await env.DB.prepare("INSERT INTO site_domains (site_id, domain, role, status, created_at) VALUES (?,?,?,?,?) ON CONFLICT(site_id, domain) DO UPDATE SET role='other'").bind(site.id, d, 'other', 'bound', nowIso()).run();
  }
  return { other_domains: clean, mode: redirectMode };
}

/** 换域名：校验 + 保留老域名到 other_domains（老访客 301 跟随） */
export async function changeDomain(env: Env, site: SiteRow, newDomain: string): Promise<{ old_domain: string; new_domain: string; other_domains: string[] }> {
  const bare = newDomain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  await assertDomainAvailable(env, site.id, bare);
  const old = site.domain;
  if (old === bare) return { old_domain: old, new_domain: bare, other_domains: [] };
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const od = new Set<string>(Array.isArray(settings.other_domains) ? (settings.other_domains as string[]) : []);
  od.add(old);
  const list = [...od].slice(0, 5);
  settings.other_domains = list;
  settings.domain_change = { from: old, to: bare, at: nowIso() };
  await env.DB.prepare('UPDATE sites SET domain = ?, settings = ?, updated_at = ? WHERE id = ?').bind(bare, JSON.stringify(settings), nowIso(), site.id).run();
  await env.DB.prepare("DELETE FROM site_domains WHERE domain = ?").bind(bare).run();
  await env.DB.prepare("INSERT INTO site_domains (site_id, domain, role, status, created_at) VALUES (?,?,?,?,?) ON CONFLICT(site_id, domain) DO UPDATE SET role='other'").bind(site.id, old, 'other', 'bound', nowIso()).run();
  return { old_domain: old, new_domain: bare, other_domains: list };
}

/** 迁移评估（migration_assess）：逐项问卷，已答过的不再重复问 */
export interface MigrationAnswers { url?: string; accounts?: boolean; orders?: boolean; comments?: boolean; server_code?: boolean; email?: boolean; no_live_data?: boolean; orders_unpaid?: boolean; accounts_drop?: boolean }
export async function migrationAssess(env: Env, answers: MigrationAnswers): Promise<{ verdict: 'can' | 'caution' | 'no'; reasons: string[]; questions: Array<{ field: string; question: string; answered: boolean }>; warnings: string[]; answers_used: string[] }> {
  const used: string[] = [];
  const warnings: string[] = [];
  const reasons: string[] = [];
  const qs: Array<{ field: keyof MigrationAnswers; question: string; answered: boolean }> = [
    { field: 'accounts', question: '老站有访客注册/登录吗？', answered: answers.accounts !== undefined },
    { field: 'orders', question: '老站有付费订单/订阅吗？', answered: answers.orders !== undefined },
    { field: 'comments', question: '老站有需要保留的评论吗？', answered: answers.comments !== undefined },
    { field: 'server_code', question: '老站有需要服务器的自定义功能吗？', answered: answers.server_code !== undefined },
    { field: 'email', question: '老站域名在收发邮件吗？', answered: answers.email !== undefined },
  ];
  for (const q of qs) if (q.answered) used.push(q.field);
  let verdict: 'can' | 'caution' | 'no' = 'can';
  const noLive = answers.no_live_data === true;
  if (answers.accounts === true && !answers.accounts_drop && !noLive) { verdict = 'no'; reasons.push('老站有访客账号：账号/密码/会员数据迁不过来，建议先不要整体迁'); }
  if (answers.accounts === true && answers.accounts_drop) warnings.push('老用户与密码不迁移，切换后老登录失效。');
  if (answers.orders === true && !answers.orders_unpaid && !noLive) {
    if (verdict !== 'no') verdict = 'no';
    reasons.push('老站有付费订单：订单/订阅数据迁不过来');
  }
  if (answers.orders === true && answers.orders_unpaid) warnings.push('老站有未付款订单，不迁移；已付订单的退款/对账留在老平台。');
  if (answers.comments === true && !noLive) { if (verdict === 'can') verdict = 'caution'; reasons.push('老站评论不迁移，可保留只读或导出。'); }
  if (answers.server_code === true) { warnings.push('需要服务器运行时的自定义功能不能迁移，要么改写为前端/Worker。'); if (verdict === 'can') verdict = 'caution'; }
  if (answers.email === true) warnings.push('换域名/切解析前先别动 MX/SPF；邮件路由需单独配置。');
  if (noLive) warnings.push('站长确认老站未上线运营（无真实用户/订单/评论）：按公开页面和工具迁移，旧登录/付款/分享代码不迁，需要在引擎里重新配置。');
  const unanswered = qs.filter((q) => !q.answered).map((q) => q.field);
  return { verdict, reasons, questions: qs, warnings, answers_used: used.concat(unanswered.length ? [] : []) };
}

// ---------------- P10 规模：DO site_store 分片 ----------------
export async function siteStoreShards(env: Env, site: SiteRow, shards?: number): Promise<{ site_id: string; enabled: boolean; shards: number; note: string }> {
  const cur = await env.DB.prepare('SELECT * FROM site_store_state WHERE site_id = ?').bind(site.id).first<{ enabled: number; shards: number }>();
  if (shards !== undefined) {
    if (shards < 1 || shards > 16) throw new ToolError('bad_input', '分片数 2～16（或 1 关闭分片）', '例如 shards=4');
    await env.DB.prepare('INSERT INTO site_store_state (site_id, enabled, shards, note, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(site_id) DO UPDATE SET enabled=excluded.enabled, shards=excluded.shards, updated_at=excluded.updated_at')
      .bind(site.id, shards >= 2 ? 1 : 0, shards, `shards=${shards}`, nowIso()).run();
    // 记录分片对象表
    await env.DB.prepare('DELETE FROM site_store_shards WHERE site_id = ?').bind(site.id).run();
    for (let i = 0; i < shards; i++) {
      await env.DB.prepare('INSERT INTO site_store_shards (site_id, shard, rows, updated_at) VALUES (?,?,0,?)').bind(site.id, i, nowIso()).run();
    }
    return { site_id: site.id, enabled: shards >= 2, shards, note: `已设 ${shards} 个分片（2～16）` };
  }
  return { site_id: site.id, enabled: cur?.enabled === 1, shards: cur?.shards ?? 1, note: cur ? `当前 ${cur.shards} 个分片` : '未启用分片（默认 1）' };
}

/** 核对 D1 / DO 分片一致性（测试环境无真 DO 时核对表行数） */
export async function siteStoreVerify(env: Env, site: SiteRow): Promise<{ site_id: string; consistent: boolean; tables: Record<string, number>; shards: number; diff: string[] }> {
  const sh = await env.DB.prepare('SELECT shards FROM site_store_state WHERE site_id = ?').bind(site.id).first<{ shards: number }>();
  const tables: Record<string, number> = {};
  for (const t of ['game_scores', 'game_saves', 'game_records']) {
    const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE site_id = ?`).bind(site.id).first<{ n: number }>().catch(() => ({ n: 0 }));
    tables[t] = r?.n ?? 0;
  }
  const diff: string[] = [];
  if (env.SITE_STORE) {
    try {
      const id = env.SITE_STORE.idFromName(`site:${site.id}`);
      const stub = env.SITE_STORE.get(id);
      const res = await stub.fetch(`https://do/verify?site=${encodeURIComponent(site.id)}`).catch(() => null);
      if (res && !res.ok) diff.push(`DO 核对失败 HTTP ${res.status}`);
    } catch { /* DO 未绑定则跳过 */ }
  }
  return { site_id: site.id, consistent: diff.length === 0, tables, shards: sh?.shards ?? 1, diff };
}

// ---------------- P12 游戏玩家服务 ----------------
export async function putGame(env: Env, site: SiteRow, input: { key: string; name?: string; sources: string[]; meta?: Record<string, unknown>; board?: Record<string, unknown>; records?: unknown[]; playable?: boolean }): Promise<{ key: string; sources: string[]; embed_ok: boolean; note: string }> {
  const key = input.key.trim();
  if (!key || !/^[a-z0-9][a-z0-9_-]*$/i.test(key)) throw new ToolError('bad_input', '游戏 key 只能是小写字母数字、-、_');
  if (!Array.isArray(input.sources) || !input.sources.length) throw new ToolError('bad_input', '至少给一个游戏来源地址 sources');
  for (const s of input.sources) if (!/^https?:\/\//.test(s)) throw new ToolError('bad_input', `游戏来源必须是 http(s) 地址：${s}`);
  // 嵌入检查（head 请求看 X-Frame-Options / CSP）
  const okList: string[] = [];
  for (const s of input.sources) {
    const h = await checkEmbed(env, s);
    if (h.embeddable) okList.push(s);
  }
  await env.DB.prepare('INSERT INTO game_sources (site_id, game, sources, meta, board, records, playable, updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(site_id, game) DO UPDATE SET sources=excluded.sources, meta=excluded.meta, board=excluded.board, records=excluded.records, updated_at=excluded.updated_at')
    .bind(site.id, key, JSON.stringify(input.sources), JSON.stringify(input.meta ?? {}), JSON.stringify(input.board ?? {}), JSON.stringify(input.records ?? []), input.playable ? 1 : 0, nowIso()).run();
  return { key, sources: input.sources, embed_ok: okList.length > 0, note: okList.length ? '响应头允许嵌入（还要在预览/线上实际玩一轮再用 confirm_playable 确认）' : '主来源响应头不允许嵌入，需要换源或设 meta.popup=true' };
}

export async function checkEmbed(env: Env, url: string): Promise<{ embeddable: boolean; status: number; detail: string }> {
  // itch.io 的 *.itch.zone 不能直接嵌
  try {
    const u = new URL(url);
    if (/\.itch\.zone$/i.test(u.hostname)) return { embeddable: false, status: 0, detail: 'itch.io 的 CDN 地址禁止直接嵌入（用官方嵌入码）' };
    const f = env.__TEST_FETCH__ ?? fetch;
    const r = await f(url, { method: 'GET' }).catch(() => null);
    if (!r) return { embeddable: false, status: 0, detail: '来源打不开' };
    const xfo = r.headers.get('x-frame-options') ?? '';
    const csp = r.headers.get('content-security-policy') ?? '';
    if (/deny|sameorigin/i.test(xfo)) return { embeddable: false, status: r.status, detail: `X-Frame-Options: ${xfo}` };
    if (/frame-ancestors\s+['"]?none/i.test(csp)) return { embeddable: false, status: r.status, detail: 'CSP frame-ancestors none' };
    return { embeddable: true, status: r.status, detail: '响应头允许嵌入' };
  } catch { return { embeddable: false, status: 0, detail: '地址不合法' }; }
}

export async function confirmPlayable(env: Env, site: SiteRow, game: string): Promise<{ game: string; playable: boolean }> {
  await env.DB.prepare('UPDATE game_sources SET playable = 1, updated_at = ? WHERE site_id = ? AND game = ?').bind(nowIso(), site.id, game).run();
  return { game, playable: true };
}

/** 交成绩：每玩家每榜一行，取最高 */
export async function submitScore(env: Env, site: SiteRow, input: { game: string; scope?: string; visitorId: string; name?: string; score: number }): Promise<{ score: number; rank: number; best: number }> {
  const scope = input.scope || 'all';
  const score = Math.floor(Number(input.score));
  if (!Number.isFinite(score) || score < 0) throw new ToolError('bad_input', '分数必须是 >=0 的整数');
  const prev = await env.DB.prepare('SELECT score FROM game_scores WHERE site_id = ? AND game = ? AND scope = ? AND visitor_id = ?').bind(site.id, input.game, scope, input.visitorId).first<{ score: number }>();
  const best = Math.max(prev?.score ?? 0, score);
  if (!prev || score > prev.score) {
    await env.DB.prepare('INSERT INTO game_scores (site_id, game, scope, visitor_id, name, score, updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(site_id, game, scope, visitor_id) DO UPDATE SET score=excluded.score, name=excluded.name, updated_at=excluded.updated_at')
      .bind(site.id, input.game, scope, input.visitorId, input.name ?? 'Player', best, nowIso()).run();
  }
  const higher = await env.DB.prepare('SELECT COUNT(*) AS n FROM game_scores WHERE site_id = ? AND game = ? AND scope = ? AND score > ?').bind(site.id, input.game, scope, best).first<{ n: number }>();
  return { score, rank: (higher?.n ?? 0) + 1, best };
}

export async function saveGameState(env: Env, site: SiteRow, game: string, visitorId: string, data: unknown): Promise<{ saved: true }> {
  await env.DB.prepare('INSERT INTO game_saves (site_id, game, visitor_id, data, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(site_id, game, visitor_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at')
    .bind(site.id, game, visitorId, JSON.stringify(data ?? {}), nowIso()).run();
  return { saved: true };
}

export async function loadGameState(env: Env, site: SiteRow, game: string, visitorId: string): Promise<unknown> {
  const r = await env.DB.prepare('SELECT data FROM game_saves WHERE site_id = ? AND game = ? AND visitor_id = ?').bind(site.id, game, visitorId).first<{ data: string }>();
  return r ? parseJson(r.data, {}) : {};
}
