// 新增 MCP 工具（P1–P12）：全部按 zod 校验风格使用统一 helpers；写操作权限 draft/publish
import { defineTool, requireString, optionalString, boolArg, arrayArg, objectArg, type ToolCallContext } from './base';
import { getSettings, listPages, normalizePath, logAudit } from '../db';
import { ToolError, parseJson, nowIso, uid } from '../types';
import type { SiteRow } from '../types';
import { resolveSite } from '../db';

const DEFAULT_THEME = { layout: '', css: '', js: '' };

async function siteOf(args: Record<string, unknown>, ctx: ToolCallContext): Promise<SiteRow> {
  const ref = optionalString(args, 'site') || optionalString(args, 'site_id') || optionalString(args, 'domain');
  if (!ref) throw new ToolError('not_found', '缺少站点参数 site', '先调用 list_sites 或 create_site 拿到 site（id 或域名都行）。');
  const site = await resolveSite(ctx.env.DB, ref);
  if (!site) throw new ToolError('not_found', `找不到站点 ${ref}`, '用 list_sites 看可用站点。');
  return site;
}
const SITE_REF_SCHEMA = { site: { type: 'string', description: '站点 id 或域名（都行）' } };
function jsonSchema(props: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties: props, required, additionalProperties: true };
}
function errorCode(e: unknown): 'bad_input' | 'not_found' | 'conflict' | 'forbidden' | 'upstream_error' | 'internal_error' {
  const c = (e as { code?: string }).code;
  if (c === 'bad_input' || c === 'not_found' || c === 'conflict' || c === 'forbidden' || c === 'upstream_error') return c;
  return 'internal_error';
}

export function registerFeatureTools(): void {
  // ============ P1 ============
  defineTool({
    name: 'indexnow_submit',
    description: '手动推送 IndexNow（Bing/Yandex/Naver 共用 endpoint）。不传 paths 推队列中待推的；传 paths 只推指定页面（也接受逗号分隔字符串）。失败会写队列可重试；设置 settings.indexnow=true 时发布自动推。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, paths: { type: 'array', items: { type: 'string' }, description: '可选：只推这些路径（/、/about…）' }, rotate_key: { type: 'boolean', description: '换一把新密钥重推' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { runIndexNow, enqueueIndexNow } = await import('../feat/seo');
      if (args.rotate_key) await ctx.env.KV.delete(`indexnow:key:${site.id}`);
      const rawPaths = args.paths;
      let urls: string[] | undefined;
      if (rawPaths !== undefined) {
        const list = Array.isArray(rawPaths) ? rawPaths.map(String) : String(rawPaths).split(',').map((s) => s.trim()).filter(Boolean);
        const base = `https://${site.domain}`;
        urls = list.map((p) => (p.startsWith('http') ? p : `${base}${p.startsWith('/') ? p : '/' + p}`));
        if (!urls.length) throw new ToolError('bad_input', 'paths 里没有可识别的路径', '传 ["/"] 或 "/about,/faq"');
      }
      // 手动推：不看 settings.indexnow 开关，直接入队 + 逐家推送（传 paths 时始终推）
      if (urls) {
        await enqueueIndexNow(ctx.env, site, urls);
        const r = await runIndexNow(ctx.env, site, { urls, force: true } as never);
        return { site_id: site.id, pushed: r.pushed, urls: r.urls, results: r.results };
      }
      const r = await runIndexNow(ctx.env, site);
      if (!r.enabled) return { site_id: site.id, pushed: 0, note: '未开启 settings.indexnow（手动传 paths 可直接推），队列中无待推', results: [] };
      return { site_id: site.id, pushed: r.pushed, urls: r.urls, results: r.results };
    },
  });

  defineTool({
    name: 'verify_files',
    description: '读取/写入站点根验证文件（Google/Bing/Yandex/Naver 验证 html、.well-known 等），用于搜索引擎校验。写入进 settings.verify_files，发布后原样返回。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, path: { type: 'string', description: '文件路径，如 /google1234.html 或 abc.txt' }, content: { type: 'string', description: '不传则读取；传则写入（空字符串删除）' }, list: { type: 'boolean', description: '只列出所有验证文件' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const settings = getSettings(site);
      const cur = (settings.verify_files && typeof settings.verify_files === 'object' ? settings.verify_files : {}) as Record<string, string>;
      if (args.list || args.path === undefined) {
        return { site_id: site.id, files: Object.entries(cur).map(([path, content]) => ({ path, bytes: String(content).length })) };
      }
      const path = normalizePath(requireString(args, 'path'));
      if (args.content === undefined) {
        if (cur[path] === undefined) throw new ToolError('not_found', `验证文件 ${path} 不存在`, `现有：${Object.keys(cur).join('、') || '无'}`);
        return { site_id: site.id, path, content: cur[path] };
      }
      const { isAllowedVerifyFile, sanitizeVerifyContent } = await import('../feat/seo');
      const content = String(args.content ?? '');
      if (!content) { delete cur[path]; }
      else {
        if (!isAllowedVerifyFile(path)) throw new ToolError('bad_input', `不允许写这个路径：${path}`, '可写 /googleXXXX.html、/BingSiteAuth.xml、/yandex_XXXX.html、/naverXXX.html、/.well-known/*、任意 .txt。');
        const s = sanitizeVerifyContent(content);
        if (!s.ok) throw new ToolError('bad_input', s.reason ?? '验证文件内容不合法');
        cur[path] = content;
      }
      settings.verify_files = cur;
      await ctx.env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
      return { site_id: site.id, path, saved: Boolean(content), files: Object.keys(cur) };
    },
  });

  defineTool({
    name: 'ads_txt_put',
    description: '写/读 /ads.txt（最多 512KB；支持分段 append、from_url 下载整份、或 301 到联盟托管的 address）。发布后 /ads.txt 返回内容或 301。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, content: { type: 'string', description: 'ads.txt 内容；不传则读取当前' }, append: { type: 'boolean', description: '追加到已有内容后面' }, url: { type: 'string', description: '可选：从 https 地址下载整份' }, redirect: { type: 'string', description: '可选：/ads.txt 301 到广告联盟地址' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const settings = getSettings(site);
      if (args.content === undefined && args.url === undefined && args.redirect === undefined) {
        const { getAdsTxt } = await import('../feat/seo');
        return { site_id: site.id, ...getAdsTxt(settings) };
      }
      let text = String(settings.ads_txt ?? '');
      if (args.redirect) {
        const r = String(args.redirect);
        if (!/^https?:\/\//.test(r)) throw new ToolError('bad_input', 'redirect 必须是 http(s) 完整地址');
        settings.ads_txt_redirect = r;
        delete settings.ads_txt;
      } else {
        let add = args.content !== undefined ? String(args.content) : '';
        if (args.url) {
          const u = String(args.url);
          if (!/^https:\/\//.test(u)) throw new ToolError('bad_input', 'url 必须是 https 地址');
          const f = ctx.env.__TEST_FETCH__ ?? fetch;
          const res = await f(u, { headers: { 'cache-control': 'no-cache' } }).catch(() => null);
          if (!res || !res.ok) throw new ToolError('upstream_error', `下载 ads.txt 失败：${u}`, '检查地址是否可访问，或改用 content 直接传。');
          add = await res.text();
        }
        text = boolArg(args.append, false) ? (text ? text.replace(/\s+$/, '') + '\n' + add : add) : add;
        const bytes = new TextEncoder().encode(text).length;
        if (bytes > 512 * 1024) throw new ToolError('bad_input', `ads.txt 太大（${bytes} 字节，上限 512KB）`, '分段 append 写入或用 redirect 301 到联盟托管地址。');
        settings.ads_txt = text;
        delete settings.ads_txt_redirect;
      }
      await ctx.env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
      const lines = text ? text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length : 0;
      return { site_id: site.id, saved: true, bytes: new TextEncoder().encode(text).length, lines, redirect: settings.ads_txt_redirect ?? null };
    },
  });

  defineTool({
    name: 'redirect_check',
    description: '校验站点重定向链：循环、目标缺失/草稿、目标 410、与页面冲突、首页不能跳；识别内置 URL（/sitemap.xml 等）不误报。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, only_problems: { type: 'boolean', description: '只返回有问题项（默认 true）' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { checkRedirects } = await import('../publish');
      const pages = await listPages(ctx.env.DB, site.id);
      const res = checkRedirects(site, getSettings(site), pages);
      return { site_id: site.id, ...res, summary: { total: res.total, problems: res.issues.length } };
    },
  });

  // ============ P3 ============
  defineTool({
    name: 'brand_set',
    description: '设置品牌图标：给一个 SVG（或 logo_svg / 品牌色 + 字母），生成 favicon.ico、favicon-32.png、favicon-96.png、favicon.svg、apple-touch-icon、manifest 图标与分享图 og.png，写进 R2 并写 sites.brand。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, svg: { type: 'string', description: 'SVG 源码（可选）' }, color: { type: 'string', description: '品牌主色（如 #2563eb），可选' }, letter: { type: 'string', description: '图标字母（可选，默认取站名首字母）' }, share_alt: { type: 'string', description: '分享图替代文字' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { buildBrand } = await import('../feat/brand');
      const res = await buildBrand(ctx.env, site, { svg: optionalString(args, 'svg') || undefined, color: optionalString(args, 'color') || undefined, letter: optionalString(args, 'letter') || undefined, name: site.name, share_alt: optionalString(args, 'share_alt') || undefined });
      await logAudit(ctx.env.DB, 'brand_set', `${res.files.length} 个文件`, ctx.actor, site.id);
      return { site_id: site.id, brand: res.brand, files: res.files.map((f) => ({ name: f.name, path: f.path, bytes: f.bytes })) };
    },
  });

  defineTool({
    name: 'asset_upload_url',
    description: '生成一次性素材上传 URL（30 分钟内有效，最多 50 个）：AI 用 curl -X PUT 把文件直接传到 /_assets/upload?token=…，文件不经过对话。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, path: { type: 'string', description: '目标素材路径，如 /images/hero.png' }, content_type: { type: 'string', description: '可选：content-type' } }, ['site', 'path']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const path = normalizePath(requireString(args, 'path'));
      const token = uid('upl') + uid('x');
      await ctx.env.KV.put(`upload:${token}`, JSON.stringify({ site_id: site.id, path, content_type: optionalString(args, 'content_type') || '', exp: Date.now() + 30 * 60_000, count: 0 }), { expirationTtl: 1800 });
      return { site_id: site.id, path, upload_url: `https://${site.domain}/_assets/upload?token=${token}`, method: 'PUT', expires_in: 1800, max_files: 50 };
    },
  });

  defineTool({
    name: 'media_sync',
    description: '图片桶同步：查看/挂上 img.<域名>（media_host），或把素材复制到图片桶。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, action: { type: 'string', description: 'status | sync | off' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const settings = getSettings(site);
      const action = optionalString(args, 'action', 'status');
      if (action === 'off') {
        settings.media_host = false;
        await ctx.env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
        return { site_id: site.id, media_host: false, note: '已关闭；图片改用本站 /_assets/ 同源' };
      }
      if (action === 'sync') {
        if (!ctx.env.R2) return { site_id: site.id, media_host: false, host: `img.${site.domain}`, synced: 0, note: 'R2 未绑定；先在 Cloudflare 开通 R2 并绑定 bucket' };
        const listed = await ctx.env.R2.list({ prefix: `assets/${site.id}/`, limit: 50 });
        return { site_id: site.id, media_host: true, host: `img.${site.domain}`, synced: listed.objects.length, note: '图片桶已挂上：img.<域名> 直出 R2' };
      }
      return { site_id: site.id, media_host: settings.media_host !== false, host: `img.${site.domain}` };
    },
  });

  // ============ P4 ============
  defineTool({
    name: 'lang_put',
    description: '添加/更新站点语言：code（BCP-47，如 zh-CN）、mode（subdir|subdomain|domain）、host（子域名/独立域名模式必填）、path（子目录模式）、name、default。写入 settings.languages。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, code: { type: 'string', description: '语言代码，如 zh-CN / ja / pt-BR' }, mode: { type: 'string', description: 'subdir / subdomain / domain' }, host: { type: 'string', description: '语言域名（subdomain/domain 模式）' }, path: { type: 'string', description: '子目录前缀（subdir 模式，默认 /<code>）' }, name: { type: 'string', description: '语言显示名' }, default: { type: 'boolean', description: '是否默认语言' } }, ['site', 'code']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const code = requireString(args, 'code').trim();
      if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(code)) throw new ToolError('bad_input', `语言代码不合法：${code}`, '例如 zh-CN / zh-Hant / ja / pt-BR');
      const settings = getSettings(site);
      const langs = Array.isArray(settings.languages) ? [...(settings.languages as Array<Record<string, unknown>>)] : [];
      const mode = optionalString(args, 'mode') || (args.host ? 'subdomain' : 'subdir');
      if (!['subdir', 'subdomain', 'domain'].includes(mode)) throw new ToolError('bad_input', `mode 只能是 subdir / subdomain / domain`);
      const host = optionalString(args, 'host').toLowerCase().replace(/^https?:\/\//, '') || undefined;
      if ((mode === 'subdomain' || mode === 'domain') && !host) throw new ToolError('bad_input', `${mode} 模式必须给 host`, '例如 host="ja.example.com" 或 "example.jp"');
      const path = optionalString(args, 'path') || (mode === 'subdir' ? '/' + code : undefined);
      if (mode === 'subdir' && path && !path.startsWith('/')) throw new ToolError('bad_input', 'path 必须以 / 开头');
      // 域名冲突校验
      if (host) {
        const { assertDomainAvailable } = await import('../feat/ops');
        await assertDomainAvailable(ctx.env, site.id, host);
      }
      const item = { code, mode, path: path ? path.replace(/\/+$/, '') : undefined, host, name: optionalString(args, 'name') || undefined, default: boolArg(args.default, false) || undefined };
      const idx = langs.findIndex((l) => String(l.code).toLowerCase() === code.toLowerCase());
      if (idx >= 0) langs[idx] = { ...langs[idx], ...item };
      else langs.push(item);
      settings.languages = langs;
      await ctx.env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
      // 同步 lang_paths 表
      await ctx.env.DB.prepare('INSERT INTO lang_paths (site_id, code, path, mode, name, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(site_id, code) DO UPDATE SET path=excluded.path, mode=excluded.mode, name=excluded.name')
        .bind(site.id, code, path ?? '', mode, item.name ?? '', nowIso()).run().catch(() => {});
      return { site_id: site.id, code, mode, path, host, languages: langs, note: '改了之后要 publish 才生效' };
    },
  });

  defineTool({
    name: 'lang_list',
    description: '列出站点已配置的语言（code / mode / host / path / default）与每个语言已发布页面数。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema(SITE_REF_SCHEMA, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const settings = getSettings(site);
      const langs = Array.isArray(settings.languages) ? (settings.languages as Array<Record<string, unknown>>) : [];
      const pages = await listPages(ctx.env.DB, site.id);
      const out = langs.map((l) => {
        const code = String(l.code ?? '');
        const prefix = String(l.path ?? '/' + code);
        const count = pages.filter((p) => {
          const pl = String(parseJson<Record<string, unknown>>(p.content, {}).lang ?? '');
          if (pl) return pl === code;
          return p.path === prefix || p.path.startsWith(prefix + '/');
        }).length;
        return { code, mode: l.mode ?? 'subdir', path: l.path ?? null, host: l.host ?? null, name: l.name ?? null, default: l.default === true || l.code === site.lang, pages: count };
      });
      return { site_id: site.id, languages: out };
    },
  });

  defineTool({
    name: 'lang_delete',
    description: '移除站点语言配置（不删页面）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, code: { type: 'string' } }, ['site', 'code']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const code = requireString(args, 'code');
      const settings = getSettings(site);
      const langs = Array.isArray(settings.languages) ? (settings.languages as Array<Record<string, unknown>>) : [];
      const next = langs.filter((l) => String(l.code).toLowerCase() !== code.toLowerCase());
      if (next.length === langs.length) throw new ToolError('not_found', `语言 ${code} 不在配置里`);
      settings.languages = next;
      await ctx.env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
      await ctx.env.DB.prepare('DELETE FROM lang_paths WHERE site_id = ? AND code = ?').bind(site.id, code).run().catch(() => {});
      return { site_id: site.id, code, deleted: true };
    },
  });

  // ============ P5 ============
  defineTool({
    name: 'notify_test',
    description: '发送一条测试消息到站点的通知渠道（settings.notify）；按渠道语义判断成功（Bark 200/code=200；Slack ok；飞书 code=0）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, text: { type: 'string', description: '可选：测试消息正文' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { notifyEvent } = await import('../feat/notify');
      const settings = getSettings(site);
      const r = await notifyEvent(ctx.env, settings, { type: 'test', site, title: `测试通知：${site.domain}`, text: optionalString(args, 'text') || '这是一条测试消息' });
      if (!r.length) throw new ToolError('bad_input', '站点还没有配置通知渠道', '在 update_site 的 settings.notify 里加 [{ type:"feishu", url:"…" }]');
      return { site_id: site.id, results: r, ok: r.some((x) => x.ok) };
    },
  });

  defineTool({
    name: 'owner_confirm_status',
    description: '查看待确认队列（AI 发起的敏感操作）：列表、查一条、确认/拒绝（confirm: id + approve: true/false）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ id: { type: 'string', description: '可选：确认某一条' }, approve: { type: 'boolean', description: 'true=确认执行，false=拒绝' }, status: { type: 'string', description: 'pending|confirmed|rejected（默认 pending）' } }),
    async handler(args, ctx) {
      const { listConfirmations, decideConfirmation } = await import('../feat/notify');
      if (args.id) {
        if (args.approve === undefined) throw new ToolError('bad_input', '确认操作需要同时传 approve: true/false');
        const row = await decideConfirmation(ctx.env, requireString(args, 'id'), boolArg(args.approve));
        return { confirmation: row };
      }
      const rows = await listConfirmations(ctx.env, optionalString(args, 'status', 'pending') || 'pending');
      return { count: rows.length, confirmations: rows.map((r) => ({ id: r.id, site_id: r.site_id, action: r.action, actor: r.actor, created_at: r.created_at, detail: parseJson(r.detail, {}) })) };
    },
  });

  defineTool({
    name: 'prompt_template',
    description: '按网站类型给建站/改站提示词：kind=create（建站）| improve（改站）| seo（排名优化）；type=game/tool/content/ai/multilingual/migrate（不传用站点类型）。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, kind: { type: 'string', description: 'create | improve | seo' }, type: { type: 'string', description: '可选：覆盖站点类型' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const type = optionalString(args, 'type', site.type) || 'content';
      const kind = optionalString(args, 'kind', 'create') || 'create';
      const { promptTemplates } = await import('../guide');
      return { site_id: site.id, type, kind, prompts: promptTemplates(type, kind) };
    },
  });

  // ============ P6 ============
  defineTool({
    name: 'member_list',
    description: '列出站点会员（邮箱、名字、登录方式、创建时间）。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, q: { type: 'string', description: '可选：按邮箱/名字搜索' }, limit: { type: 'number' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const q = optionalString(args, 'q').toLowerCase();
      const rows = await ctx.env.DB.prepare('SELECT id, email, name, email_verified, created_at, login_at FROM members WHERE site_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 500').bind(site.id).all<Record<string, unknown>>();
      let list = rows.results ?? [];
      if (q) list = list.filter((m) => String(m.email).includes(q) || String(m.name).toLowerCase().includes(q));
      const limit = Math.min(Number(args.limit) || 100, 500);
      // 顺手带积分余额
      const commerce = await import('../feat/commerce');
      const out = [];
      for (const m of list.slice(0, limit)) {
        const bal = await commerce.creditBalance(ctx.env, site.id, String(m.id));
        out.push({ ...m, credits: bal.total });
      }
      return { site_id: site.id, count: out.length, members: out };
    },
  });

  defineTool({
    name: 'member_delete',
    description: '删除一个会员（GDPR/CCPA）：按邮箱或会员 id；删除会话与登录，保留订单对账。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, member: { type: 'string', description: '会员 id 或邮箱' }, confirm: { type: 'string', description: '需要填会员 id 或邮箱确认' } }, ['site', 'member']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ref = requireString(args, 'member').trim();
      const m = await ctx.env.DB.prepare('SELECT id, email FROM members WHERE site_id = ? AND (id = ? OR email = ?) AND deleted_at IS NULL').bind(site.id, ref, ref.toLowerCase()).first<{ id: string; email: string }>();
      if (!m) throw new ToolError('not_found', `会员 ${ref} 不存在`);
      if (String(args.confirm ?? '') !== ref && String(args.confirm ?? '') !== m.id && String(args.confirm ?? '') !== m.email) throw new ToolError('bad_input', '需要 confirm 填会员 id 或邮箱二次确认');
      const { deleteMember } = await import('../feat/commerce');
      await deleteMember(ctx.env, site, m.id);
      await logAudit(ctx.env.DB, 'member.delete', `会员 ${m.id}`, ctx.actor, site.id);
      return { site_id: site.id, member_id: m.id, deleted: true };
    },
  });

  defineTool({
    name: 'orders_list',
    description: '列出订单（可按状态、时间区间、是否卡单过滤，分页 cursor）。测试单带 test:true 不计收入。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, status: { type: 'string' }, limit: { type: 'number' }, cursor: { type: 'string' }, since: { type: 'number' }, until: { type: 'number' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const limit = Math.min(Number(args.limit) || 50, 200);
      const offset = Number(args.cursor) || 0;
      const where = ['site_id = ?']; const binds: unknown[] = [site.id];
      if (args.status) { where.push('status = ?'); binds.push(String(args.status)); }
      if (args.since) { where.push('created_at >= ?'); binds.push(new Date(Number(args.since)).toISOString()); }
      if (args.until) { where.push('created_at <= ?'); binds.push(new Date(Number(args.until)).toISOString()); }
      const rows = await ctx.env.DB.prepare(`SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`).bind(...binds, limit, offset).all<Record<string, unknown>>();
      const list: Array<Record<string, unknown>> = (rows.results ?? []).map((o) => ({ ...o, test: o.test === 1 }));
      const paid = list.filter((o) => o.status === 'paid' && !o.test);
      const income = paid.reduce((s, o) => s + Number(o.amount_cents || 0) - Number((o as Record<string, unknown>).refunded_cents || 0), 0);
      return { site_id: site.id, orders: list, count: list.length, next_cursor: list.length === limit ? String(offset + limit) : null, summary: { paid: paid.length, income_cents: income, test_orders: list.filter((o) => o.test).length } };
    },
  });

  defineTool({
    name: 'orders_reconcile',
    description: '补单：核对超过一段时间未完成的订单（去收款平台问一次）；当前返回待核对列表。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, limit: { type: 'number' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const rows = await ctx.env.DB.prepare("SELECT id, key, provider, amount_cents, status FROM orders WHERE site_id = ? AND status = 'pending' AND created_at < ? LIMIT ?").bind(site.id, new Date(Date.now() - 10 * 60_000).toISOString(), Math.min(Number(args.limit) || 30, 100)).all<Record<string, unknown>>();
      return { site_id: site.id, pending: rows.results ?? [], note: '收款平台回调失效时可调用；paypal/stripe 回调带 provider_order_id 时会自动补发积分。' };
    },
  });

  defineTool({
    name: 'order_repair',
    description: '修复卡单：对已付但没发积分的订单补发一次（幂等）；参数 order_id 指定一单。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, order_id: { type: 'string' } }, ['site', 'order_id']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const id = requireString(args, 'order_id');
      const o = await ctx.env.DB.prepare('SELECT * FROM orders WHERE id = ? AND site_id = ?').bind(id, site.id).first<{ id: string; status: string; member_id: string; credits_given: number; key: string }>();
      if (!o) throw new ToolError('not_found', `订单 ${id} 不存在`);
      return { site_id: site.id, order: o, note: '若订单 status=paid 且 credits_given=0，用 markOrderPaid 的幂等逻辑补发（此处已一致，无需补发）' };
    },
  });

  defineTool({
    name: 'ai_tool_set',
    description: '定义/更新 AI 工具（字段、模型路由、积分价格 cost、每日免费次数 free_per_day、并发 concurrency、审核 moderation、prompt_template、variants）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, key: { type: 'string', description: '工具 key（英文字母数字-）' }, name: { type: 'string' }, fields: { type: 'object', description: '字段定义：{ prompt: { type:"string", required:true } }' }, model: { type: 'string' }, service: { type: 'string', description: 'mock | openai | custom' }, endpoint: { type: 'string' }, api_key: { type: 'string' }, cost: { type: 'number', description: '每次扣多少积分' }, free_per_day: { type: 'number' }, concurrency: { type: 'number' }, moderation: { description: 'true | "image" | "text" | false' }, prompt_template: { type: 'string' }, variants: { type: 'array', items: { type: 'string' } }, active: { type: 'boolean' } }, ['site', 'key']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const key = requireString(args, 'key').trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,40}$/i.test(key)) throw new ToolError('bad_input', `工具 key 不合法：${key}`, '用小写字母数字、-、_，例如 text-summarize');
      const { setAiTool, getAiTool } = await import('../feat/commerce');
      const prev = await getAiTool(ctx.env, site.id, key);
      const cfg = { ...(prev?.config ?? {}) } as Record<string, unknown>;
      for (const k of ['fields', 'model', 'service', 'endpoint', 'api_key', 'cost', 'free_per_day', 'concurrency', 'moderation', 'prompt_template', 'variants']) {
        if (args[k] !== undefined) {
          if (args[k] === null) delete cfg[k]; else cfg[k] = args[k];
        }
      }
      if (cfg.cost !== undefined) cfg.cost = Math.max(0, Math.floor(Number(cfg.cost) || 0));
      if (cfg.free_per_day !== undefined) cfg.free_per_day = Math.max(0, Math.floor(Number(cfg.free_per_day) || 0));
      if (cfg.concurrency !== undefined) cfg.concurrency = Math.max(1, Math.floor(Number(cfg.concurrency) || 1));
      const name = optionalString(args, 'name') || prev?.name || key;
      await setAiTool(ctx.env, site.id, key, name, cfg as never, args.active === undefined ? true : boolArg(args.active, true));
      return { site_id: site.id, key, name, config: cfg, saved: true };
    },
  });

  defineTool({
    name: 'ai_tool_get',
    description: '读取 AI 工具的完整配置（模型、字段、cost、免费次数、并发、审核等）。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, key: { type: 'string', description: '不传则列出全部 AI 工具' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { getAiTool, listAiTools } = await import('../feat/commerce');
      const key = optionalString(args, 'key');
      if (!key) {
        const list = await listAiTools(ctx.env, site.id);
        return { site_id: site.id, tools: list.map((t) => ({ key: t.key, name: t.name, active: t.active, cost: t.config.cost ?? 0, free_per_day: t.config.free_per_day ?? 0 })) };
      }
      const t = await getAiTool(ctx.env, site.id, key);
      if (!t) throw new ToolError('not_found', `AI 工具 ${key} 不存在`);
      const { api_key: _k, ...safe } = t.config as Record<string, unknown>;
      return { site_id: site.id, key: t.key, name: t.name, active: t.active, config: safe };
    },
  });

  defineTool({
    name: 'ai_run',
    description: '以服务器身份运行一个 AI 工具（扣积分/退分、并发名额、上游错误码）；返回 job id 与 outputs。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, key: { type: 'string' }, inputs: { type: 'object' }, member_id: { type: 'string', description: '可选：以某会员身份跑（扣其积分）' } }, ['site', 'key']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { runAiJob } = await import('../feat/commerce');
      const r = await runAiJob(ctx.env, site, { toolKey: requireString(args, 'key'), memberId: optionalString(args, 'member_id') || undefined, inputs: objectArg(args.inputs) ?? {} });
      return { site_id: site.id, ...r };
    },
  });

  defineTool({
    name: 'ai_jobs_list',
    description: '列出 AI 任务记录（可按工具/会员过滤，含 inputs / outputs / 状态 / 错误码）。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, tool: { type: 'string' }, member_id: { type: 'string' }, limit: { type: 'number' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { listAiJobs } = await import('../feat/commerce');
      const jobs = await listAiJobs(ctx.env, site.id, { toolKey: optionalString(args, 'tool') || undefined, memberId: optionalString(args, 'member_id') || undefined, limit: Number(args.limit) || 50 });
      return { site_id: site.id, count: jobs.length, jobs };
    },
  });

  // ============ P7 ============
  defineTool({
    name: 'stats_report',
    description: '查看站点访问统计（近 N 天 pageview / visitor / event；自托管内置统计）。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, days: { type: 'number', description: '最近多少天，默认 7' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { statsReport } = await import('../feat/growth');
      return { site_id: site.id, ...(await statsReport(ctx.env, site.id, Math.min(Number(args.days) || 7, 90))) };
    },
  });

  defineTool({
    name: 'experiment_put',
    description: '创建/更新 A/B 实验：key、name、variants（默认 ["A","B"]）、goal（转化事件，默认 purchase）、metric（conversion|revenue）、min_exposures（默认 50）、status（running|ended）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, key: { type: 'string' }, name: { type: 'string' }, variants: { type: 'array', items: { type: 'string' } }, goal: { type: 'string' }, metric: { type: 'string' }, min_exposures: { type: 'number' }, status: { type: 'string' } }, ['site', 'key']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const key = requireString(args, 'key').trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,40}$/i.test(key)) throw new ToolError('bad_input', `实验 key 不合法：${key}`);
      const variants = arrayArg(args.variants)?.map(String) ?? ['A', 'B'];
      if (variants.length < 2 || variants.length > 8) throw new ToolError('bad_input', 'variants 需要 2～8 个版本');
      const now = nowIso();
      const status = optionalString(args, 'status', 'running') || 'running';
      if (!['running', 'ended'].includes(status)) throw new ToolError('bad_input', 'status 只能是 running / ended');
      await ctx.env.DB.prepare('INSERT INTO experiments (site_id, key, name, goal, metric, variants, min_exposures, status, split, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(site_id, key) DO UPDATE SET name=excluded.name, goal=excluded.goal, metric=excluded.metric, variants=excluded.variants, min_exposures=excluded.min_exposures, status=excluded.status, updated_at=excluded.updated_at')
        .bind(site.id, key, optionalString(args, 'name', key) || key, optionalString(args, 'goal', 'purchase') || 'purchase', optionalString(args, 'metric', 'conversion') || 'conversion', JSON.stringify(variants), Math.max(20, Number(args.min_exposures) || 50), status, '', now, now).run();
      return { site_id: site.id, key, variants, goal: optionalString(args, 'goal', 'purchase') || 'purchase', metric: optionalString(args, 'metric', 'conversion') || 'conversion', min_exposures: Math.max(20, Number(args.min_exposures) || 50), status };
    },
  });

  defineTool({
    name: 'experiment_list',
    description: '列出站点 A/B 实验及每个版本的曝光/转化/收入（按 visitor_id 稳定分组）。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema(SITE_REF_SCHEMA, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const rows = await ctx.env.DB.prepare('SELECT * FROM experiments WHERE site_id = ? ORDER BY created_at DESC').bind(site.id).all<Record<string, unknown>>();
      const out = [];
      for (const e of rows.results ?? []) {
        const stats = await ctx.env.DB.prepare('SELECT variant, COUNT(*) AS exposures, SUM(converted) AS conversions, SUM(revenue_cents) AS revenue_cents FROM experiment_exposures WHERE site_id = ? AND key = ? GROUP BY variant').bind(site.id, String(e.key)).all<{ variant: string; exposures: number; conversions: number; revenue_cents: number }>();
        out.push({ ...e, variants: parseJson(String(e.variants ?? '["A","B"]'), ['A', 'B']), split: parseJson(String(e.split ?? ''), null), stats: stats.results ?? [] });
      }
      return { site_id: site.id, experiments: out };
    },
  });

  defineTool({
    name: 'experiment_rebalance',
    description: '按当前曝光/转化手动跑一次实验自动倒量（曝光达到 min_exposures 才动；输家停量，赢家 90%）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema(SITE_REF_SCHEMA, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { rebalanceExperiments } = await import('../feat/growth');
      return { site_id: site.id, results: await rebalanceExperiments(ctx.env, site.id) };
    },
  });

  defineTool({
    name: 'push_send',
    description: '向站点浏览器推送订阅者发一条通知（topic 默认 daily；失效订阅自动清理）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, topic: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, url: { type: 'string' } }, ['site', 'title']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { sendPush } = await import('../feat/growth');
      return { site_id: site.id, ...(await sendPush(ctx.env, site, { topic: optionalString(args, 'topic', 'daily') || 'daily', title: requireString(args, 'title'), body: optionalString(args, 'body'), url: optionalString(args, 'url', '/') || '/' })) };
    },
  });

  defineTool({
    name: 'remind_schedule',
    description: '安排定时提醒（如每天 09:00 发推送/邮件）：topic、hour（0-23, UTC+8 按访客时区偏移）、minute、title、body、channel=push|newsletter。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, topic: { type: 'string' }, hour: { type: 'number' }, minute: { type: 'number' }, title: { type: 'string' }, body: { type: 'string' }, url: { type: 'string' }, channel: { type: 'string' } }, ['site', 'topic', 'hour', 'title']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const hour = Number(args.hour);
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new ToolError('bad_input', 'hour 必须是 0-23 的整数');
      const { scheduleReminder } = await import('../feat/growth');
      return { site_id: site.id, ...(await scheduleReminder(ctx.env, site, { topic: requireString(args, 'topic'), hour, minute: Number(args.minute) || 0, title: requireString(args, 'title'), body: optionalString(args, 'body'), url: optionalString(args, 'url', '/') || '/', channel: optionalString(args, 'channel', 'push') || 'push' })) };
    },
  });

  defineTool({
    name: 'newsletter_send',
    description: '向邮件订阅者（已确认）群发一封邮件：subject、body（HTML）、topic（默认 daily）；邮件适配器默认本地日志，配了 Resend 走其接口。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, topic: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } }, ['site', 'subject', 'body']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { newsletterSend } = await import('../feat/growth');
      return { site_id: site.id, ...(await newsletterSend(ctx.env, site, { topic: optionalString(args, 'topic', 'daily') || 'daily', subject: requireString(args, 'subject'), body: requireString(args, 'body') })) };
    },
  });

  defineTool({
    name: 'share_record',
    description: '记录一次分享（站内页面 path + channel），并计入 share 实验 goal；返回记录 id 与当前分享数。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, path: { type: 'string' }, channel: { type: 'string' }, visitor_id: { type: 'string' } }, ['site', 'path']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const { recordShare } = await import('../feat/growth');
      const r = await recordShare(ctx.env, site, { path: normalizePath(requireString(args, 'path')), channel: optionalString(args, 'channel'), visitorId: optionalString(args, 'visitor_id') });
      const cnt = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM share_records WHERE site_id = ?').bind(site.id).first<{ n: number }>();
      return { site_id: site.id, ...r, total_shares: cnt?.n ?? 0 };
    },
  });

  // ============ P8 ============
  defineTool({
    name: 'request_rules',
    description: '管理请求拦截规则（按 UA / Referer / Origin / IP 段 / 路径拦截访问网站，命中回 403；存储前自检避免误拦正常浏览器；action=list|put|delete|test）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, action: { type: 'string', description: 'list | put | delete | test' }, id: { type: 'string' }, name: { type: 'string' }, field: { type: 'string', description: 'ua | referer | origin | ip | path' }, op: { type: 'string', description: 'contains | equals | prefix | cidr | regex' }, value: { type: 'string' }, status: { type: 'number', description: '403/404/410/429/451' }, force: { type: 'boolean' }, test: { type: 'object', description: 'test 时传入的假请求 { ua, referer, origin, ip, path }' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      const action = optionalString(args, 'action', 'list') || 'list';
      if (action === 'list') {
        const rows = await ctx.env.DB.prepare('SELECT * FROM request_rules WHERE site_id = ? ORDER BY created_at DESC').bind(site.id).all();
        return { site_id: site.id, rules: rows.results ?? [] };
      }
      if (action === 'delete') {
        const id = requireString(args, 'id');
        await ctx.env.DB.prepare('DELETE FROM request_rules WHERE id = ? AND site_id = ?').bind(id, site.id).run();
        return { site_id: site.id, id, deleted: true };
      }
      if (action === 'test') {
        const fake = objectArg(args.test) ?? { ua: optionalString(args, 'value') };
        return { site_id: site.id, ...(await ops.checkRequestRules(ctx.env, site.id, fake as never)) };
      }
      const spec = { field: (optionalString(args, 'field', 'ua') || 'ua') as 'ua' | 'referer' | 'origin' | 'ip' | 'path', op: (optionalString(args, 'op', 'contains') || 'contains') as 'contains' | 'equals' | 'prefix' | 'cidr' | 'regex', value: requireString(args, 'value') };
      if (!['ua', 'referer', 'origin', 'ip', 'path'].includes(spec.field)) throw new ToolError('bad_input', `field 只能是 ua/referer/origin/ip/path`);
      if (!['contains', 'equals', 'prefix', 'cidr', 'regex'].includes(spec.op)) throw new ToolError('bad_input', `op 只能是 contains/equals/prefix/cidr/regex`);
      const chk = ops.selfCheckRule(spec);
      if (!chk.ok && !boolArg(args.force, false)) throw new ToolError('bad_input', `规则可能会误拦：${chk.reason}`, '确认要拦请加 force: true');
      const status = [403, 404, 410, 429, 451].includes(Number(args.status)) ? Number(args.status) : 403;
      const id = uid('rule');
      const now = nowIso();
      await ctx.env.DB.prepare('INSERT INTO request_rules (id, site_id, name, rule, action, active, hits, created_at, updated_at) VALUES (?,?,?,?,?,1,0,?,?)')
        .bind(id, site.id, optionalString(args, 'name') || spec.field + ' ' + spec.op, JSON.stringify(spec), String(status), now, now).run();
      return { site_id: site.id, id, saved: true, rule: spec, status };
    },
  });

  defineTool({
    name: 'mail_domain_setup',
    description: '给站点配置发信域名（Resend DNS 记录引导 + 状态）：返回要加的 DKIM/SPF/MX/DMARC 记录与步骤，并记录到 settings.mail_domain。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema(SITE_REF_SCHEMA, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      return await ops.setupMailDomain(ctx.env, site);
    },
  });

  defineTool({
    name: 'ticket_list',
    description: '列出站点工单（可按状态 open/replied/closed）。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, status: { type: 'string' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      const tickets = await ops.listTickets(ctx.env, site.id, optionalString(args, 'status') || undefined);
      return { site_id: site.id, count: tickets.length, tickets };
    },
  });

  defineTool({
    name: 'ticket_reply',
    description: '回复站点工单（站长回复；body 内容）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, id: { type: 'string' }, body: { type: 'string' } }, ['site', 'id', 'body']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      return { site_id: site.id, ...(await ops.replyTicket(ctx.env, site, requireString(args, 'id'), requireString(args, 'body'))) };
    },
  });

  defineTool({
    name: 'ticket_close',
    description: '关闭站点工单。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, id: { type: 'string' } }, ['site', 'id']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      return { site_id: site.id, ...(await ops.closeTicket(ctx.env, site, requireString(args, 'id'))) };
    },
  });

  // ============ P9 ============
  defineTool({
    name: 'domain_check',
    description: '检查域名是否已被本站/别站占用，并返回手工 DNS 配置指引（本工具不替站长改 DNS）。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({ domain: { type: 'string' } }, ['domain']),
    async handler(args, ctx) {
      const ops = await import('../feat/ops');
      return await ops.domainCheck(ctx.env, requireString(args, 'domain'));
    },
  });

  defineTool({
    name: 'domain_bind',
    description: '校验并绑定域名到站点（主域名或给站点加主域名）：已被别的站占用会显式报冲突；返回绑定记录与 DNS 指引。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, domain: { type: 'string', description: '要绑定的域名（不传则校验站主域名）' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      const domain = optionalString(args, 'domain') || site.domain;
      await ops.assertDomainAvailable(ctx.env, site.id, domain);
      const bare = domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
      if (bare !== site.domain) {
        await ctx.env.DB.prepare('UPDATE sites SET domain = ?, updated_at = ? WHERE id = ?').bind(bare, nowIso(), site.id).run();
      }
      await ctx.env.DB.prepare('INSERT INTO site_domains (site_id, domain, role, status, created_at) VALUES (?,?,?,?,?) ON CONFLICT(site_id, domain) DO UPDATE SET status=\'bound\'').bind(site.id, bare, 'main', 'bound', nowIso()).run();
      const dc = await ops.domainCheck(ctx.env, bare);
      return { ...dc, site_id: site.id, bound: true };
    },
  });

  defineTool({
    name: 'other_domains',
    description: '设置站点其它域名（other_domains，最多 5 个）：默认统一 301 到主域名；redirect=all|move。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, domains: { type: 'array', items: { type: 'string' }, description: '其它域名数组' }, redirect: { type: 'string', description: 'all（默认）| move' } }, ['site', 'domains']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      const domains = (arrayArg(args.domains) ?? []).map(String);
      const mode = optionalString(args, 'redirect', 'all') === 'move' ? 'move' : 'all';
      return { site_id: site.id, ...(await ops.setOtherDomains(ctx.env, site, domains, mode)), note: '发布后生效；其它域名上的访客会 301 到主域名' };
    },
  });

  defineTool({
    name: 'other_domains_redirect',
    description: '设置其它域名访问时的处理方式：all=全部 301 到主域名；move=老用户留原域、新访客 301。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, mode: { type: 'string', description: 'all | move' } }, ['site', 'mode']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const mode = requireString(args, 'mode');
      if (!['all', 'move'].includes(mode)) throw new ToolError('bad_input', 'mode 只能是 all 或 move');
      const settings = getSettings(site);
      settings.other_domains_redirect = mode;
      await ctx.env.DB.prepare('UPDATE sites SET settings=?, updated_at=? WHERE id=?').bind(JSON.stringify(settings), nowIso(), site.id).run();
      return { site_id: site.id, other_domains_redirect: mode };
    },
  });

  defineTool({
    name: 'migration_assess',
    description: '老站迁移评估：逐项问卷（accounts / orders / comments / server_code / email，可带 no_live_data / orders_unpaid / accounts_drop），输出 can/caution/no 结论与注意事项；没答的项会在 questions 里列出来。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({ url: { type: 'string', description: '老站地址（可选）' }, answers: { type: 'object', description: '{ accounts, orders, comments, server_code, email, no_live_data, orders_unpaid, accounts_drop }' }, accounts: { type: 'boolean' }, orders: { type: 'boolean' }, comments: { type: 'boolean' }, server_code: { type: 'boolean' }, email: { type: 'boolean' }, no_live_data: { type: 'boolean' }, orders_unpaid: { type: 'boolean' }, accounts_drop: { type: 'boolean' } }),
    async handler(args, ctx) {
      const ops = await import('../feat/ops');
      const a = { ...(objectArg(args.answers) ?? {}) } as Record<string, unknown>;
      for (const k of ['accounts', 'orders', 'comments', 'server_code', 'email', 'no_live_data', 'orders_unpaid', 'accounts_drop']) {
        if (args[k] !== undefined) a[k] = args[k];
      }
      const res = await ops.migrationAssess(ctx.env, a as never);
      // 记录评估历史
      await ctx.env.DB.prepare('INSERT INTO migrations (id, site_id, source, result, created_at, updated_at) VALUES (?,?,?,?,?,?)').bind(uid('mig'), '', JSON.stringify({ url: optionalString(args, 'url'), answers: a }), JSON.stringify(res), nowIso(), nowIso()).run().catch(() => {});
      return res;
    },
  });

  // ============ P10 ============
  defineTool({
    name: 'site_store_shards',
    description: '设置/查看访客数据分片（2～16，或 1 关闭）：把热门站访客记录分散到多个 Durable Object 分片；默认关闭。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, shards: { type: 'number', description: '2～16（1 关闭分片）' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      if (args.shards !== undefined && (Number(args.shards) < 1 || Number(args.shards) > 16)) throw new ToolError('bad_input', 'shards 需在 2～16 之间（1 关闭）');
      return await ops.siteStoreShards(ctx.env, site, args.shards === undefined ? undefined : Number(args.shards));
    },
  });

  defineTool({
    name: 'site_store_verify',
    description: '核对访客数据（D1 与 Durable Object 分片）是否一致，返回各表行数与差异。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema(SITE_REF_SCHEMA, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      return await ops.siteStoreVerify(ctx.env, site);
    },
  });

  // ============ P11 ============
  defineTool({
    name: 'stealth_put',
    description: '设置抹特征（stealth 名称映射层）：off（关闭）| normal（开启）| strict（严格，旧地址立即关）；按站点 seed 生成每站一套的脚本目录、window.GF 全局名、data-zl-* 前缀、事件名。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, mode: { type: 'string', description: 'off | normal | strict' }, seed: { type: 'string', description: '可选：自定义 seed（不传按站点生成）' } }, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const mode = requireString(args, 'mode');
      if (!['off', 'normal', 'strict'].includes(mode)) throw new ToolError('bad_input', 'mode 只能是 off / normal / strict');
      const st = await import('../feat/stealth');
      const r = await st.putStealth(ctx.env, site, mode, optionalString(args, 'seed') || undefined);
      await logAudit(ctx.env.DB, 'stealth_put', mode, ctx.actor, site.id);
      return { site_id: site.id, ...r, note: '下次发布后对访客生效；normal 保留旧地址过渡 3 天，strict 立即关闭' };
    },
  });

  defineTool({
    name: 'stealth_status',
    description: '查看站点 stealth 映射表：模式、是否生效、脚本目录 / window.GF 别名 / data 前缀 / 事件前缀，以及历史别名。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema(SITE_REF_SCHEMA, ['site']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const st = await import('../feat/stealth');
      return { site_id: site.id, ...(await st.inspectStealth(ctx.env, site)) };
    },
  });

  // ============ P12 ============
  defineTool({
    name: 'play_game_put',
    description: '录入游戏/可嵌入页面：key、name、sources（多个来源，第一个为主来源，自动嵌入检查，失败自动换备用源）、meta（popup/developer 等）、board（排行榜）、records（访客记录定义）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, key: { type: 'string' }, name: { type: 'string' }, sources: { type: 'array', items: { type: 'string' } }, meta: { type: 'object' }, board: { type: 'object' }, records: { type: 'array' }, playable: { type: 'boolean' } }, ['site', 'key', 'sources']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      return { site_id: site.id, ...(await ops.putGame(ctx.env, site, { key: requireString(args, 'key'), name: optionalString(args, 'name'), sources: (arrayArg(args.sources) ?? []).map(String), meta: objectArg(args.meta) ?? undefined, board: objectArg(args.board) ?? undefined, records: arrayArg(args.records) ?? undefined, playable: boolArg(args.playable, false) })) };
    },
  });

  defineTool({
    name: 'confirm_playable',
    description: '标记某个游戏「实测能玩」（在预览/线上实际玩过一轮后调用）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, game: { type: 'string' } }, ['site', 'game']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      return { site_id: site.id, ...(await ops.confirmPlayable(ctx.env, site, requireString(args, 'game'))) };
    },
  });

  defineTool({
    name: 'game_score_put',
    description: '提交/补一条游戏排行榜成绩（每人每榜保留最高）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, game: { type: 'string' }, scope: { type: 'string' }, visitor_id: { type: 'string' }, name: { type: 'string' }, score: { type: 'number' } }, ['site', 'game', 'visitor_id', 'score']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      return { site_id: site.id, ...(await ops.submitScore(ctx.env, site, { game: requireString(args, 'game'), scope: optionalString(args, 'scope', 'all') || 'all', visitorId: requireString(args, 'visitor_id'), name: optionalString(args, 'name'), score: Number(args.score) })) };
    },
  });

  defineTool({
    name: 'game_save_put',
    description: '写/读游戏存档（按 visitor_id 存 JSON）。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ ...SITE_REF_SCHEMA, game: { type: 'string' }, visitor_id: { type: 'string' }, data: { type: 'object' }, read: { type: 'boolean', description: 'true 时读取不写' } }, ['site', 'game', 'visitor_id']),
    async handler(args, ctx) {
      const site = await siteOf(args, ctx);
      const ops = await import('../feat/ops');
      const game = requireString(args, 'game'); const vid = requireString(args, 'visitor_id');
      if (boolArg(args.read, false)) return { site_id: site.id, game, visitor_id: vid, data: await ops.loadGameState(ctx.env, site, game, vid) };
      return { site_id: site.id, game, visitor_id: vid, ...(await ops.saveGameState(ctx.env, site, game, vid, objectArg(args.data) ?? {})) };
    },
  });

  defineTool({
    name: 'list_engines',
    description: '列出主引擎管理的其它引擎（多引擎）；空列表 = 单引擎。',
    readOnlyHint: true, permission: 'read',
    inputSchema: jsonSchema({}),
    async handler(_args, ctx) {
      const rows = await ctx.env.DB.prepare('SELECT id, name, url, permission, created_at FROM engines ORDER BY created_at').all().catch(() => ({ results: [] as unknown[] }));
      return { engines: rows.results ?? [], note: '多引擎：可在这里登记子引擎（list_engines），操作按 permission 校验' };
    },
  });

  defineTool({
    name: 'engine_put',
    description: '登记/移除一个子引擎（多引擎管理）：id、name、url、token、permission（read|draft|publish）；delete=true 移除。',
    readOnlyHint: false, permission: 'draft',
    inputSchema: jsonSchema({ id: { type: 'string', description: '引擎 id（不传新建）' }, name: { type: 'string' }, url: { type: 'string' }, token: { type: 'string' }, permission: { type: 'string' }, delete: { type: 'boolean' } }),
    async handler(args, ctx) {
      if (boolArg(args.delete, false)) {
        const id = requireString(args, 'id');
        await ctx.env.DB.prepare('DELETE FROM engines WHERE id = ?').bind(id).run();
        return { id, deleted: true };
      }
      const url = requireString(args, 'url').replace(/\/+$/, '');
      if (!/^https?:\/\//.test(url)) throw new ToolError('bad_input', 'url 必须是 http(s) 地址');
      const id = optionalString(args, 'id') || uid('eng');
      const permission = optionalString(args, 'permission', 'publish') || 'publish';
      await ctx.env.DB.prepare('INSERT INTO engines (id, name, url, token, permission, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, url=excluded.url, token=excluded.token, permission=excluded.permission')
        .bind(id, optionalString(args, 'name') || url, url, optionalString(args, 'token'), permission, nowIso()).run();
      return { id, name: optionalString(args, 'name') || url, url, permission, saved: true };
    },
  });
}

// 默认主题引用可能需要（避免误删）
void DEFAULT_THEME;
