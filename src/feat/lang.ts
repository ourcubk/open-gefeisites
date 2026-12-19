// P4 多语言辅助：语言前缀解析 / 大小写规范化 / 语言域名 / hreflang
import type { SiteRow } from '../types';

export interface LangCfg {
  code: string;
  mode?: 'subdir' | 'subdomain' | 'domain' | 'path';
  path?: string;
  host?: string;
  default?: boolean;
  name?: string;
}

export function normalizeLanguages(raw: unknown): LangCfg[] {
  if (!Array.isArray(raw)) return [];
  const out: LangCfg[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const code = String(o.code ?? '').trim();
    if (!code || !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(code)) continue;
    const mode = o.mode === 'subdomain' ? 'subdomain' : o.mode === 'domain' ? 'domain' : (o.path ? 'subdir' : (o.host ? 'subdomain' : 'subdir'));
    out.push({
      code,
      mode,
      path: o.path !== undefined ? String(o.path) : (mode === 'subdir' ? '/' + code : undefined),
      host: o.host !== undefined ? String(o.host).toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '') : undefined,
      default: o.default === true || o.is_default === true,
      name: o.name !== undefined ? String(o.name) : undefined,
    });
  }
  // 去重（同 code 不重复；path 大小写敏感去重）
  const seen = new Set<string>();
  return out.filter((l) => {
    const k = l.code.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function langByCode(langs: LangCfg[], code: string): LangCfg | undefined {
  return langs.find((l) => l.code === code);
}

/** 根据 path 识别语言前缀（返回精确匹配到的语言配置） */
export function matchLangPrefix(path: string, langs: LangCfg[]): { lang: LangCfg; prefix: string; rest: string } | null {
  for (const l of langs) {
    if (l.mode === 'subdomain' || l.mode === 'domain') continue;
    const prefix = String(l.path ?? '/' + l.code).replace(/\/+$/, '');
    if (!prefix) continue;
    if (path === prefix || path === prefix + '/') return { lang: l, prefix, rest: '/' };
    if (path.startsWith(prefix + '/')) return { lang: l, prefix, rest: path.slice(prefix.length) || '/' };
  }
  return null;
}

/** 非规范大小写 → 301 目标（若需跳转）；精确大小写匹配时返回 null */
export function caseFixRedirect(path: string, langs: LangCfg[]): string | null {
  const low = path.toLowerCase();
  for (const l of langs) {
    if (l.mode === 'subdomain' || l.mode === 'domain') continue;
    const prefix = String(l.path ?? '/' + l.code).replace(/\/+$/, '');
    if (!prefix) continue;
    const lp = prefix.toLowerCase();
    if (low === lp && path !== prefix) return prefix;
    if (low.startsWith(lp + '/') && !path.startsWith(prefix + '/')) return prefix + path.slice(prefix.length);
  }
  return null;
}

/** 语言域名（host）归属 */
export function langByHost(host: string, langs: LangCfg[]): LangCfg | undefined {
  const h = host.toLowerCase().replace(/^www\./, '');
  return langs.find((l) => l.host && l.host === h);
}

/** 默认语言子目录：/ → 永久 301 到 /zh */
export function defaultLangRootRedirect(path: string, site: SiteRow, langs: LangCfg[]): string | null {
  if (path !== '/' && path !== '') return null;
  const def = langs.find((l) => l.code === site.lang) ?? langs.find((l) => l.default);
  if (!def) return null;
  if (def.mode === 'subdomain' || def.mode === 'domain') return null;
  const prefix = String(def.path ?? '/' + def.code).replace(/\/+$/, '');
  if (!prefix || prefix === '/') return null;
  return prefix + '/';
}

/** hreflang 链接对：该页真有的语言 + x-default */
export function hreflangLinks(site: SiteRow, settings: Record<string, unknown>, pagePath: string, pageLang: string | undefined): Array<{ lang: string; url: string }> {
  const langs = normalizeLanguages(settings.languages);
  if (!langs.length) return [];
  const base = `https://${settings.www === true ? 'www.' : ''}${site.domain}`;
  const cur = matchLangPrefix(pagePath, langs);
  const out: Array<{ lang: string; url: string }> = [];
  if (!pageLang && !cur) {
    // 默认语言（根目录 /），只链到已存在的子语言版本时由调用方过滤
    return [];
  }
  const code = pageLang || cur?.lang.code || '';
  const rest = cur?.rest || pagePath;
  const pushIf = (l: LangCfg) => {
    if (l.mode === 'subdomain' || l.mode === 'domain') {
      if (l.host) out.push({ lang: l.code, url: `https://${l.host}${rest}` });
    } else {
      const p = String(l.path ?? '/' + l.code).replace(/\/+$/, '');
      out.push({ lang: l.code, url: base + (p === '' ? rest : p + (rest === '/' ? '/' : rest)) });
    }
  };
  const def = langs.find((l) => l.default) ?? langs.find((l) => l.code === site.lang) ?? langs[0];
  if (code) {
    const me = langs.find((l) => l.code === code);
    if (me) pushIf(me);
  }
  if (def && def.code !== code) pushIf(def);
  else if (def && code === def.code) {
    // 默认语言：链到其它语言版本（sitemap 已按内容列出，这里不硬编）
  }
  const xd = out.find((x) => x.lang === (def?.code ?? ''));
  if (xd) out.push({ lang: 'x-default', url: xd.url });
  return out;
}

/** 站点页面路径带语言前缀转换：/about（默认）→ /en/about /zh/about */
export function toLangPath(lang: LangCfg, rest: string): string {
  const p = String(lang.path ?? '/' + lang.code).replace(/\/+$/, '');
  if (rest === '/') return p + '/';
  return p + rest;
}
