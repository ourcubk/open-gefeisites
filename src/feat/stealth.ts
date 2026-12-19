// P11 stealth 名称映射层：按站点 seed 生成别名（路径前缀 / window.GF 全局名 / data-zl-* / 事件名）
// 规则：不搬运闭源；只按 roadmap 要求实现「每站一套」映射 + 旧名过渡 + check 提示
import type { Env, SiteRow } from '../types';
import { nowIso, parseJson } from '../types';
import { sha256Hex } from '../types';

export interface StealthAliases {
  /** 脚本/样式目录前缀：/_s/ 或 /_p/ → /_<rand>/ */
  script_dir: string;
  /** window.GF 的每站全局名（如 window.GXk2） */
  gf_global: string;
  /** 数据属性前缀：data-zl- → data-<rand>- */
  data_prefix: string;
  /** 事件名前缀：zl: → <rand>: */
  event_prefix: string;
  /** 统计脚本文件名 */
  stats_file: string;
  /** 接口前缀：/_p/ → /<rand>/ */
  api_prefix: string;
  seed: string;
}

export const DEFAULT_ALIASES: StealthAliases = {
  script_dir: '/_s',
  gf_global: 'GF',
  data_prefix: 'data-zl-',
  event_prefix: 'zl:',
  stats_file: 'stats.js',
  api_prefix: '/_p',
  seed: '',
};

function seededToken(seed: string, salt: string): string {
  // 轻量 FNV-1a 生成稳定 4~6 位字母数字
  let h = 0x811c9dc5;
  const s = `${seed}:${salt}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  let x = h >>> 0;
  for (let i = 0; i < 5; i++) {
    out += chars[x % chars.length];
    x = Math.floor(x / chars.length) + ((h >>> (i * 3)) & 0xff);
  }
  return out;
}

export function deriveAliases(seed: string): StealthAliases {
  return {
    script_dir: '/_' + seededToken(seed, 'dir'),
    gf_global: 'G' + seededToken(seed, 'gf').toUpperCase(),
    data_prefix: 'data-' + seededToken(seed, 'data') + '-',
    event_prefix: seededToken(seed, 'evt') + ':',
    stats_file: seededToken(seed, 'stats') + '.js',
    api_prefix: '/' + seededToken(seed, 'api'),
    seed,
  };
}

export interface StealthRow {
  site_id: string;
  mode: string;
  aliases: string;
  old_aliases: string;
  seed: string;
  updated_at: string;
}

export async function loadStealth(env: Env, siteId: string): Promise<{ mode: string; aliases: StealthAliases; old: StealthAliases[]; updated_at: string } | null> {
  try {
    const row = await env.DB.prepare('SELECT * FROM stealth_map WHERE site_id = ?').bind(siteId).first<StealthRow>();
    if (!row) return null;
    const aliases = { ...DEFAULT_ALIASES, ...parseJson<Partial<StealthAliases>>(row.aliases, {}) };
    const old = parseJson<StealthAliases[]>(row.old_aliases, []);
    return { mode: row.mode, aliases, old, updated_at: row.updated_at };
  } catch { return null; }
}

export async function putStealth(env: Env, site: SiteRow, mode: string, customSeed?: string): Promise<{ mode: string; aliases: StealthAliases; old_count: number }> {
  const existing = await loadStealth(env, site.id);
  const seed = customSeed || existing?.aliases.seed || (await sha256Hex(site.id + ':' + site.domain)).slice(0, 12);
  const aliases = deriveAliases(seed);
  const old: StealthAliases[] = existing ? [existing.aliases, ...existing.old].slice(0, 5) : [];
  await env.DB.prepare(
    'INSERT INTO stealth_map (site_id, mode, aliases, old_aliases, seed, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(site_id) DO UPDATE SET mode=excluded.mode, aliases=excluded.aliases, old_aliases=excluded.old_aliases, seed=excluded.seed, updated_at=excluded.updated_at',
  ).bind(site.id, mode, JSON.stringify(aliases), JSON.stringify(old), seed, nowIso()).run();
  // 同步站点设置里的 stealth 模式
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  settings.stealth = mode;
  await env.DB.prepare('UPDATE sites SET settings = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(settings), nowIso(), site.id).run();
  return { mode, aliases, old_count: old.length };
}

/** 是否生效：mode off/未设置 → 不改；normal / strict → 改 */
export function stealthActive(mode: string | undefined, settings: Record<string, unknown>): boolean {
  const m = String(mode ?? settings.stealth ?? 'off');
  return m === 'normal' || m === 'strict' || m === 'on' || m === 'true';
}

/**
 * 渲染后替换：把页面里的 _theme/_s 路径、data-zl-*、zl: 事件名、window.GF / GF 命名空间换成每站别名
 * 只替换 HTML 里的脚本/标签特征，不动页面正文文字（正文不碰）
 */
export async function applyStealth(env: Env, site: SiteRow, settings: Record<string, unknown>, html: string, _path: string): Promise<string> {
  const st = await loadStealth(env, site.id);
  const mode = st?.mode ?? String(settings.stealth ?? 'off');
  if (!stealthActive(mode, settings)) return html;
  const a = st?.aliases ?? deriveAliases((await sha256Hex(site.id + ':' + site.domain)).slice(0, 12));
  let out = html;
  // 1) 引擎运行时路径：/_theme/ → 别名目录（新线上地址）；未重新发布时旧地址仍可用（我们保持 /_theme/ 兼容）
  //    统计脚本 /_gf/stats.js → 每站名
  out = out.replace(/\/_gf\/stats\.js/g, `${a.script_dir}/${a.stats_file}`);
  out = out.replace(/\/_gf\/sdk\.js/g, `${a.script_dir}/rt.js`);
  // 2) data-zl-* → data-<rand>-
  if (a.data_prefix !== DEFAULT_ALIASES.data_prefix) {
    out = out.replace(/data-zl-/g, a.data_prefix);
  }
  // 3) 事件名 zl:xxx → alias:xxx（只在脚本里）
  if (a.event_prefix !== DEFAULT_ALIASES.event_prefix) {
    out = out.replace(/zl:([a-z][a-z0-9-]*)/gi, (_m, name: string) => `${a.event_prefix}${name}`);
  }
  // 4) window.GF → window.<alias>（脚本块内）
  out = replaceInScripts(out, (code) => {
    let c = code;
    if (a.gf_global !== 'GF') {
      c = c.replace(/\bwindow\.GF\b/g, 'window.' + a.gf_global);
      c = c.replace(/\bGF\.(me|pay|checkin|orders|credits|ai|deleteAccount|promo|ticket|geo|restore|comment|like|share|push)\b/g, `${a.gf_global}.$1`);
    }
    return c;
  });
  return out;
}

function replaceInScripts(html: string, fn: (code: string) => string): string {
  return html.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (m, open: string, code: string, close: string) => {
    if (/type\s*=\s*["']application\/ld\+json/i.test(open)) return m;
    return open + fn(code) + close;
  });
}

/** 读出当前映射表，给后台 / check / stealth_status 用 */
export async function inspectStealth(env: Env, site: SiteRow): Promise<{ mode: string; active: boolean; aliases: StealthAliases; old: StealthAliases[] }> {
  const settings = parseJson<Record<string, unknown>>(site.settings, {});
  const st = await loadStealth(env, site.id);
  const mode = st?.mode ?? String(settings.stealth ?? 'off');
  const aliases = st?.aliases ?? deriveAliases((await sha256Hex(site.id + ':' + site.domain)).slice(0, 12));
  return { mode, active: stealthActive(mode, settings), aliases, old: st?.old ?? [] };
}
