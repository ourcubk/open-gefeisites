// 内置路径清单：体检与运行时共用同一份（SEO 一致性规则）
export const BUILTIN_PATHS = [
  '/robots.txt',
  '/sitemap.xml',
  '/llms.txt',
  '/llms-full.txt',
  '/rss.xml',
  '/favicon.ico',
  '/manifest.webmanifest',
  '/ads.txt',
] as const;

/** 引擎自己输出、页面不应占用的路径模式 */
export function isBuiltinPath(path: string): boolean {
  const p = path.toLowerCase();
  if ((BUILTIN_PATHS as readonly string[]).includes(p)) return true;
  if (p === '/favicon.ico' || p === '/favicon.svg' || p === '/favicon.png') return true;
  return false;
}

/** 预览/后台/接口路径：站点路由时要排除 */
export function isReservedPath(path: string): boolean {
  return (
    path === '/admin' || path.startsWith('/admin/') ||
    path === '/mcp' || path === '/__preview' || path.startsWith('/__preview/') ||
    path === '/api' || path.startsWith('/api/')
  );
}

/** 站点内部特殊前缀 */
export const ASSET_PREFIX = '/_assets/';
export const THEME_PREFIX = '/_theme/';

/** 页面渲染自动注入的内置片段名 */
export const PARTIAL_NAMES = ['body', 'body_end', 'head', 'icon', 'meta', 'jsonld', 'hreflang', 'languages'] as const;

/** 模板里按页面类型自动生成的默认 JSON-LD type */
export function jsonLdType(kind: string): string {
  switch (kind) {
    case 'post': return 'BlogPosting';
    case 'tool': return 'WebApplication';
    case 'game': return 'WebApplication';
    case 'legal': return 'WebPage';
    default: return 'WebPage';
  }
}

/** 站点相似度：token 化的 shingle，用于 check 的 site_similar_too close 规则 */
export function shingles(text: string, size = 3): Set<string> {
  const cleaned = text.toLowerCase().replace(/<[^>]+>/g, ' ').replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  const out = new Set<string>();
  if (words.length < size) {
    if (cleaned.length > 20) out.add(cleaned.slice(0, 64));
    return out;
  }
  for (let i = 0; i <= words.length - size; i++) out.add(words.slice(i, i + size).join(' '));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
