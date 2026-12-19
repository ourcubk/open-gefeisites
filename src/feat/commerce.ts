// P6：会员 / 积分 / 订单 / 订阅 / AI 工具（收款：Stripe / PayPal / custom 自建协议）
// 设计：协议按 docs/custom-pay.md；Stripe/PayPal 走外部接口（测试用 __TEST_FETCH__ mock），所有写操作幂等
import type { Env, SiteRow } from '../types';
import { nowIso, parseJson, uid, sha256Hex, ToolError } from '../types';

export interface PlanDef {
  key: string;
  name?: string;
  description?: string;
  price_cents: number;
  currency?: string;
  credits?: number;
  period?: 'one_time' | 'week' | 'month' | 'year';
  expire_days?: number;
  guest?: boolean;
  active?: boolean;
  provider_price_id?: string;
}

export interface CreditBalance { free: number; pack: number; plan: number; total: number }

// ---------------- 会员 ----------------
export async function hashPassword(pw: string, salt = uid('s')): Promise<string> {
  const h = await sha256Hex(`${salt}:${pw}`);
  return `s2:${salt}:${h}`;
}
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 3) return false;
  const [, salt, hash] = parts;
  return (await sha256Hex(`${salt}:${pw}`)) === hash;
}

export interface MemberRow {
  id: string; site_id: string; email: string; name: string; password_hash: string; google_sub: string;
  email_verified: number; visitor_id: string; banned: number; created_at: string; login_at: string; deleted_at: string | null;
}

export async function signupMember(env: Env, site: SiteRow, email: string, password?: string, name?: string): Promise<{ member: MemberRow }> {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new ToolError('bad_input', '邮箱格式不对', '例如 you@example.com');
  const existing = await env.DB.prepare('SELECT * FROM members WHERE site_id = ? AND email = ?').bind(site.id, e).first<MemberRow>();
  if (existing && !existing.deleted_at) throw new ToolError('conflict', `邮箱 ${e} 已注册`, '直接登录，或换一个邮箱。');
  const now = nowIso();
  const id = uid('mem');
  const pwHash = password ? await hashPassword(password) : '';
  await env.DB.prepare('INSERT INTO members (id, site_id, email, name, password_hash, email_verified, created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET deleted_at=NULL, email=excluded.email, name=excluded.name, password_hash=excluded.password_hash, created_at=excluded.created_at')
    .bind(id, site.id, e, name ?? e.split('@')[0], pwHash, password ? 1 : 0, now).run().catch(async () => {
      // 老行（软删）复活
      await env.DB.prepare('UPDATE members SET deleted_at = NULL, password_hash = ?, name = ?, created_at = ? WHERE site_id = ? AND email = ?').bind(pwHash, name ?? e.split('@')[0], now, site.id, e).run();
    });
  const member = await env.DB.prepare('SELECT * FROM members WHERE site_id = ? AND email = ?').bind(site.id, e).first<MemberRow>();
  if (!member) throw new ToolError('internal_error', '注册失败');
  // 注册积分（若配置了 credits.signup_bonus / free_per_day）
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const cr = (settings.credits ?? {}) as Record<string, unknown>;
  const bonus = Number(cr.signup_bonus ?? 0) || 0;
  if (bonus > 0) await grantCredits(env, site, member.id, bonus, 'free', 'signup', '注册赠送');
  return { member };
}

export async function loginMember(env: Env, site: SiteRow, email: string, password: string): Promise<{ token: string; member: MemberRow }> {
  const e = email.trim().toLowerCase();
  const m = await env.DB.prepare('SELECT * FROM members WHERE site_id = ? AND email = ? AND deleted_at IS NULL').bind(site.id, e).first<MemberRow>();
  if (!m || !m.password_hash || !(await verifyPassword(password, m.password_hash))) {
    throw new ToolError('bad_input', '邮箱或密码不对', '请检查后重试。');
  }
  return { token: await createSession(env, site, m), member: m };
}

export async function createSession(env: Env, site: SiteRow, m: MemberRow): Promise<string> {
  const token = uid('tok') + uid('t');
  const hash = await sha256Hex(token);
  await env.DB.prepare('INSERT INTO member_sessions (token, site_id, member_id, expires_at, created_at) VALUES (?,?,?,?,?)')
    .bind(hash, site.id, m.id, new Date(Date.now() + 30 * 86400_000).toISOString(), nowIso()).run();
  await env.DB.prepare('UPDATE members SET login_at = ? WHERE id = ?').bind(nowIso(), m.id).run().catch(() => {});
  return token;
}

export async function memberFromToken(env: Env, site: SiteRow, token: string): Promise<MemberRow | null> {
  if (!token) return null;
  const hash = await sha256Hex(token);
  const s = await env.DB.prepare('SELECT member_id FROM member_sessions WHERE token = ?').bind(hash).first<{ member_id: string }>();
  if (!s) return null;
  return env.DB.prepare('SELECT * FROM members WHERE id = ? AND site_id = ? AND deleted_at IS NULL').bind(s.member_id, site.id).first<MemberRow>();
}

export async function deleteMember(env: Env, site: SiteRow, memberId: string): Promise<{ deleted: boolean }> {
  await env.DB.prepare('UPDATE members SET deleted_at = ? WHERE id = ? AND site_id = ?').bind(nowIso(), memberId, site.id).run();
  await env.DB.prepare('DELETE FROM member_sessions WHERE member_id = ?').bind(memberId).run().catch(() => {});
  return { deleted: true };
}

// ---------------- 积分 ----------------
export async function creditBalance(env: Env, siteId: string, memberId: string): Promise<CreditBalance> {
  // 三类桶：free（含 signup/daily/checkin，以及所有消费与退款收回）、pack（积分包）、plan（订阅）
  const rows = await env.DB.prepare('SELECT kind, SUM(delta) AS s FROM credit_ledger WHERE site_id = ? AND member_id = ? GROUP BY kind').bind(siteId, memberId).all<{ kind: string; s: number }>();
  const b: CreditBalance = { free: 0, pack: 0, plan: 0, total: 0 };
  for (const r of rows.results ?? []) {
    const n = Number(r.s) || 0;
    if (r.kind === 'pack') b.pack += n;
    else if (r.kind === 'plan') b.plan += n;
    // free / signup / daily / checkin / spend / refund / clawback / expire 都归 free 桶（负值自然扣减）
    else b.free += n;
  }
  // 退款收回 clawback 为负值已计入；若 free 桶不够，用 pack/plan 补扣（保持三类桶非负口径）
  if (b.free < 0) {
    let left = -b.free;
    const takePack = Math.min(Math.max(b.pack, 0), left); b.pack -= takePack; left -= takePack;
    const takePlan = Math.min(Math.max(b.plan, 0), left); b.plan -= takePlan; left -= takePlan;
    b.free = 0;
  }
  b.total = b.free + b.pack + b.plan;
  return b;
}

export async function grantCredits(env: Env, site: SiteRow, memberId: string, amount: number, kind: string, ref: string, note = '', expiresAt = ''): Promise<CreditBalance> {
  if (amount <= 0) return creditBalance(env, site.id, memberId);
  await env.DB.prepare('INSERT INTO credit_ledger (id, site_id, member_id, delta, kind, ref, note, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(uid('crd'), site.id, memberId, amount, kind, ref, note, expiresAt, nowIso()).run();
  return creditBalance(env, site.id, memberId);
}

/** 扣积分：按 credits.order 顺序（默认 free → pack → plan）；不够报错 */
export async function spendCredits(env: Env, site: SiteRow, memberId: string, amount: number, reason: string): Promise<CreditBalance> {
  const bal = await creditBalance(env, site.id, memberId);
  if (bal.total < amount) throw new ToolError('bad_input', `积分不足：需要 ${amount}，当前 ${bal.total}`, `先购买积分包或在页面签到领积分。`);
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const cr = (settings.credits ?? {}) as Record<string, unknown>;
  const order = Array.isArray(cr.order) && (cr.order as string[]).length ? (cr.order as string[]) : ['free', 'pack', 'plan'];
  let left = amount;
  for (const b of order) {
    if (left <= 0) break;
    const avail = b === 'free' ? bal.free : b === 'pack' ? bal.pack : bal.plan;
    if (avail <= 0) continue;
    const take = Math.min(avail, left);
    await env.DB.prepare('INSERT INTO credit_ledger (id, site_id, member_id, delta, kind, ref, note, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .bind(uid('crd'), site.id, memberId, -take, b === 'free' ? 'free' : b === 'pack' ? 'pack' : 'plan', reason, `消费：${reason}`, nowIso()).run();
    left -= take;
  }
  return creditBalance(env, site.id, memberId);
}

/** 每日签到（连续奖励） */
export async function checkin(env: Env, site: SiteRow, memberId: string): Promise<{ day: number; streak: number; credits: number; balance: CreditBalance }> {
  const today = new Date().toISOString().slice(0, 10);
  const already = await env.DB.prepare('SELECT * FROM checkin_days WHERE site_id = ? AND member_id = ? AND day = ?').bind(site.id, memberId, today).first();
  if (already) return { day: 0, streak: 0, credits: 0, balance: await creditBalance(env, site.id, memberId) };
  const y = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
  const prev = await env.DB.prepare('SELECT streak FROM checkin_days WHERE site_id = ? AND member_id = ? AND day = ?').bind(site.id, memberId, y).first<{ streak: number }>();
  const streak = prev ? prev.streak + 1 : 1;
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const cr = (settings.credits ?? {}) as Record<string, unknown>;
  const schedule = Array.isArray(cr.checkin_schedule) ? (cr.checkin_schedule as number[]) : [];
  const base = Number(cr.checkin_credits ?? 1) || 1;
  const bonus = schedule.length ? Number(schedule[(streak - 1) % schedule.length] ?? 0) || 0 : 0;
  const credits = base + bonus;
  await env.DB.prepare('INSERT INTO checkin_days (site_id, member_id, day, streak, credits, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(site_id, member_id, day) DO NOTHING').bind(site.id, memberId, today, streak, credits, nowIso()).run();
  const balance = await grantCredits(env, site, memberId, credits, 'daily', `checkin:${today}`, `签到第 ${streak} 天`);
  return { day: 1, streak, credits, balance };
}

// ---------------- 订单 / 订阅 ----------------
export interface OrderRow {
  id: string; site_id: string; member_id: string; email: string; kind: string; key: string; provider: string;
  provider_order_id: string; amount_cents: number; currency: string; credits_given: number; status: string;
  test: number; refunded_cents: number; paid_at: string; created_at: string; updated_at: string;
}

function planList(settings: Record<string, unknown>, role: 'product' | 'plan'): PlanDef[] {
  const raw = role === 'product' ? settings.products : settings.plans;
  if (!Array.isArray(raw)) return [];
  return (raw as PlanDef[]).map((p, i) => ({ ...p, key: String(p.key ?? `p${i}`), price_cents: Number(p.price_cents ?? 0) || 0, currency: String(p.currency ?? 'usd').toLowerCase() }));
}

export async function createOrder(env: Env, site: SiteRow, input: { memberId?: string; email?: string; role: 'product' | 'plan'; key: string; provider: string; test?: boolean }): Promise<{ order: OrderRow; checkout_url: string }> {
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const def = planList(settings, input.role).find((p) => p.key === input.key);
  if (!def) throw new ToolError('not_found', `${input.role === 'product' ? '积分包' : '套餐'} ${input.key} 不存在`, `现有：${planList(settings, input.role).map((p) => p.key).join('、') || '无'}`);
  const now = nowIso();
  const order: OrderRow = {
    id: uid('ord'), site_id: site.id, member_id: input.memberId ?? '', email: input.email ?? '', kind: input.role, key: input.key,
    provider: input.provider, provider_order_id: '', amount_cents: def.price_cents, currency: def.currency ?? 'usd',
    credits_given: 0, status: 'pending', test: input.test ? 1 : 0, refunded_cents: 0, paid_at: '', created_at: now, updated_at: now,
  };
  await env.DB.prepare('INSERT INTO orders (id, site_id, member_id, email, kind, key, provider, provider_order_id, amount_cents, currency, credits_given, status, test, refunded_cents, paid_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(order.id, order.site_id, order.member_id, order.email, order.kind, order.key, order.provider, '', order.amount_cents, order.currency, 0, 'pending', order.test, 0, '', now, now).run();
  // 生成付款地址（测试环境直接给内部 mock 地址，回调可模拟）
  const base = `https://${site.domain}`;
  const checkout_url = `${base}/_pay/checkout/${order.id}?provider=${encodeURIComponent(order.provider)}`;
  return { order, checkout_url };
}

/** 幂等：按 provider + provider_order_id 找已付订单；重复回调只加一次分 */
export async function markOrderPaid(env: Env, site: SiteRow, orderId: string, providerOrderId: string, amountCents?: number, provider = ''): Promise<{ paid: boolean; already: boolean; credits: number }> {
  let order = await env.DB.prepare('SELECT * FROM orders WHERE id = ? AND site_id = ?').bind(orderId, site.id).first<OrderRow>();
  if (!order && providerOrderId) {
    order = await env.DB.prepare('SELECT * FROM orders WHERE site_id = ? AND provider = ? AND provider_order_id = ?').bind(site.id, provider || '', providerOrderId).first<OrderRow>();
  }
  if (!order) throw new ToolError('not_found', `订单 ${orderId} 不存在`);
  if (order.status === 'paid' || order.status === 'refunded') return { paid: true, already: true, credits: 0 };
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const def = planList(settings, order.kind === 'plan' ? 'plan' : 'product').find((p) => p.key === order.key);
  const credits = Number(def?.credits ?? 0) || 0;
  const now = nowIso();
  // 状态机：pending → paid（幂等条件 UPDATE）
  const r = await env.DB.prepare("UPDATE orders SET status='paid', provider_order_id=?, paid_at=?, updated_at=?, credits_given=?, amount_cents=? WHERE id=? AND status='pending'")
    .bind(providerOrderId || order.provider_order_id, now, now, credits, amountCents ?? order.amount_cents, order.id).run();
  if (!r.meta.changes) return { paid: true, already: true, credits: 0 };
  if (order.member_id && credits > 0) {
    const kind = order.kind === 'plan' ? 'plan' : 'pack';
    await grantCredits(env, site, order.member_id, credits, kind, `order:${order.id}`, `购买 ${order.key}`);
  }
  if (order.kind === 'plan' && order.member_id) {
    const period = def?.period === 'year' ? 365 : def?.period === 'week' ? 7 : 30;
    const end = new Date(Date.now() + period * 86400_000).toISOString();
    await env.DB.prepare('INSERT INTO subscriptions (id, site_id, member_id, plan_key, provider, provider_sub_id, status, current_period_end, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .bind(uid('sub'), site.id, order.member_id, order.key, order.provider, providerOrderId, 'active', end, now, now).run();
  }
  // 通知（aw: notifyEvent）
  try {
    const { notifyEvent } = await import('./notify');
    await notifyEvent(env, settings, { type: 'order_paid', site, title: `收到付款：${site.domain}`, text: `订单 ${order.id} ${order.key} 金额 ${(order.amount_cents / 100).toFixed(2)} ${order.currency.toUpperCase()}（${order.provider}）` }).catch(() => {});
  } catch { /* ignore */ }
  return { paid: true, already: false, credits };
}

/** 退款：按比例收回积分（退多少比例的金额，扣回对应比例积分；全额退款结束订阅） */
export async function refundOrder(env: Env, site: SiteRow, orderId: string, refundCents?: number): Promise<{ refunded: number; clawed: number; test: boolean }> {
  const order = await env.DB.prepare('SELECT * FROM orders WHERE id = ? AND site_id = ?').bind(orderId, site.id).first<OrderRow>();
  if (!order) throw new ToolError('not_found', `订单 ${orderId} 不存在`);
  if (order.status !== 'paid' && order.status !== 'refunded') throw new ToolError('bad_input', `订单 ${orderId} 状态是 ${order.status}，没付成的单不能退`);
  const already = order.refunded_cents;
  const amount = refundCents === undefined ? order.amount_cents - already : Math.min(refundCents, order.amount_cents - already);
  if (amount <= 0) return { refunded: 0, clawed: 0, test: order.test === 1 };
  const ratio = amount / order.amount_cents;
  const claw = Math.floor(order.credits_given * ratio + 1e-9);
  const totalRefunded = already + amount;
  await env.DB.prepare('UPDATE orders SET refunded_cents=?, status=?, updated_at=? WHERE id=?').bind(totalRefunded, totalRefunded >= order.amount_cents ? 'refunded' : 'paid', nowIso(), order.id).run();
  if (claw > 0 && order.member_id) {
    await env.DB.prepare('INSERT INTO credit_ledger (id, site_id, member_id, delta, kind, ref, note, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .bind(uid('crd'), site.id, order.member_id, -claw, 'clawback', `refund:${order.id}`, `退款收回 ${claw}`, nowIso()).run();
  }
  if (totalRefunded >= order.amount_cents && order.kind === 'plan' && order.member_id) {
    await env.DB.prepare("UPDATE subscriptions SET status='canceled', updated_at=? WHERE site_id=? AND member_id=? AND plan_key=? AND status IN ('active','canceling')").bind(nowIso(), site.id, order.member_id, order.key).run();
  }
  // 测试单不计收入：test=1 的单不进入收入统计（orders_list 里带 test 标记）
  return { refunded: amount, clawed: claw, test: order.test === 1 };
}

// ---------------- AI 工具框架 ----------------
export interface AiToolConfig {
  name?: string;
  fields?: Record<string, { type?: string; required?: boolean; label?: string }>;
  model?: string;
  service?: 'openai' | 'custom' | 'mock';
  endpoint?: string;
  api_key?: string;
  cost?: number;                  // 每次扣积分
  free_per_day?: number;          // 每日免费次数
  free_per_day_paid?: number;
  concurrency?: number;           // 并发（同时跑几个任务）
  moderation?: boolean | 'image' | 'text';
  prompt_template?: string;
  fixed?: Record<string, unknown>;
  variants?: string[];
  levels?: Array<{ name: string; cost: number; model?: string }>;
  rate?: number;
}

export async function getAiTool(env: Env, siteId: string, key: string): Promise<{ key: string; name: string; config: AiToolConfig; active: boolean } | null> {
  const row = await env.DB.prepare('SELECT * FROM ai_tools WHERE site_id = ? AND key = ?').bind(siteId, key).first<{ key: string; name: string; config: string; active: number }>();
  if (!row) return null;
  return { key: row.key, name: row.name, config: parseJson<AiToolConfig>(row.config, {}), active: row.active === 1 };
}

export async function listAiTools(env: Env, siteId: string): Promise<Array<{ key: string; name: string; config: AiToolConfig; active: boolean }>> {
  const rows = await env.DB.prepare('SELECT * FROM ai_tools WHERE site_id = ? ORDER BY key').bind(siteId).all<{ key: string; name: string; config: string; active: number }>();
  return (rows.results ?? []).map((r) => ({ key: r.key, name: r.name, config: parseJson<AiToolConfig>(r.config, {}), active: r.active === 1 }));
}

export async function setAiTool(env: Env, siteId: string, key: string, name: string, config: AiToolConfig, active = true): Promise<void> {
  const now = nowIso();
  await env.DB.prepare('INSERT INTO ai_tools (site_id, key, name, active, config, created_at, updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(site_id, key) DO UPDATE SET name=excluded.name, active=excluded.active, config=excluded.config, updated_at=excluded.updated_at')
    .bind(siteId, key, name, active ? 1 : 0, JSON.stringify(config), now, now).run();
}

/** AI 运行（含上游错误/扣分回滚/并发名额）：纯函数式编排，供接口与工具调用 */
export async function runAiJob(env: Env, site: SiteRow, opt: { toolKey: string; memberId?: string; visitorId?: string; inputs: Record<string, unknown>; variant?: string }): Promise<{ job: { id: string; status: string; outputs: unknown[]; error_code?: string; error_reason?: string } }> {
  const tool = await getAiTool(env, site.id, opt.toolKey);
  if (!tool || !tool.active) throw new ToolError('not_found', `AI 工具 ${opt.toolKey} 不存在`, '先调用 ai_tool_set 定义它。');
  const cfg = tool.config;
  // 校验必填字段（空白算没填）
  for (const [k, f] of Object.entries(cfg.fields ?? {})) {
    if (f.required) {
      const v = opt.inputs[k];
      if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
        throw new ToolError('bad_input', `缺少必填字段 ${k}`, `传给 ${tool.name} 的输入需要包含 ${k}。`);
      }
    }
  }
  // 并发名额（member 或 visitor）
  const actorKey = opt.memberId || opt.visitorId || 'anon';
  const running = await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_jobs WHERE site_id = ? AND tool_key = ? AND status IN ('queued','running') AND (member_id = ? OR (member_id = '' AND visitor_id = ?))")
    .bind(site.id, opt.toolKey, opt.memberId ?? '', opt.memberId ?? opt.visitorId ?? '').first<{ n: number }>();
  const concurrency = Math.max(1, Number(cfg.concurrency ?? 1) || 1);
  if ((running?.n ?? 0) >= concurrency) throw new ToolError('conflict', `同时在跑的任务太多（上限 ${concurrency}）`, '等上一批跑完再试。');
  //  некоторое 扣积分（cost > 0）：先扣，失败回滚
  const cost = Math.max(0, Number(cfg.cost ?? 0) || 0);
  let charged = false;
  if (cost > 0 && opt.memberId) {
    await spendCredits(env, site, opt.memberId, cost, `ai:${tool.key}`);
    charged = true;
  }
  const now = nowIso();
  const jobId = uid('job');
  await env.DB.prepare('INSERT INTO ai_jobs (id, site_id, member_id, visitor_id, tool_key, variant, inputs, outputs, status, credits_cost, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(jobId, site.id, opt.memberId ?? '', opt.visitorId ?? '', tool.key, opt.variant ?? '', JSON.stringify(opt.inputs), '[]', 'running', cost, now, now).run();
  // 调上游（mock / OpenAI 兼容）
  try {
    const result = await callAiUpstream(env, site, cfg, opt.inputs, opt.variant);
    if ((result.outputs?.length ?? 0) === 0 && !result.text) {
      // 空结果 → 失败、不扣分
      await env.DB.prepare("UPDATE ai_jobs SET status='failed', error_code='upstream_error', error_reason='empty_result', updated_at=? WHERE id=?").bind(nowIso(), jobId).run();
      if (charged && opt.memberId) await grantCredits(env, site, opt.memberId, cost, 'free', `ai:${jobId}`, 'AI 任务失败退回');
      return { job: { id: jobId, status: 'failed', outputs: [], error_code: 'upstream_error', error_reason: 'empty_result' } };
    }
    await env.DB.prepare("UPDATE ai_jobs SET status='succeeded', outputs=?, updated_at=? WHERE id=?").bind(JSON.stringify(result.outputs ?? [{ type: 'text', text: result.text ?? '' }]), nowIso(), jobId).run();
    return { job: { id: jobId, status: 'succeeded', outputs: result.outputs ?? [] } };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const upstream = /upstream|HTTP 5\d\d|timeout|500/i.test(msg);
    const code = upstream ? 'upstream_error' : 'bad_input';
    await env.DB.prepare('UPDATE ai_jobs SET status=?, error_code=?, error_reason=?, updated_at=? WHERE id=?').bind('failed', code, msg.slice(0, 200), nowIso(), jobId).run();
    if (charged && opt.memberId) await grantCredits(env, site, opt.memberId, cost, 'free', `ai:${jobId}`, 'AI 任务失败退回');
    throw new ToolError(code as 'upstream_error' | 'bad_input', `AI 任务失败：${msg}`, upstream ? '稍后再试；或检查 AI 上游密钥/额度。' : undefined);
  }
}

async function callAiUpstream(env: Env, site: SiteRow, cfg: AiToolConfig, inputs: Record<string, unknown>, variant?: string): Promise<{ outputs?: unknown[]; text?: string }> {
  const f = env.__TEST_FETCH__ ?? fetch;
  const service = cfg.service ?? (cfg.endpoint ? 'custom' : 'mock');
  // 有 endpoint 时（即使 service 仍写 mock）也走 HTTP 上游；mock 只在没有 endpoint 时兜底
  if (!cfg.endpoint) {
    // 本地 mock：把输入拼成文本返回（便于测试与离线运行）
    const text = Object.entries(inputs).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n');
    return { outputs: [{ type: 'text', text }], text };
  }
  const endpoint = cfg.endpoint;
  const key = cfg.api_key || String((parseJson<Record<string, unknown>>(site.settings, {}).ai as Record<string, unknown> | undefined)?.key ?? '');
  // prompt template（如配置）或把 inputs 拼成 prompt
  let prompt = cfg.prompt_template ? cfg.prompt_template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k: string) => String(inputs[k] ?? '')) : Object.entries(inputs).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n');
  const body = { model: cfg.model ?? 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }], ...(variant ? { variant } : {}) };
  let res: Response;
  try {
    res = await f(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
  } catch (e) {
    throw new Error(`upstream timeout: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`upstream HTTP ${res.status}: ${detail.slice(0, 200)}`);
  }
  const j = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (!j) throw new Error('upstream error: invalid json');
  const choice = (j.choices as Array<{ message?: { content?: string } }> | undefined)?.[0]?.message?.content;
  if (typeof choice === 'string') return { outputs: [{ type: 'text', text: choice }], text: choice };
  const outs = Array.isArray(j.outputs) ? (j.outputs as unknown[]) : Array.isArray(j.output) ? (j.output as unknown[]) : undefined;
  if (outs) return { outputs: outs, text: '' };
  if (j.data) return { outputs: [{ type: 'json', data: j.data }], text: JSON.stringify(j.data) };
  return { outputs: [{ type: 'json', data: j }], text: '' };
}

export async function listAiJobs(env: Env, siteId: string, filters: { memberId?: string; toolKey?: string; limit?: number } = {}): Promise<Array<Record<string, unknown>>> {
  const where = ['site_id = ?']; const binds: unknown[] = [siteId];
  if (filters.memberId) { where.push('member_id = ?'); binds.push(filters.memberId); }
  if (filters.toolKey) { where.push('tool_key = ?'); binds.push(filters.toolKey); }
  const limit = Math.min(filters.limit ?? 50, 200);
  const rows = await env.DB.prepare(`SELECT * FROM ai_jobs WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`).bind(...binds).all<Record<string, unknown>>();
  return (rows.results ?? []).map((r) => ({ ...r, inputs: parseJson(String(r.inputs ?? '{}'), {}), outputs: parseJson(String(r.outputs ?? '[]'), []) }));
}

export { planList };
