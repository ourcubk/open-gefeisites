// MCP 主干链路：create_site → theme → page → check → publish → 访问 → 版本/回滚
import { describe, it, expect, beforeEach } from 'vitest';
import { SELF } from 'cloudflare:test';
import { resetDb, rpc, callTool, E, siteFetch, siteRequest } from './helpers';

const DOMAIN = 'demo-open.test';

describe('MCP 基础协议', () => {
  beforeEach(async () => { await resetDb(); });

  it('tools/list 带 readOnlyHint 注解，工具数 > 20', async () => {
    const r = await rpc('tools/list', {}, 'dev-token');
    expect(r.status).toBe(200);
    const tools: any[] = r.body.result.tools;
    expect(tools.length).toBeGreaterThanOrEqual(26);
    const check = tools.find((t) => t.name === 'check');
    expect(check.annotations.readOnlyHint).toBe(true);
    const publish = tools.find((t) => t.name === 'publish');
    expect(publish.annotations.readOnlyHint).toBe(false);
    expect(typeof check.inputSchema).toBe('object');
  });

  it('没有令牌返回 401；无效令牌也 401', async () => {
    const a = await rpc('tools/list', {}, null);
    expect(a.status).toBe(401);
    const b = await rpc('tools/list', {}, 'ogf_not-a-real-token');
    expect(b.status).toBe(401);
  });

  it('initialize / ping / notifications', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18' }, 'dev-token');
    expect(init.body.result.serverInfo.name).toBe('open-gefeisites');
    expect(init.body.result.capabilities.tools).toBeTruthy();
    const ping = await rpc('ping', {}, 'dev-token');
    expect(ping.body.result).toEqual({});
    const notif = await rpc('notifications/initialized', {}, 'dev-token');
    expect(notif.status).toBe(202);
  });

  it('get_guide 返回目录和分段内容', async () => {
    const cat = await callTool('get_guide', {});
    expect(cat.ok).toBe(true);
    expect(cat.data.segments.length).toBe(10);
    const seg = await callTool('get_guide', { guide: 'start' });
    expect(seg.data.content).toContain('create_site');
    const bad = await callTool('get_guide', { guide: 'nope' });
    expect(bad.ok).toBe(false);
    expect(bad.data.code).toBe('bad_input');
  });
});

describe('建站主干链路', () => {
  beforeEach(async () => { await resetDb(); });

  it('create_site → page → check → publish → 线上访问', async () => {
    const created = await callTool('create_site', { domain: DOMAIN, name: 'Demo', lang: 'zh' });
    expect(created.ok).toBe(true);
    expect(created.data.site_id).toBeTruthy();
    expect(created.data.domain).toBe(DOMAIN);
    const siteId = created.data.site_id as string;

    // 重复创建冲突
    const dup = await callTool('create_site', { domain: DOMAIN });
    expect(dup.ok).toBe(false);
    expect(dup.data.code).toBe('conflict');

    // 列表里能看到
    const list = await callTool('list_sites', {});
    expect(list.data.count).toBe(1);

    // 写首页（ready）
    const home = await callTool('page_upsert', {
      site: DOMAIN,
      path: '/',
      kind: 'page',
      title: 'Demo 首页',
      description: 'Demo 站点用于测试完整的发布链路，覆盖主题渲染、体检与回滚。',
      body: '<h1>Demo 首页</h1><p>这是一个测试首页，内容足够撑起一个正常的页面。</p><h2>特点</h2><ul><li>快速</li><li>简单</li></ul><h3>细节</h3><p>更多说明文字。</p>',
      status: 'ready',
    });
    expect(home.ok).toBe(true);

    // 写关于页
    const about = await callTool('page_upsert', {
      site: siteId,
      path: '/about',
      title: '关于',
      description: '关于页面描述',
      body: '<h1>关于我们</h1><p>介绍文字。</p>',
      status: 'ready',
    });
    expect(about.ok).toBe(true);

    // 体检：应能通过（error=0）
    const ck = await callTool('check', { site: siteId });
    expect(ck.ok).toBe(true);
    expect(ck.data.ok).toBe(true);
    expect(ck.data.errors).toBe(0);
    expect(typeof ck.data.copy_text).toBe('string');

    // 发布
    const pub = await callTool('publish', { site: siteId });
    expect(pub.ok).toBe(true);
    expect(pub.data.version).toBe(1);
    expect(pub.data.published).toBe(true);

    // 线上访问首页
    const res = await siteRequest(DOMAIN, '/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>Demo 首页');
    expect(html).toContain('Demo 首页');
    expect(html).toContain('<h1>Demo 首页</h1>');
    expect(html).toContain('application/ld+json');
    expect(html).toContain('href="/about"');
    expect(html).toContain('_theme/style.css');
    expect(html).toContain('_theme/script.js');

    // 内页
    const r2 = await siteRequest(DOMAIN, '/about');
    expect(r2.status).toBe(200);
    expect(await r2.text()).toContain('关于我们');

    // 内置文件
    const robots = await siteRequest(DOMAIN, '/robots.txt');
    expect(robots.status).toBe(200);
    const robotsTxt = await robots.text();
    expect(robotsTxt).toContain('User-agent: *');
    expect(robotsTxt).toContain('Sitemap: https://' + DOMAIN + '/sitemap.xml');
    const sm = await siteRequest(DOMAIN, '/sitemap.xml');
    expect(sm.status).toBe(200);
    const smXml = await sm.text();
    expect(smXml).toContain('https://' + DOMAIN + '/');
    expect(smXml).toContain('https://' + DOMAIN + '/about');
    const llms = await siteRequest(DOMAIN, '/llms.txt');
    expect((await llms.text())).toContain('# Demo');
    const themeCss = await siteRequest(DOMAIN, '/_theme/style.css');
    expect(themeCss.status).toBe(200);
    expect(await themeCss.text()).toContain('--fg');
    const themeJs = await siteRequest(DOMAIN, '/_theme/script.js');
    expect(themeJs.status).toBe(200);

    // 不存在的页面 → 404
    const nf = await siteRequest(DOMAIN, '/no-such-page');
    expect(nf.status).toBe(404);

    // ?format=md
    const md = await siteRequest(DOMAIN, '/about?format=md');
    expect(md.status).toBe(200);
    expect(await md.text()).toContain('# 关于');

    // 内容没变时再发布 → 幂等（返回当前版本 v1，不新建版本；roadmap P2 验收）
    const pub2 = await callTool('publish', { site: siteId });
    expect(pub2.data.version).toBe(1);
    expect(pub2.data.summary).toBeTruthy();
    // 改一页后再发布 → 递增到 v2，summary 能看出改了什么
    await callTool('page_edit', { site: siteId, path: '/about', title: '关于 v2', description: '关于页面描述', body: '<h1>关于我们</h1><p>介绍文字 v2。</p>' });
    const pub3 = await callTool('publish', { site: siteId });
    expect(pub3.data.version).toBe(2);
    expect(pub3.data.summary).toContain('修改');
  });

  it('访问未发布站点返回 404', async () => {
    await callTool('create_site', { domain: 'unpub.test' });
    const r = await siteRequest('unpub.test', '/');
    expect(r.status).toBe(404);
  });

  it('check 有 error 时阻断发布，copy_text 可复制', async () => {
    const c = await callTool('create_site', { domain: 'blocked.test' });
    const siteId = c.data.site_id;
    // 首页设为 ready 但正文很薄（home_thin 是 warn 不阻断）；构造 error：
    // 写一个指向草稿页的链接 → link_to_draft 是 error?
    await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '描述', body: '<h1>首页</h1><a href="/draft-page">草稿</a>', status: 'ready' });
    await callTool('page_upsert', { site: siteId, path: '/draft-page', title: '草稿页', body: '<h1>草稿</h1>', status: 'draft' });
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.errors).toBeGreaterThan(0);
    const rules = ck.data.issues.filter((i: any) => i.level === 'error').map((i: any) => i.rule);
    expect(rules).toContain('link_to_draft');
    expect(ck.data.copy_text).toContain('链接到草稿页');
    const pub = await callTool('publish', { site: siteId });
    expect(pub.ok).toBe(false);
    expect(pub.data.code).toBe('bad_input');
    expect(pub.data.hint).toBeTruthy();
    // 待办里有 open 的 issue
    const issues = await callTool('issue_list', { site: siteId });
    expect(issues.data.issues.some((i: any) => i.rule === 'link_to_draft' && i.status === 'open')).toBe(true);
    // 修好后可发布
    await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '描述', body: '<h1>首页</h1><p>正常内容。</p>', status: 'ready' });
    const ck2 = await callTool('check', { site: siteId });
    expect(ck2.data.errors).toBe(0);
    // 已消失的问题在待办里变 done
    const issues2 = await callTool('issue_list', { site: siteId });
    expect(issues2.data.issues.some((i: any) => i.rule === 'link_to_draft' && i.status === 'done')).toBe(true);
  });

  it('体检规则：主题写死引擎名 / 死链 / 标题太长 / 设计检查不阻断', async () => {
    const c = await callTool('create_site', { domain: 'rules.test' });
    const siteId = c.data.site_id;
    await callTool('page_upsert', { site: siteId, path: '/', title: '很长的标题'.concat('x'.repeat(80)), description: '描述', body: '<h1>首页</h1><a href="/missing-link">坏链</a>', status: 'ready' });
    await callTool('theme_put', { site: siteId, path: 'layout.html', content: '<!doctype html><html><head>{{@head}}</head><body><!-- built with GeFeiSites --><main>{{@body}}</main>{{@body_end}}</body></html>' });
    const ck = await callTool('check', { site: siteId });
    const rules = ck.data.issues.map((i: any) => i.rule);
    expect(rules).toContain('engine_name_in_theme');
    expect(rules).toContain('dead_link');
    expect(rules).toContain('title_too_long');
    // 每条都带 where/why/how
    for (const i of ck.data.issues) {
      expect(i.where).toBeTruthy();
      expect(i.why).toBeTruthy();
      expect(i.how).toBeTruthy();
    }
    // 不修复直接 publish 被拦
    const pub = await callTool('publish', { site: siteId });
    expect(pub.ok).toBe(false);
  });

  it('JSON-LD 自动输出（FAQ / tool_jsonld）与转义检查', async () => {
    const c = await callTool('create_site', { domain: 'jsonld.test' });
    const siteId = c.data.site_id;
    await callTool('page_upsert', {
      site: siteId,
      path: '/',
      title: 'JSON-LD 测试',
      description: '描述',
      body: '<h1>JSON-LD 测试</h1><p>正文。</p>',
      content: { faq: [{ q: '问题一', a: '回答一' }] },
      status: 'ready',
    });
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.errors).toBe(0);
    expect((await callTool('publish', { site: siteId })).ok).toBe(true);
    const html = await (await siteRequest('jsonld.test', '/')).text();
    expect(html).toContain('FAQPage');
    expect(html).toContain('问题一');
    expect(html).not.toContain('&quot;@context&quot;');
  });

  it('大站：1200 页发布走 KV 分块，读取正确', async () => {
    const c = await callTool('create_site', { domain: 'big.test' });
    const siteId = c.data.site_id;
    await callTool('page_upsert', { site: siteId, path: '/', title: '大站', description: '描述', body: '<h1>大站</h1>', status: 'ready' });
    // 直接写库避免 1200 次 MCP 往返
    const now = new Date().toISOString();
    const stmts = [];
    for (let i = 0; i < 1200; i++) {
      stmts.push(E.DB.prepare('INSERT INTO pages (id, site_id, path, kind, title, description, body, format, content, status, version, updated_at, updated_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(`p${i}`, siteId, `/p/${i}`, 'page', `第 ${i} 页`, '', `<h1>第 ${i} 页</h1><p>${'内容'.repeat(60)}</p>`, 'html', '{}', 'ready', 1, now, 'test', now));
    }
    for (let i = 0; i < stmts.length; i += 100) await E.DB.batch(stmts.slice(i, i + 100));
    // 跳过体检直接发布（skipCheck 走内部路径：这里用 publishSite 直接调用）
    const { publishSite } = await import('../src/publish');
    const site = await E.DB.prepare('SELECT * FROM sites WHERE id = ?').bind(siteId).first<any>();
    const pub = await publishSite(E, site, 'test', { skipCheck: true });
    expect(pub.version).toBe(1);
    const v = await E.DB.prepare('SELECT drive, chunk_count, byte_size, kv_key FROM versions WHERE site_id = ? AND number = 1').bind(siteId).first<any>();
    expect(v.drive).toBe('kv');
    expect(v.chunk_count).toBeGreaterThan(1);
    // 读回：meta 与首块存在
    const meta = await E.KV.get(`${v.kv_key}:meta`);
    expect(meta).toBeTruthy();
    // 访问其中一页
    const r = await siteRequest('big.test', '/p/777');
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('第 777 页');
    // sitemap 包含 1200 页
    const sm = await (await siteRequest('big.test', '/sitemap.xml')).text();
    expect((sm.match(/<url>/g) ?? []).length).toBe(1201);
  });

  it('RSS / llms-full / verify_files / noindex / gone_paths', async () => {
    const c = await callTool('create_site', { domain: 'extras.test' });
    const siteId = c.data.site_id;
    await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '描述', body: '<h1>首页</h1>', status: 'ready' });
    await callTool('page_upsert', { site: siteId, path: '/blog/hello', kind: 'post', title: '你好文章', description: '文章描述', body: '<h1>你好文章</h1><p>正文。</p>', content: { published: '2026-12-01' }, status: 'ready' });
    const upd = await callTool('update_site', { site: siteId, settings: { rss: true, llms_full_txt: true, verify_files: { 'abc.txt': 'verify-123' }, gone_paths: ['/gone-me'], llms_txt_extra: '## 额外\n- 链接', noindex: false } });
    expect(upd.ok).toBe(true);
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.errors).toBe(0);
    expect((await callTool('publish', { site: siteId })).ok).toBe(true);
    const rss = await siteRequest('extras.test', '/rss.xml');
    expect(rss.status).toBe(200);
    expect(await rss.text()).toContain('你好文章');
    const full = await siteRequest('extras.test', '/llms-full.txt');
    expect(full.status).toBe(200);
    const fullTxt = await full.text();
    expect(fullTxt).toContain('你好文章');
    const vf = await siteRequest('extras.test', '/abc.txt');
    expect(vf.status).toBe(200);
    expect(await vf.text()).toBe('verify-123');
    const gone = await siteRequest('extras.test', '/gone-me');
    expect(gone.status).toBe(410);
    const llms = await (await siteRequest('extras.test', '/llms.txt')).text();
    expect(llms).toContain('## 额外');
  });

  it('主题编辑：保存即校验模板语法；partial 缺失由 check 报 error', async () => {
    const c = await callTool('create_site', { domain: 'partials.test' });
    const siteId = c.data.site_id;
    // 引用尚未存在的 partial：check 应报 partial_missing（error）
    const put = await callTool('theme_put', { site: siteId, path: 'layout.html', content: '<!doctype html><html><head>{{@head}}</head><body>{{@nav}}<main>{{@body}}</main>{{@body_end}}</body></html>' });
    expect(put.ok).toBe(true);
    const ck = await callTool('check', { site: siteId });
    const rules = ck.data.issues.map((i: any) => i.rule);
    expect(rules).toContain('partial_missing');
    expect(ck.data.errors).toBeGreaterThan(0);
    // 修好：补上 partials/nav.html 后不再报
    const p2 = await callTool('theme_put', { site: siteId, path: 'partials/nav.html', content: '<nav><a href="/">首页</a></nav>' });
    expect(p2.ok).toBe(true);
    const ck2 = await callTool('check', { site: siteId });
    expect(ck2.data.issues.some((i: any) => i.rule === 'partial_missing')).toBe(false);
  });

  it('素材 asset_put / asset_list / asset_delete', async () => {
    const c = await callTool('create_site', { domain: 'asset.test' });
    const siteId = c.data.site_id;
    const put = await callTool('asset_put', { site: siteId, path: 'logo.svg', content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>', content_type: 'image/svg+xml' });
    expect(put.ok).toBe(true);
    const list = await callTool('asset_list', { site: siteId });
    expect(list.data.assets.length).toBe(1);
    const del = await callTool('asset_delete', { site: siteId, path: 'logo.svg' });
    expect(del.ok).toBe(true);
  });

  it('page_edit 乐观锁 stale + 局部替换唯一性', async () => {
    const c = await callTool('create_site', { domain: 'edit.test' });
    const siteId = c.data.site_id;
    await callTool('page_upsert', { site: siteId, path: '/p', title: 'T', body: '<p>Hello</p><p>World</p>' });
    const got = await callTool('page_get', { site: siteId, path: '/p' });
    expect(got.data.version).toBe(1);

    const stale = await callTool('page_edit', { site: siteId, path: '/p', title: 'T2', expected_version: 99 });
    expect(stale.ok).toBe(false);
    expect(stale.data.code).toBe('stale');

    // 多处出现 → conflict
    const multi = await callTool('page_edit', { site: siteId, path: '/p', body_old_string: '<p>', body_new_string: '<div>' });
    expect(multi.ok).toBe(false);
    expect(multi.data.code).toBe('conflict');

    const edit = await callTool('page_edit', { site: siteId, path: '/p', body_old_string: 'Hello', body_new_string: 'Hi', expected_version: got.data.version, content_merge: { tag: 'x' } });
    expect(edit.ok).toBe(true);
    expect(edit.data.version).toBe(2);
    const got2 = await callTool('page_get', { site: siteId, path: '/p' });
    expect(got2.data.body).toBe('<p>Hi</p><p>World</p>');
    expect(got2.data.content.tag).toBe('x');
  });

  it('theme_edit：找不到（not_found 带提示）/ 多处（conflict）/ replace_all / 模板语法错误拒收', async () => {
    const c = await callTool('create_site', { domain: 'theme-edit.test' });
    const siteId = c.data.site_id;
    // 默认主题含 <main> 一次
    const ok = await callTool('theme_edit', { site: siteId, path: 'layout.html', old_string: '<main>', new_string: '<main class="x">' });
    expect(ok.ok).toBe(true);
    const miss = await callTool('theme_edit', { site: siteId, path: 'layout.html', old_string: 'zzzz-no-such-text' });
    expect(miss.ok).toBe(false);
    expect(miss.data.code).toBe('not_found');
    // 多处：style.css 默认里有多行出现 { ... }
    await callTool('theme_put', { site: siteId, path: 'style.css', content: 'a{color:red}\nb{color:red}\n' });
    const cft = await callTool('theme_edit', { site: siteId, path: 'style.css', old_string: 'color:red', new_string: 'color:blue' });
    expect(cft.ok).toBe(false);
    expect(cft.data.code).toBe('conflict');
    const all = await callTool('theme_edit', { site: siteId, path: 'style.css', old_string: 'color:red', new_string: 'color:blue', replace_all: true });
    expect(all.ok).toBe(true);
    expect(all.data.replaced).toBe(2);
    // 语法错误：未闭合 {{ 
    const bad = await callTool('theme_put', { site: siteId, path: 'layout.html', content: '<html><head>{{@head}}</head><body>{{#if x}}<p>no end</body></html>' });
    expect(bad.ok).toBe(false);
    expect(bad.data.code).toBe('bad_input');
    // stale
    const got = await callTool('theme_get', { site: siteId, path: 'style.css' });
    const st = await callTool('theme_edit', { site: siteId, path: 'style.css', old_string: 'color:blue', new_string: 'color:green', expected_sha: 'wrongsha' });
    expect(st.ok).toBe(false);
    expect(st.data.code).toBe('stale');
    expect(got.data.sha).toBeTruthy();
  });

  it('版本与回滚：v1 → 改内容 → v2 → rollback 到 v1 生成 v3', async () => {
    const c = await callTool('create_site', { domain: 'roll.test' });
    const siteId = c.data.site_id;
    await callTool('page_upsert', { site: siteId, path: '/', title: 'V1 标题', description: '描述 v1', body: '<h1>V1 正文</h1>', status: 'ready' });
    expect((await callTool('publish', { site: siteId })).data.version).toBe(1);
    await callTool('page_edit', { site: siteId, path: '/', title: 'V2 标题', body: '<h1>V2 正文</h1>' });
    expect((await callTool('publish', { site: siteId })).data.version).toBe(2);
    expect(await (await siteRequest('roll.test', '/')).text()).toContain('V2 正文');

    const vers = await callTool('list_versions', { site: siteId });
    expect(vers.data.current).toBe(2);
    expect(vers.data.versions.map((v: any) => v.number)).toEqual([2, 1]);

    const rb = await callTool('rollback', { site: siteId, version: 1 });
    expect(rb.ok).toBe(true);
    expect(rb.data.new_version).toBe(3);
    const html = await (await siteRequest('roll.test', '/')).text();
    expect(html).toContain('V1 正文');
    expect(html).not.toContain('V2 正文');

    const vers2 = await callTool('list_versions', { site: siteId });
    expect(vers2.data.current).toBe(3);
    expect(vers2.data.versions.length).toBe(3);
  });

  it('权限：read 令牌只能读；rollback/publish 需 publish 权限', async () => {
    const { createToken } = await import('../src/tokens');
    const readT = await createToken(E, 'reader', 'read');
    const draftT = await createToken(E, 'drafter', 'draft');
    const readRes = await callTool('list_sites', {}, readT.token);
    expect(readRes.ok).toBe(true);
    const denied = await callTool('create_site', { domain: 'nope.test' }, readT.token);
    expect(denied.ok).toBe(false);
    expect(denied.data.code).toBe('forbidden');
    const c = await callTool('create_site', { domain: 'perm.test' }, draftT.token);
    expect(c.ok).toBe(true);
    const pub = await callTool('publish', { site: c.data.site_id }, draftT.token);
    expect(pub.ok).toBe(false);
    expect(pub.data.code).toBe('forbidden');
  });

  it('回收站：page_delete 后可恢复；找回通过 trash 表直接调用 restoreTrash', async () => {
    const c = await callTool('create_site', { domain: 'trash.test' });
    const siteId = c.data.site_id;
    await callTool('page_upsert', { site: siteId, path: '/keep', title: '保留', body: '<h1>保留</h1>' });
    const del = await callTool('page_delete', { site: siteId, path: '/keep' });
    expect(del.ok).toBe(true);
    const got = await callTool('page_get', { site: siteId, path: '/keep' });
    expect(got.ok).toBe(false);
    const trashId = await E.DB.prepare('SELECT id FROM trash WHERE site_id = ?').bind(siteId).first<{ id: string }>();
    expect(trashId?.id).toBeTruthy();
    const { restoreTrash } = await import('../src/publish');
    const r = await restoreTrash(E, trashId!.id);
    expect(r.kind).toBe('page');
    const got2 = await callTool('page_get', { site: siteId, path: '/keep' });
    expect(got2.ok).toBe(true);
  });

  it('redirect_put / redirect_list / redirect_delete 与线上 301', async () => {
    const c = await callTool('create_site', { domain: 'redir.test' });
    const siteId = c.data.site_id;
    await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '描述', body: '<h1>首页</h1>', status: 'ready' });
    const put = await callTool('redirect_put', { site: siteId, from: '/old-page', to: '/new-page', status: 301 });
    expect(put.ok).toBe(true);
    const list = await callTool('redirect_list', { site: siteId });
    expect(list.data.redirects['/old-page']).toBeTruthy();
    const pub = await callTool('publish', { site: siteId });
    expect(pub.ok).toBe(true);
    const r = await siteRequest('redir.test', '/old-page');
    expect(r.status).toBe(301);
    expect(r.headers.get('location')).toBe('/new-page');
    const rm = await callTool('redirect_delete', { site: siteId, from: '/old-page' });
    expect(rm.ok).toBe(true);
  });

  it('预览：签名 URL 可访问、过期拒绝、签名错误拒绝', async () => {
    const c = await callTool('create_site', { domain: 'prev.test' });
    const siteId = c.data.site_id;
    await callTool('page_upsert', { site: siteId, path: '/', title: '预览页', description: '描述', body: '<h1>预览正文</h1>', status: 'draft' });
    const pv = await callTool('preview', { site: siteId, path: '/' });
    expect(pv.ok).toBe(true);
    const u = new URL(pv.data.url);
    expect(u.pathname).toBe(`/__preview/${siteId}/`);
    const exp = u.searchParams.get('exp')!;
    const sig = u.searchParams.get('sig')!;
    const ok = await siteRequest('prev.test', `/__preview/${siteId}/?exp=${exp}&sig=${sig}`);
    expect(ok.status).toBe(200);
    const html = await ok.text();
    expect(html).toContain('预览正文');
    // 过期：换一个过去的时间 + 用同样签名（验签要同时校验时间）
    const { signPreview } = await import('../src/publish');
    const oldExp = Date.now() - 1000;
    const oldSig = await signPreview(E.ADMIN_PASSWORD || 'open-gefeisites-dev-secret', siteId, '/', oldExp);
    const expired = await siteRequest('prev.test', `/__preview/${siteId}/?exp=${oldExp}&sig=${oldSig}`);
    expect(expired.status).toBe(403);
    expect(await expired.text()).toContain('过期');
    const bad = await siteRequest('prev.test', `/__preview/${siteId}/?exp=${exp}&sig=bad`);
    expect(bad.status).toBe(403);
  });

  it('MCP 内部 API /api/tools/:name 可用（Bearer）', async () => {
    const res = await SELF.fetch('https://engine.local/mcp/api/tools/list_sites', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer dev-token' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const j: any = await res.json();
    expect(j.count).toBe(0);
    const noAuth = await SELF.fetch('https://engine.local/mcp/api/tools/list_sites', { method: 'POST', body: '{}' });
    expect(noAuth.status).toBe(401);
    const list = await SELF.fetch('https://engine.local/mcp/api/tools', { headers: { authorization: 'Bearer dev-token' } });
    expect(list.status).toBe(200);
    const lj: any = await list.json();
    expect(lj.tools.length).toBeGreaterThanOrEqual(26);
  });

  it('SELF 走整套 Worker 入口：/admin 跳转登录，/mcp 正常', async () => {
    const admin = await SELF.fetch('https://engine.local/admin', { redirect: 'manual' });
    expect([302, 303]).toContain(admin.status);
    expect(admin.headers.get('location')).toBe('/admin/login');
    const login = await SELF.fetch('https://engine.local/admin/login');
    expect(login.status).toBe(200);
    expect(await login.text()).toContain('登录');
    const loginPost = await SELF.fetch('https://engine.local/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'password=test-password',
      redirect: 'manual',
    });
    expect([302, 303]).toContain(loginPost.status);
    const cookie = (loginPost.headers.get('set-cookie') ?? '').split(';')[0];
    expect(cookie.startsWith('ogf_admin=')).toBe(true);
    const home = await SELF.fetch('https://engine.local/admin', { headers: { cookie } });
    expect(home.status).toBe(200);
    expect(await home.text()).toContain('站点');
    // 站点路由：www 也能命中
    const c = await callTool('create_site', { domain: 'wwwtest.test' });
    await callTool('page_upsert', { site: c.data.site_id, path: '/', title: 'W', description: '描述', body: '<h1>W</h1>', status: 'ready' });
    expect((await callTool('publish', { site: c.data.site_id })).ok).toBe(true);
    const viaWww = await siteFetch('wwwtest.test', '/');
    expect(viaWww.status).toBe(200);
  });
});
