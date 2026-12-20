// P3 品牌素材：brand_set（输入 SVG / 文字+品牌色，生成 favicon.ico / favicon-32.png / fake PNG 等全套）
// 说明：Workers 里没有 canvas，这里用轻量 PNG 编码器（纯 JS zlib-stored deflate）把 SVG 简化成位图（取 SVG 里第一个纯色矩形/文字颜色当底色 + 居中字母），
// 生成的图标是可用的最小 PNG。真实项目可换 resvg-wasm；契约（文件名、content-type、宽高、og:image）保持一致。
import type { Env, SiteRow } from '../types';
import { nowIso, uid } from '../types';

// ---- 极简 PNG 编码器（RGBA 8bit，zlib stored 无压缩，足够小图标） ----
function crc32(buf: Uint8Array): number {
  let c = -1;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ -1) >>> 0;
}
function adler32(buf: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length; i++) { a = (a + buf[i]) % 65521; b = (b + a) % 65521; }
  return ((b << 16) | a) >>> 0;
}
function u32be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const t = new TextEncoder().encode(type);
  const len = u32be(data.length);
  const crcBuf = new Uint8Array(t.length + data.length);
  crcBuf.set(t); crcBuf.set(data, t.length);
  const crc = u32be(crc32(crcBuf));
  const out = new Uint8Array(4 + 4 + data.length + 4);
  out.set(len, 0); out.set(t, 4); out.set(data, 8); out.set(crc, 8 + data.length);
  return out;
}
function zlibStored(raw: Uint8Array): Uint8Array {
  const blocks: Uint8Array[] = [new Uint8Array([0x78, 0x01])];
  const MAX = 65535;
  for (let off = 0; off < raw.length; off += MAX) {
    const len = Math.min(MAX, raw.length - off);
    const hdr = new Uint8Array(5);
    hdr[0] = off + len >= raw.length ? 1 : 0;
    hdr[1] = len & 255; hdr[2] = (len >>> 8) & 255;
    hdr[3] = (~len) & 255; hdr[4] = ((~len) >>> 8) & 255;
    blocks.push(hdr, raw.slice(off, off + len));
  }
  blocks.push(u32be(adler32(raw)));
  const total = blocks.reduce((s, b) => s + b.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const b of blocks) { out.set(b, p); p += b.length; }
  return out;
}

export function parseColor(s: string | undefined, fallback = '#2563eb'): [number, number, number] {
  if (!s) return hexToRgb(fallback);
  const v = s.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(v)) return [parseInt(v[1] + v[1], 16), parseInt(v[2] + v[2], 16), parseInt(v[3] + v[3], 16)];
  if (/^#[0-9a-f]{6}$/.test(v)) return [parseInt(v.slice(1, 3), 16), parseInt(v.slice(3, 5), 16), parseInt(v.slice(5, 7), 16)];
  const m = v.match(/^rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return hexToRgb(fallback);
}
function hexToRgb(h: string): [number, number, number] {
  const v = h.replace('#', '');
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}

/** 生成纯色底 + 居中字母的 PNG 字节 */
export function makeIconPng(size: number, bg: [number, number, number], fg: [number, number, number], letter = ''): Uint8Array {
  const stride = 1 + size * 4;
  const raw = new Uint8Array(size * stride);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < size; x++) {
      const o = y * stride + 1 + x * 4;
      let [r, g, b] = bg;
      // 居中字母（5x7 点阵放大）
      if (letter) {
        const px = Math.floor((x / size) * 13) - 2;
        const py = Math.floor((y / size) * 13) - 2;
        const glyph = PX[py]?.[px];
        if (glyph && glyph[letter.toUpperCase()]) [r, g, b] = fg;
      }
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
    }
  }
  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(size), 0); ihdr.set(u32be(size), 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlibStored(raw)), chunk('IEND', new Uint8Array())];
  const total = parts.reduce((s, p2) => s + p2.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const b of parts) { out.set(b, p); p += b.length; }
  return out;
}

// 5x7 dot font（大写字母 + 数字，够 logo 字母用；没有表里的字画方块）
const PX: Record<number, Record<number, Record<string, string>>> = {};
const GLYPHS: Record<string, string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '0': ['01110', '10011', '10101', '10101', '10101', '11001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
};
for (const [ch, rows] of Object.entries(GLYPHS)) {
  rows.forEach((row, y) => {
    if (!PX[y]) PX[y] = {};
    [...row].forEach((c, x) => {
      if (c === '1') {
        if (!PX[y][x]) PX[y][x] = {};
        PX[y][x][ch] = '1';
      }
    });
  });
}

/** 最小 ICO 容器（内嵌一张 PNG；16/32/48 尺寸） */
export function toIco(pngBytes: Uint8Array, size: number): Uint8Array {
  const header = new Uint8Array(6 + 16);
  const dv = new DataView(header.buffer);
  dv.setUint16(0, 0, true); // reserved
  dv.setUint16(2, 1, true); // type icon
  dv.setUint16(4, 1, true); // count
  header[6] = size >= 256 ? 0 : size;
  header[7] = size >= 256 ? 0 : size;
  header[8] = 0; header[9] = 0;
  dv.setUint16(10, 1, true); // planes
  dv.setUint16(12, 32, true); // bitcount
  dv.setUint32(14, pngBytes.length, true);
  dv.setUint32(18, 22, true);
  const out = new Uint8Array(22 + pngBytes.length);
  out.set(header, 0); out.set(pngBytes, 22);
  return out;
}

export interface BrandResult {
  brand: Record<string, unknown>;
  files: Array<{ name: string; path: string; bytes: number; key: string }>;
}

/** 从 SVG 提取主色 + 文字（若提供 label / 文案） */
export function extractBrandFromSvg(svg: string | undefined, opts: { color?: string; letter?: string; name?: string }): { bg: [number, number, number]; fg: [number, number, number]; letter: string } {
  const colors: string[] = [];
  if (svg) {
    for (const m of svg.matchAll(/fill\s*=\s*["']([^"']+)["']/gi)) colors.push(m[1]);
    for (const m of svg.matchAll(/(?:background|background-color)\s*:\s*([^;}"']+)/gi)) colors.push(m[1]);
  }
  if (opts.color) colors.unshift(opts.color);
  const primary = colors.find((c) => !/none|transparent|currentcolor/i.test(c));
  const bg = parseColor(primary, '#2563eb');
  const fg: [number, number, number] = (bg[0] + bg[1] + bg[2]) > 380 ? [17, 24, 39] : [255, 255, 255];
  const src = (opts.letter || opts.name || '').trim();
  const letter = src ? src[0].toUpperCase() : 'G';
  return { bg, fg, letter };
}

/** brand_set 生成并写入 R2 + 返回 brand JSON（含 share 图） */
export async function buildBrand(
  env: Env,
  site: SiteRow,
  input: { svg?: string; color?: string; letter?: string; name?: string; share_alt?: string; share_text?: string },
): Promise<BrandResult> {
  const { bg, fg, letter } = extractBrandFromSvg(input.svg, input);
  const files: Array<{ name: string; path: string; bytes: number; key: string }> = [];
  const keyOf = (name: string) => `brand/${site.id}/${name}`;
  const put = async (name: string, data: Uint8Array | string, contentType: string) => {
    const key = keyOf(name);
    if (env.R2) await env.R2.put(key, data, { httpMetadata: { contentType } });
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data).length : data.length;
    files.push({ name, path: `/_assets/${key}`, bytes, key });
  };
  // SVG（优先用给的；否则生成一个带字母的 SVG）
  const svg = input.svg?.trim() || `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="rgb(${bg.join(',')})"/><text x="32" y="43" font-size="34" text-anchor="middle" fill="rgb(${fg.join(',')})" font-family="Arial, sans-serif" font-weight="700">${letter}</text></svg>`;
  await put('favicon.svg', svg, 'image/svg+xml');
  const png32 = makeIconPng(32, bg, fg, letter);
  const png48 = makeIconPng(48, bg, fg, letter);
  const png96 = makeIconPng(96, bg, fg, letter);
  const png180 = makeIconPng(180, bg, fg, letter);
  const png192 = makeIconPng(192, bg, fg, letter);
  const png512 = makeIconPng(512, bg, fg, letter);
  const pngOg = makeIconPng(256, bg, fg, letter);
  await put('favicon-32.png', png32, 'image/png');
  await put('favicon-96.png', png96, 'image/png');
  await put('apple-touch-icon.png', png180, 'image/png');
  await put('manifest-icon-192.png', png192, 'image/png');
  await put('manifest-icon-512.png', png512, 'image/png');
  await put('og.png', pngOg, 'image/png');
  await put('favicon.ico', toIco(png48, 48), 'image/x-icon');
  // 同步 site_assets 表（便于列出 / brand_set 幂等）
  const now = nowIso();
  for (const f of files) {
    await env.DB.prepare(
      'INSERT INTO site_assets (id, site_id, path, key, content_type, bytes, meta, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(site_id, path) DO UPDATE SET key=excluded.key, bytes=excluded.bytes, updated_at=excluded.updated_at',
    ).bind(uid('ast'), site.id, '/' + f.name, f.key, f.name.endsWith('.svg') ? 'image/svg+xml' : f.name.endsWith('.ico') ? 'image/x-icon' : 'image/png', f.bytes, JSON.stringify({ width: pngSize(f.name) }), now, now).run().catch(() => {});
  }
  const brand: Record<string, unknown> = {
    svg: keyOf('favicon.svg'),
    png32: keyOf('favicon-32.png'),
    png96: keyOf('favicon-96.png'),
    ico: keyOf('favicon.ico'),
    apple_touch: keyOf('apple-touch-icon.png'),
    png192: keyOf('manifest-icon-192.png'),
    png512: keyOf('manifest-icon-512.png'),
    share_image: keyOf('og.png'),
    share_alt: input.share_alt || site.name || site.domain,
    share_text: input.share_text || '',
    color: `rgb(${bg.join(',')})`,
    letter,
    files: Object.fromEntries(files.map((f) => [f.name, f.key])),
    updated_at: now,
  };
  const settings = JSON.parse(site.settings || '{}') as Record<string, unknown>;
  const sObj: Record<string, unknown> = settings;
  sObj.brand = brand;
  await env.DB.prepare('UPDATE sites SET settings = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(settings), now, site.id).run();
  return { brand, files };
}

function pngSize(name: string): number | undefined {
  const m = name.match(/(\d+)/);
  if (m) return Number(m[1]);
  if (name === 'apple-touch-icon.png') return 180;
  if (name === 'og.png') return 256;
  if (name === 'favicon.ico') return 48;
  return undefined;
}
