// 令牌管理（后台 + 引导脚本共用）：生成/校验令牌、建默认令牌
import type { Env, Permission, TokenRow } from './types';
import { nowIso, sha256Hex, uid } from './types';

export async function createToken(env: Env, name: string, permission: Permission, plain?: string): Promise<{ token: string; row: TokenRow }> {
  const token = plain ?? `ogf_${randomToken(32)}`;
  const hash = await sha256Hex(token);
  const row: TokenRow = {
    id: uid('tok'), name, hash, prefix: token.slice(0, 8), permission, created_at: nowIso(), last_used_at: null,
  };
  await env.DB.prepare('INSERT INTO tokens (id, name, hash, prefix, permission, created_at) VALUES (?,?,?,?,?,?)')
    .bind(row.id, row.name, row.hash, row.prefix, row.permission, row.created_at).run();
  return { token, row };
}

export function randomToken(bytes = 24): string {
  const arr = crypto.getRandomValues(new Uint8Array(bytes));
  return [...arr].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 首次启动（空库）时建一个 admin 令牌，打印到日志/后台首页提示；不落明文 */
export async function ensureBootstrapToken(env: Env): Promise<{ token: string; name: string } | null> {
  const cnt = await env.DB.prepare('SELECT COUNT(*) AS n FROM tokens').first<{ n: number }>();
  if ((cnt?.n ?? 0) > 0) return null;
  const token = `ogf_${randomToken(24)}`;
  await createToken(env, 'bootstrap-admin', 'publish', token);
  return { token, name: 'bootstrap-admin' };
}

export async function revokeToken(env: Env, id: string): Promise<boolean> {
  const r = await env.DB.prepare('DELETE FROM tokens WHERE id = ?').bind(id).run();
  return (r.meta.changes ?? 0) > 0;
}
