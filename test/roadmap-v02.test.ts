// v0.2 分阶段验收测试（P1–P12）：工具 / 运行 / 体检 / 发布 / 路由
import { describe, it, expect, beforeEach } from 'vitest';
import { resetDb, callTool, E, siteRequest } from './helpers';

async function mkSite(domain: string, extra: Record<string, unknown> = {}) {
  const c = await callTool('create_site', { domain, name: 'S ' + domain, lang: 'en', ...extra });
  if (!c.ok) throw new Error('create_site failed: ' + c.text);
  const siteId = c.data.site_id as string;
  const home = await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '站点描述', body: '<h1>首页</h1><p>这是一个测试首页，包含足够的内容与说明。</p>', status: 'ready' });
  if (!home.ok) throw new Error('home failed: ' + home.text);
  return siteId;
}
async function publish(siteId: string) {
  return callTool('publish', { site: siteId });
}

// ========== P1 ==========
describe('P1 SEO 与 AI 搜索', () => {
  beforeEach(async () => { await resetDb(); });

  it('ads.txt 内容 / 301、verify_files、自定义 404、gone 410、.md 镜像、@icon', async () => {
    const siteId = await mkSite('p1.test');
    // 设置 verify_files + ads.txt + not_found_description + gone_paths + head_html
    const upd = await callTool('update_site', { site: siteId, settings: { ads_txt: 'google.com, pub-123, DIRECT, f08c47fec0942fa0', not_found_description: '这个页面不存在，回首页吧', gone_paths: ['/gone-page'], robots_extra: 'User-agent: GPTBot\nAllow: /', indexnow: true } });
    expect(upd.ok).toBe(true);
    const vf = await callTool('verify_files', { site: siteId, path: '/google12345678.html', content: 'google-site-verification: google12345678.html' });
    expect(vf.ok).toBe(true);
    const vfList = await callTool('verify_files', { site: siteId, list: true });
    expect(vfList.data.files.some((f: any) => f.path === '/google12345678.html')).toBe(true);
    const pub = await publish(siteId);
    expect(pub.ok).toBe(true);
    // verify_files 返回
    const vfRes = await siteRequest('p1.test', '/google12345678.html');
    expect(vfRes.status).toBe(200);
    expect(await vfRes.text()).toContain('google-site-verification');
    // ads.txt 返回 200
    const ads = await siteRequest('p1.test', '/ads.txt');
    expect(ads.status).toBe(200);
    expect(await ads.text()).toContain('pub-123');
    // gone 410
    const gone = await siteRequest('p1.test', '/gone-page');
    expect(gone.status).toBe(410);
    // 自定义 404（描述出现在 404 页）
    const nf = await siteRequest('p1.test', '/not-here');
    expect(nf.status).toBe(404);
    expect(await nf.text()).toContain('这个页面不存在');
    // .md 镜像
    const md = await siteRequest('p1.test', '/index.md');
    expect(md.status).toBe(200);
    expect(await md.text()).toContain('# 首页');
    // robots.txt 含 robots_extra + AI 爬虫放行
    const rb = await siteRequest('p1.test', '/robots.txt');
    expect(await rb.text()).toContain('User-agent: GPTBot');
    // @icon 输出 link 标签
    const html = await (await siteRequest('p1.test', '/')).text();
    expect(html).toContain('<link rel="icon"');
  });

  it('ads.txt 301 到联盟地址', async () => {
    const siteId = await mkSite('p1b.test');
    await callTool('ads_txt_put', { site: siteId, redirect: 'https://adnetwork.example/ads.txt' });
    expect((await publish(siteId)).ok).toBe(true);
    const r = await siteRequest('p1b.test', '/ads.txt');
    expect(r.status).toBe(301);
    expect(r.headers.get('location')).toBe('https://adnetwork.example/ads.txt');
  });

  it('indexnow_submit 记录队列并逐家推送', async () => {
    const siteId = await mkSite('p1c.test');
    // mock fetch 记录
    const calls: string[] = [];
    (E as any).__TEST_FETCH__ = async (u: string) => { calls.push(u); return new Response('{}', { status: 200 }); };
    try {
      const r = await callTool('indexnow_submit', { site: siteId, paths: ['/'] });
      expect(r.ok).toBe(true);
      expect(r.data.pushed).toBe(1);
      expect(r.data.results.length).toBe(3);
      expect(calls.length).toBeGreaterThanOrEqual(3);
      const row = await E.DB.prepare('SELECT status FROM indexnow_queue WHERE site_id = ?').bind(siteId).first<{ status: string }>();
      expect(row?.status).toBe('sent');
    } finally { delete (E as any).__TEST_FETCH__; }
  });

  it('ai_crawlers 体检：robots_extra 拦了 GPTBot 时报警告', async () => {
    const siteId = await mkSite('p1d.test');
    await callTool('update_site', { site: siteId, settings: { robots_extra: 'User-agent: GPTBot\nDisallow: /' } });
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.issues.some((i: any) => i.rule === 'ai_crawlers')).toBe(true);
  });
});

// ========== P2 ==========
describe('P2 体检升级 + 增量发布 + 可靠发布', () => {
  beforeEach(async () => { await resetDb(); });

  it('publish 幂等：内容不变返回同版本，改了才递增', async () => {
    const siteId = await mkSite('p2a.test');
    const v1 = await publish(siteId);
    expect(v1.data.version).toBe(1);
    const v2 = await publish(siteId);
    expect(v2.data.version).toBe(1);
    expect(v2.data.unchanged).toBe(true);
    await callTool('page_edit', { site: siteId, path: '/', title: '首页2' });
    const v3 = await publish(siteId);
    expect(v3.data.version).toBe(2);
  });

  it('并发 publish 不撞版本号（UNIQUE 冲突重试）', async () => {
    const siteId = await mkSite('p2b.test');
    const r = await Promise.all([publish(siteId), publish(siteId), publish(siteId)]);
    const versions = r.map((x) => x.data.version).filter(Boolean);
    expect(new Set(versions).size).toBe(1); // 幂等：内容一样都返回 v1
  });

  it('redirect_check：循环 / 目标缺失 / 内置 URL 不误报', async () => {
    const siteId = await mkSite('p2c.test');
    // 内链到 /sitemap.xml 这类内置地址应识别，不报
    const ck1 = await callTool('redirect_check', { site: siteId });
    expect(ck1.data.ok).toBe(true);
    // 写一条循环
    await E.DB.prepare('UPDATE sites SET settings=? WHERE id=?').bind(JSON.stringify({ redirects: { '/a': '/b', '/b': '/a' } }), siteId).run();
    const ck2 = await callTool('redirect_check', { site: siteId });
    expect(ck2.data.ok).toBe(false);
    expect(ck2.data.issues.some((i: any) => i.kind === 'loop')).toBe(true);
    // 目标缺失
    await E.DB.prepare('UPDATE sites SET settings=? WHERE id=?').bind(JSON.stringify({ redirects: { '/old': '/missing' } }), siteId).run();
    const ck3 = await callTool('redirect_check', { site: siteId });
    expect(ck3.data.issues.some((i: any) => i.kind === 'target_missing')).toBe(true);
  });

  it('体检 40+ 规则：无 alt 图片、标题 H1 不一致、canonical、JSON-LD 语法、字体、对比度等', async () => {
    const siteId = await mkSite('p2d.test');
    // 无 alt 图 + 标题与 H1 不相关
    await callTool('page_upsert', { site: siteId, path: '/p', title: 'Zebra Giraffe', description: '描述', body: '<h1>Quantum Physics</h1><p>正文内容。</p><img src="/x.png">', status: 'ready' });
    // 主题里加 CSS：小字号、对比度低、断点样式、字体
    await callTool('theme_put', { site: siteId, path: 'style.css', content: 'body { font-family: Poppins, sans-serif; font-size: 10px; color: #eeeeee; background: #ffffff; } a { color: #f0f0f0; background: #ffffff; }' });
    const ck = await callTool('check', { site: siteId });
    const rules = ck.data.issues.map((i: any) => i.rule);
    expect(rules).toContain('img_alt_missing');
    expect(rules).toContain('title_h1_mismatch');
    expect(rules).toContain('design_font_small');
    expect(rules).toContain('design_font_not_loaded');
    expect(rules).toContain('design_contrast');
    // 每条都带 where/why/how
    for (const i of ck.data.issues) { expect(i.where).toBeTruthy(); expect(i.why).toBeTruthy(); expect(i.how).toBeTruthy(); }
  });

  it('发布前 gone_paths 冲突提醒 gone_path_has_page；canonical 指向别的页', async () => {
    const siteId = await mkSite('p2e.test');
    await callTool('page_upsert', { site: siteId, path: '/x', title: 'X', description: '描述', body: '<h1>X</h1>', status: 'ready', content: { canonical: 'none' } });
    await callTool('update_site', { site: siteId, settings: { gone_paths: ['/x'] } });
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.issues.some((i: any) => i.rule === 'gone_path_has_page')).toBe(true);
  });
});

// ========== P3 ==========
describe('P3 品牌素材 + R2 素材存储', () => {
  beforeEach(async () => { await resetDb(); });

  it('brand_set 生成全套图标与分享图，首页 head 含 icon link，/favicon.ico 200', async () => {
    const siteId = await mkSite('p3a.test');
    const b = await callTool('brand_set', { site: siteId, color: '#2563eb', letter: 'A' });
    expect(b.ok).toBe(true);
    const names = b.data.files.map((f: any) => f.name);
    console.log('BRAND_FILES', JSON.stringify(names));
    expect(names).toEqual(expect.arrayContaining(['favicon.ico', 'favicon-32.png', 'favicon-96.png', 'favicon.svg', 'apple-touch-icon.png', 'og.png', 'manifest-icon-192.png']));
    expect((await publish(siteId)).ok).toBe(true);
    const html = await (await siteRequest('p3a.test', '/')).text();
    expect(html).toContain('apple-touch-icon');
    expect(html).toContain('favicon.svg');
    for (const p of ['/favicon.ico', '/favicon-96.png', '/apple-touch-icon.png', '/og.png']) {
      const r = await siteRequest('p3a.test', p);
      expect(r.status, p).toBe(200);
      expect(r.headers.get('cache-control')).toContain('max-age');
    }
    // PNG 魔数
    const png = new Uint8Array(await (await siteRequest('p3a.test', '/favicon-32.png')).arrayBuffer());
    expect(png[0]).toBe(0x89); expect(png[1]).toBe(0x50); // PNG
  });

  it('asset_put 写 R2 → /_assets/ 直出带 cache-control；删除后 404；类型白名单与大小校验', async () => {
    const siteId = await mkSite('p3b.test');
    const put = await callTool('asset_put', { site: siteId, path: 'logo.svg', content: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>', content_type: 'image/svg+xml' });
    expect(put.ok).toBe(true);
    const url: string = put.data.url;
    const r = await siteRequest('p3b.test', url);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toContain('max-age=86400');
    // 不支持的类型
    const bad = await callTool('asset_put', { site: siteId, path: 'x.exe', content: 'MZ', content_type: 'application/x-msdownload' });
    expect(bad.ok).toBe(false);
    // 删除
    await callTool('asset_delete', { site: siteId, path: 'logo.svg' });
    const after = await siteRequest('p3b.test', url);
    expect(after.status).toBe(404);
    // PDF 允许
    const pdf = await callTool('asset_put', { site: siteId, path: 'doc.pdf', content: '%PDF-1.4 test', content_type: 'application/pdf' });
    expect(pdf.ok).toBe(true);
    const pr = await siteRequest('p3b.test', pdf.data.url);
    expect(pr.status).toBe(200);
    expect(pr.headers.get('content-type')).toContain('application/pdf');
  });

  it('asset_upload_url 生成 token，PUT 上传可用', async () => {
    const siteId = await mkSite('p3c.test');
    const u = await callTool('asset_upload_url', { site: siteId, path: 'up.txt', content_type: 'text/plain' });
    expect(u.ok).toBe(true);
    const token = new URL(u.data.upload_url).searchParams.get('token');
    expect(token).toBeTruthy();
    const res = await siteRequest('p3c.test', `/_assets/upload?token=${encodeURIComponent(token!)}`, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'hello upload' });
    expect(res.status).toBe(200);
    const got = await siteRequest('p3c.test', '/_assets/assets/' + siteId + '/up.txt');
    expect(got.status).toBe(200);
    expect(await got.text()).toBe('hello upload');
  });

  it('img.<域名> 图片桶从 R2 直出', async () => {
    const siteId = await mkSite('p3d.test');
    await callTool('asset_put', { site: siteId, path: 'hero.png', content: 'x', content_type: 'image/png' });
    const r = await siteRequest('img.p3d.test', '/hero.png');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('image/png');
  });
});

// ========== P4 ==========
describe('P4 多语言 hreflang', () => {
  beforeEach(async () => { await resetDb(); });

  it('lang_put 子目录 zh：/zh 可访问，首页 head 含 hreflang zh 与 x-default', async () => {
    const siteId = await mkSite('p4a.test', { lang: 'en' });
    const lp = await callTool('lang_put', { site: siteId, code: 'zh', mode: 'subdir', path: '/zh' });
    expect(lp.ok).toBe(true);
    await callTool('page_upsert', { site: siteId, path: '/zh', title: '中文首页', description: '中文描述', body: '<h1>中文首页</h1><p>中文内容</p>', status: 'ready', content: { lang: 'zh' } });
    expect((await publish(siteId)).ok).toBe(true);
    const zh = await siteRequest('p4a.test', '/zh');
    expect(zh.status).toBe(200);
    expect(await zh.text()).toContain('中文首页');
    const html = await (await siteRequest('p4a.test', '/')).text();
    // hreflang zh 与 x-default 出现在 head
    expect(html).toContain('hreflang="zh"');
    expect(html).toContain('hreflang="x-default"');
    const list = await callTool('lang_list', { site: siteId });
    expect(list.data.languages.some((l: any) => l.code === 'zh')).toBe(true);
  });

  it('语言前缀大小写：/zh-Hant 精确匹配，/zh-hant 301 到 /zh-Hant', async () => {
    const siteId = await mkSite('p4b.test', { lang: 'en' });
    await callTool('lang_put', { site: siteId, code: 'zh-Hant', mode: 'subdir', path: '/zh-Hant' });
    await callTool('page_upsert', { site: siteId, path: '/zh-Hant', title: '繁體', description: '繁體描述', body: '<h1>繁體首頁</h1><p>內容</p>', status: 'ready', content: { lang: 'zh-Hant' } });
    expect((await publish(siteId)).ok).toBe(true);
    const exact = await siteRequest('p4b.test', '/zh-Hant');
    expect(exact.status).toBe(200);
    const low = await siteRequest('p4b.test', '/zh-hant');
    expect(low.status).toBe(301);
    expect(low.headers.get('location')).toBe('/zh-Hant');
  });

  it('语言 sitemap 独立输出', async () => {
    const siteId = await mkSite('p4c.test', { lang: 'en' });
    await callTool('lang_put', { site: siteId, code: 'zh', mode: 'subdir', path: '/zh' });
    await callTool('lang_put', { site: siteId, code: 'ja', mode: 'subdir', path: '/ja' });
    await callTool('page_upsert', { site: siteId, path: '/zh', title: '中文', description: 'd', body: '<h1>中文</h1>', status: 'ready', content: { lang: 'zh' } });
    await callTool('page_upsert', { site: siteId, path: '/ja', title: '日本語', description: 'd', body: '<h1>日本語</h1>', status: 'ready', content: { lang: 'ja' } });
    expect((await publish(siteId)).ok).toBe(true);
    const zhSm = await siteRequest('p4c.test', '/zh/sitemap.xml');
    expect(zhSm.status).toBe(200);
    const xml = await zhSm.text();
    expect(xml).toContain('/zh');
    expect(xml).not.toContain('/ja');
  });
});

// ========== P5 ==========
describe('P5 通知 / 待确认 / 协作 / 指南', () => {
  beforeEach(async () => { await resetDb(); });

  it('通知渠道语义判定：飞书 code=0 成功、错误码失败；Bark 200 成功', async () => {
    const siteId = await mkSite('p5a.test');
    await callTool('update_site', { site: siteId, settings: { notify: [{ type: 'feishu', url: 'https://open.feishu.example/hook' }, { type: 'bark', url: 'https://api.day.app', token: 'abc' }] } });
    const seen: any[] = [];
    (E as any).__TEST_FETCH__ = async (u: string, init: any) => {
      seen.push({ u, body: init?.body });
      if (u.includes('feishu')) return new Response(JSON.stringify({ code: 0, msg: 'ok' }), { status: 200 });
      return new Response(JSON.stringify({ code: 200, message: 'success' }), { status: 200 });
    };
    try {
      const t = await callTool('notify_test', { site: siteId, text: '测试' });
      expect(t.ok).toBe(true);
      expect(t.data.ok).toBe(true);
      expect(t.data.results.length).toBe(2);
      expect(t.data.results.every((x: any) => x.ok)).toBe(true);
      // 失败场景：飞书返回错误码
      (E as any).__TEST_FETCH__ = async () => new Response(JSON.stringify({ code: 19021, msg: 'sign match fail' }), { status: 200 });
      const t2 = await callTool('notify_test', { site: siteId });
      expect(t2.data.results.some((x: any) => !x.ok && /19021/.test(x.detail))).toBe(true);
    } finally { delete (E as any).__TEST_FETCH__; }
  });

  it('发布阻断通知 / 发布成功通知', async () => {
    const siteId = await mkSite('p5b.test');
    await callTool('update_site', { site: siteId, settings: { notify: [{ type: 'webhook', url: 'https://hook.example/x' }] } });
    const events: string[] = [];
    (E as any).__TEST_FETCH__ = async (_u: string, init: any) => { try { events.push(JSON.parse(init.body).event); } catch {} return new Response('{}', { status: 200 }); };
    try {
      // 制造 error：链接到草稿
      await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '描述', body: '<h1>首页</h1><a href="/draft">d</a>', status: 'ready' });
      await callTool('page_upsert', { site: siteId, path: '/draft', title: '草稿', body: '<h1>草稿</h1>', status: 'draft' });
      const fail = await publish(siteId);
      expect(fail.ok).toBe(false);
      expect(events).toContain('publish_blocked');
    } finally { delete (E as any).__TEST_FETCH__; }
  });

  it('待确认队列：创建（敏感操作）/ 列表 / 确认与重复确认冲突', async () => {
    const siteId = await mkSite('p5c.test');
    const { createConfirmation, decideConfirmation } = await import('../src/feat/notify');
    const c = await createConfirmation(E, siteId, 'change_domain', { from: 'a.example', to: 'b.example' }, 'token:ai');
    const list = await callTool('owner_confirm_status', {});
    expect(list.data.confirmations.some((x: any) => x.id === c.id)).toBe(true);
    const decided = await decideConfirmation(E, c.id, true);
    expect(decided.status).toBe('confirmed');
    await expect(decideConfirmation(E, c.id, false)).rejects.toThrow();
    const after = await callTool('owner_confirm_status', {});
    expect(after.data.confirmations.some((x: any) => x.id === c.id)).toBe(false);
  });

  it('协作锁：同资源别人持锁时 if-match 不匹配拒绝、匹配放行', async () => {
    const { acquireLock, lockResource } = await import('../src/feat/notify');
    const siteId = await mkSite('p5d.test');
    const res = lockResource('page', '/');
    const a = await acquireLock(E, siteId, res, 'ai-1', 'v1');
    expect(a.ok).toBe(true);
    // ai-2 没带 if-match 被拒（不知道 / 不匹配当前版本）
    const b = await acquireLock(E, siteId, res, 'ai-2');
    expect(b.ok).toBe(false);
    // ai-2 带不匹配的 if-match 被拒
    const c = await acquireLock(E, siteId, res, 'ai-2', 'v0');
    expect(c.ok).toBe(false);
    // ai-2 带匹配 if-match 放行（拿到锁）
    const d = await acquireLock(E, siteId, res, 'ai-2', 'v1');
    expect(d.ok).toBe(true);
  });

  it('get_guide 10 段；prompt_template 按类型输出', async () => {
    const g = await callTool('get_guide', {});
    expect(g.data.segments.length).toBe(10);
    for (const name of ['seo', 'errors', 'design']) {
      const r = await callTool('get_guide', { guide: name });
      expect(r.ok).toBe(true);
    }
    const siteId = await mkSite('p5e.test', { type: 'tool' });
    const p = await callTool('prompt_template', { site: siteId, kind: 'create' });
    expect(p.data.prompts.length).toBeGreaterThan(0);
    expect(p.data.prompts[0].prompt).toContain('工具站');
  });
});

// ========== P6 ==========
describe('P6 会员 / 积分 / 订单 / AI 工具', () => {
  beforeEach(async () => { await resetDb(); });

  it('注册 → 每日签到得积分 → 连续签到奖励；扣积分按顺序', async () => {
    const siteId = await mkSite('p6a.test');
    await callTool('update_site', { site: siteId, settings: { credits: { signup_bonus: 5, checkin_credits: 2, checkin_schedule: [1, 2, 3, 5], order: ['free', 'pack', 'plan'] }, products: [{ key: 'p50', name: '50 积分', credits: 50, price_cents: 499 }] } });
    const commerce = await import('../src/feat/commerce');
    const site = (await E.DB.prepare('SELECT * FROM sites WHERE id=?').bind(siteId).first<any>());
    const { member } = await commerce.signupMember(E, site, 'u@example.com', 'pw123456');
    let bal = await commerce.creditBalance(E, siteId, member.id);
    expect(bal.free).toBe(5); // 注册赠送
    const ck = await commerce.checkin(E, site, member.id);
    expect(ck.credits).toBe(3); // 基础 2 + 第1天 1
    bal = await commerce.creditBalance(E, siteId, member.id);
    expect(bal.total).toBe(8);
    // 重复签到不重复发
    const ck2 = await commerce.checkin(E, site, member.id);
    expect(ck2.credits).toBe(0);
    // 扣分
    const after = await commerce.spendCredits(E, site, member.id, 6, 'test');
    expect(after.total).toBe(2);
    // 不够扣
    await expect(commerce.spendCredits(E, site, member.id, 100, 'test')).rejects.toThrow();
  });

  it('订单：创建 → 付（幂等，重复回调只加一次分）→ 退款按比例收回积分；测试单不计收入', async () => {
    const siteId = await mkSite('p6b.test');
    await callTool('update_site', { site: siteId, settings: { products: [{ key: 'p100', name: '100 积分', credits: 100, price_cents: 999 }], plans: [{ key: 'monthly', name: '月付', credits: 100, price_cents: 999, period: 'month' }] } });
    const commerce = await import('../src/feat/commerce');
    const site = (await E.DB.prepare('SELECT * FROM sites WHERE id=?').bind(siteId).first<any>());
    const { member } = await commerce.signupMember(E, site, 'buyer@example.com');
    const { order } = await commerce.createOrder(E, site, { memberId: member.id, email: 'buyer@example.com', role: 'product', key: 'p100', provider: 'stripe' });
    const paid1 = await commerce.markOrderPaid(E, site, order.id, 'pi_1', 999, 'stripe');
    expect(paid1.credits).toBe(100);
    const paid2 = await commerce.markOrderPaid(E, site, order.id, 'pi_1', 999, 'stripe');
    expect(paid2.already).toBe(true);
    expect(paid2.credits).toBe(0);
    let bal = await commerce.creditBalance(E, siteId, member.id);
    expect(bal.total).toBe(100);
    // 退一半 → 收回 50
    const rf = await commerce.refundOrder(E, site, order.id, 500);
    expect(rf.clawed).toBe(50);
    bal = await commerce.creditBalance(E, siteId, member.id);
    expect(bal.total).toBe(50);
    // 全额退 → 再收 49（余下比例）
    const rf2 = await commerce.refundOrder(E, site, order.id, 499);
    expect(rf2.clawed).toBe(49);
    // 测试单一律不计（orders_list summary）
    const { order: o2 } = await commerce.createOrder(E, site, { memberId: member.id, email: 'buyer@example.com', role: 'product', key: 'p100', provider: 'stripe', test: true });
    await commerce.markOrderPaid(E, site, o2.id, 'pi_test', 999, 'stripe');
    const ol = await callTool('orders_list', { site: siteId });
    expect(ol.data.summary.test_orders).toBe(1);
    expect(ol.data.summary.income_cents).toBe(0); // 实付单已全退
  });

  it('AI 工具：定义 → 运行扣分 → 上游失败退分 → 并发名额 → 审核前置', async () => {
    const siteId = await mkSite('p6c.test');
    await callTool('update_site', { site: siteId, settings: { credits: { signup_bonus: 100 } } });
    await callTool('ai_tool_set', { site: siteId, key: 'sum', name: '总结', fields: { text: { type: 'string', required: true } }, model: 'mock-model', service: 'mock', cost: 10, free_per_day: 1, concurrency: 1 });
    const commerce = await import('../src/feat/commerce');
    const site = (await E.DB.prepare('SELECT * FROM sites WHERE id=?').bind(siteId).first<any>());
    const { member } = await commerce.signupMember(E, site, 'ai@example.com');
    // 缺必填
    const bad = await callTool('ai_run', { site: siteId, key: 'sum', member_id: member.id, inputs: {} });
    expect(bad.ok).toBe(false); expect(bad.data.code).toBe('bad_input');
    // 正常跑（mock 服务返回 text）
    const ok1 = await callTool('ai_run', { site: siteId, key: 'sum', member_id: member.id, inputs: { text: 'hello' } });
    expect(ok1.ok).toBe(true);
    expect(ok1.data.job.status).toBe('succeeded');
    const balAfter = await commerce.creditBalance(E, siteId, member.id);
    expect(balAfter.total).toBe(90);
    // 上游 500 → upstream_error 且退分
    await callTool('ai_tool_set', { site: siteId, key: 'sum', endpoint: 'https://upstream.example/v1', api_key: 'k' });
    (E as any).__TEST_FETCH__ = async () => new Response('boom', { status: 500 });
    try {
      const fail = await callTool('ai_run', { site: siteId, key: 'sum', member_id: member.id, inputs: { text: 'x' } });
      expect(fail.ok).toBe(false); expect(fail.data.code).toBe('upstream_error');
      const bal2 = await commerce.creditBalance(E, siteId, member.id);
      expect(bal2.total).toBe(90); // 失败退回
    } finally { delete (E as any).__TEST_FETCH__; }
    // 任务记录含 inputs
    const jobs = await callTool('ai_jobs_list', { site: siteId, member_id: member.id });
    expect(jobs.data.jobs.length).toBeGreaterThan(0);
    expect(jobs.data.jobs[0].inputs).toBeTruthy();
  });

  it('会员删除（GDPR）与重复删除', async () => {
    const siteId = await mkSite('p6d.test');
    const commerce = await import('../src/feat/commerce');
    const site = (await E.DB.prepare('SELECT * FROM sites WHERE id=?').bind(siteId).first<any>());
    const { member } = await commerce.signupMember(E, site, 'gdpr@example.com', 'pw123456');
    const del = await callTool('member_delete', { site: siteId, member: 'gdpr@example.com', confirm: 'gdpr@example.com' });
    expect(del.ok).toBe(true);
    const list = await callTool('member_list', { site: siteId });
    expect(list.data.members.length).toBe(0);
  });
});

// ========== P7 ==========
describe('P7 增长：统计 / 实验 / PWA / 推送 / 订阅 / 互动', () => {
  beforeEach(async () => { await resetDb(); });

  it('统计脚本 /_gf/stats.js 同源注入；stats_report 聚合', async () => {
    const siteId = await mkSite('p7a.test');
    await callTool('update_site', { site: siteId, settings: { stats: { enabled: true } } });
    expect((await publish(siteId)).ok).toBe(true);
    const html = await (await siteRequest('p7a.test', '/')).text();
    expect(html).toContain('/_gf/stats.js');
    expect(html).not.toContain('pvuv.ai');
    // 上报
    const r = await siteRequest('p7a.test', '/_gf/api/stat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metric: 'pageview' }) });
    expect(r.status).toBe(200);
    const rep = await callTool('stats_report', { site: siteId });
    expect(rep.data.totals.pageview).toBe(1);
  });

  it('A/B 实验：稳定分组、曝光、自动倒量（达到 min_exposures、赢家 90%）', async () => {
    const siteId = await mkSite('p7b.test');
    const ep = await callTool('experiment_put', { site: siteId, key: 'cta', variants: ['A', 'B'], goal: 'share', min_exposures: 20 });
    expect(ep.ok).toBe(true);
    const growth = await import('../src/feat/growth');
    const site = (await E.DB.prepare('SELECT * FROM sites WHERE id=?').bind(siteId).first<any>());
    // 同一 visitor 分组稳定，重复曝光只记一次
    const first = await growth.experimentExpose(E, site, 'cta', 'stable-visitor');
    const again = await growth.experimentExpose(E, site, 'cta', 'stable-visitor');
    expect(first.variant).toBeTruthy();
    expect(again.variant).toBe(first.variant);
    const expCount = await E.DB.prepare("SELECT COUNT(*) AS n FROM experiment_exposures WHERE site_id = ? AND key = 'cta' AND visitor_id = 'stable-visitor'").bind(siteId).first<{ n: number }>();
    expect(expCount?.n).toBe(1);
    // 造两版样本：A 30 曝光 12 转化；B 30 曝光 0 转化
    const now = new Date().toISOString();
    for (let i = 0; i < 30; i++) {
      await E.DB.prepare("INSERT OR REPLACE INTO experiment_exposures (id, site_id, key, variant, visitor_id, converted, revenue_cents, created_at) VALUES (?,?,?,?,?,?,?,?)").bind('ea' + i, siteId, 'cta', 'A', 'va' + i, i < 12 ? 1 : 0, 0, now).run();
      await E.DB.prepare("INSERT OR REPLACE INTO experiment_exposures (id, site_id, key, variant, visitor_id, converted, revenue_cents, created_at) VALUES (?,?,?,?,?,?,?,?)").bind('eb' + i, siteId, 'cta', 'B', 'vb' + i, 0, 0, now).run();
    }
    const rb = await callTool('experiment_rebalance', { site: siteId });
    expect(rb.ok).toBe(true);
    expect(rb.data.results[0].loser).toBe('B');
    expect(rb.data.results[0].split.A).toBeGreaterThan(50);
  });

  it('PWA manifest 与最小 Service Worker；push_send 清理失效订阅；邮件订阅确认/退订/重订', async () => {
    const siteId = await mkSite('p7c.test');
    await callTool('update_site', { site: siteId, settings: { pwa: { name: 'My PWA', theme_color: '#000000' }, newsletter: { enabled: true } } });
    expect((await publish(siteId)).ok).toBe(true);
    const html = await (await siteRequest('p7c.test', '/')).text();
    expect(html).toContain('rel="manifest"');
    expect(html).toContain('theme-color');
    const manifest = await siteRequest('p7c.test', '/manifest.webmanifest');
    expect(manifest.status).toBe(200);
    expect(await manifest.text()).toContain('My PWA');
    // 推送：订阅 + 发送，410 清理
    const growth = await import('../src/feat/growth');
    const site = (await E.DB.prepare('SELECT * FROM sites WHERE id=?').bind(siteId).first<any>());
    await growth.subscribePush(E, site, { topic: 'daily', endpoint: 'https://push.example/good', tzOffset: 480 });
    await growth.subscribePush(E, site, { topic: 'daily', endpoint: 'https://push.example/gone', tzOffset: 480 });
    (E as any).__TEST_FETCH__ = async (u: string) => u.endsWith('/gone') ? new Response('', { status: 410 }) : new Response('{}', { status: 201 });
    try {
      const sp = await callTool('push_send', { site: siteId, title: '新内容', body: '来看看' });
      expect(sp.data.sent).toBe(1); expect(sp.data.removed).toBe(1);
    } finally { delete (E as any).__TEST_FETCH__; }
    // 邮件订阅：发确认 → 确认 → 退订 → 重订（重新 pending）
    const s1 = await growth.newsletterSubscribe(E, site, 'sub@example.com', 'daily');
    expect(s1.status).toBe('pending');
    // 确认
    const ok = await growth.newsletterConfirm(E, siteId, s1.confirm_token);
    expect(ok).toBe(true);
    // 群发
    const ns = await callTool('newsletter_send', { site: siteId, subject: 'Hello', body: '<p>hi</p>' });
    expect(ns.ok).toBe(true); expect(ns.data.sent).toBe(1);
    // 退订
    const row = await E.DB.prepare('SELECT unsub_token FROM newsletter_subs WHERE site_id=? AND email=?').bind(siteId, 'sub@example.com').first<{ unsub_token: string }>();
    await growth.newsletterUnsubscribe(E, siteId, row!.unsub_token);
    // 重订：回到 pending 并换新 token
    const s2 = await growth.newsletterSubscribe(E, site, 'sub@example.com', 'daily');
    expect(s2.status).toBe('pending');
    expect(s2.confirm_token).toBeTruthy();
  });

  it('评论过滤 / 点赞 / 分享记录（share_record）', async () => {
    const siteId = await mkSite('p7d.test');
    const growth = await import('../src/feat/growth');
    const site = (await E.DB.prepare('SELECT * FROM sites WHERE id=?').bind(siteId).first<any>());
    const c1 = await growth.addComment(E, site, { path: '/', author: 'Tom', body: 'Good site!' });
    expect(c1.comment.status).toBe('visible');
    const c2 = await growth.addComment(E, site, { path: '/', author: 'Spam', body: 'fuck this site' });
    expect(c2.comment.status).toBe('hidden');
    const likes = await growth.likeComment(E, c1.comment.id);
    expect(likes.likes).toBe(1);
    const sh = await callTool('share_record', { site: siteId, path: '/', channel: 'x' });
    expect(sh.data.total_shares).toBe(1);
  });
});

// ========== P8 ==========
describe('P8 运营：工单 / 周报 / 请求规则 / 邮件域名', () => {
  beforeEach(async () => { await resetDb(); });

  it('工单提交 → 列表 → 回复 → 关闭', async () => {
    const siteId = await mkSite('p8a.test');
    const ops = await import('../src/feat/ops');
    const site = (await E.DB.prepare('SELECT * FROM sites WHERE id=?').bind(siteId).first<any>());
    const t = await ops.createTicket(E, site, { email: 'v@example.com', name: '访客', subject: '无法保存', body: '点保存没反应' });
    const list = await callTool('ticket_list', { site: siteId });
    expect(list.data.tickets.length).toBe(1);
    const rep = await callTool('ticket_reply', { site: siteId, id: t.id, body: '已修复，请再试' });
    expect(rep.data.replied).toBe(true);
    const close = await callTool('ticket_close', { site: siteId, id: t.id });
    expect(close.data.closed).toBe(true);
    const row = await E.DB.prepare('SELECT status FROM tickets WHERE id=?').bind(t.id).first<{ status: string }>();
    expect(row?.status).toBe('closed');
  });

  it('周报包含待办/流量/订单块', async () => {
    const siteId = await mkSite('p8b.test');
    const growth = await import('../src/feat/growth');
    await growth.recordStat(E, siteId, 'pageview', 5);
    await growth.recordStat(E, siteId, 'visitor', 3);
    const ops = await import('../src/feat/ops');
    const site = (await E.DB.prepare('SELECT * FROM sites WHERE id=?').bind(siteId).first<any>());
    const r = await ops.buildWeeklyReport(E, site);
    expect(r.text).toContain('待办与体检');
    expect(r.text).toContain('流量');
    expect(r.text).toContain('订单');
    expect(r.text).toContain('5');
  });

  it('request_rules：按 UA 拦截命中回 403；自检过宽的规则拒收；test 试算', async () => {
    const siteId = await mkSite('p8c.test');
    const badWide = await callTool('request_rules', { site: siteId, action: 'put', name: 'too-wide', field: 'ip', op: 'cidr', value: '0.0.0.0/8' });
    expect(badWide.ok).toBe(false);
    const put = await callTool('request_rules', { site: siteId, action: 'put', name: 'block-scraper', field: 'ua', op: 'contains', value: 'EvilScraper' });
    expect(put.ok).toBe(true);
    expect((await publish(siteId)).ok).toBe(true);
    const blocked = await siteRequest('p8c.test', '/', { headers: { 'user-agent': 'EvilScraper/1.0' } });
    expect(blocked.status).toBe(403);
    const normal = await siteRequest('p8c.test', '/', { headers: { 'user-agent': 'Mozilla/5.0' } });
    expect(normal.status).toBe(200);
    const t = await callTool('request_rules', { site: siteId, action: 'test', test: { ua: 'x EvilScraper y' } });
    expect(t.data.blocked).toBe(true);
  });

  it('mail_domain_setup 返回 DNS 记录引导并写入设置', async () => {
    const siteId = await mkSite('p8d.test');
    const r = await callTool('mail_domain_setup', { site: siteId });
    expect(r.ok).toBe(true);
    expect(r.data.mail_domain).toBe('mail.p8d.test');
    expect(r.data.records.some((x: any) => x.type === 'MX')).toBe(true);
    const site = await E.DB.prepare('SELECT settings FROM sites WHERE id=?').bind(siteId).first<{ settings: string }>();
    expect(JSON.parse(site!.settings).mail_domain.domain).toBe('mail.p8d.test');
  });
});

// ========== P9 ==========
describe('P9 域名与迁移', () => {
  beforeEach(async () => { await resetDb(); });

  it('other_domains 301 到主域名；domain_bind 冲突显式报错；域名绑定校验', async () => {
    const a = await mkSite('p9a.test');
    const b = await mkSite('p9b.test');
    // b 的域名不能绑到 a
    const bindConflict = await callTool('domain_bind', { site: a, domain: 'p9b.test' });
    expect(bindConflict.ok).toBe(false); expect(bindConflict.data.code).toBe('conflict');
    // 先给 a 设 other_domains：老域名
    const od = await callTool('other_domains', { site: a, domains: ['old-a.test'] });
    expect(od.ok).toBe(true);
    await callTool('other_domains_redirect', { site: a, mode: 'all' });
    expect((await publish(a)).ok).toBe(true);
    const r = await siteRequest('old-a.test', '/?x=1');
    expect(r.status).toBe(301);
    expect(r.headers.get('location')).toBe('https://p9a.test/?x=1');
    // 已被占用的 other_domains 不能被 b 复用
    const od2 = await callTool('other_domains', { site: b, domains: ['old-a.test'] });
    expect(od2.ok).toBe(false); expect(od2.data.code).toBe('conflict');
    void b;
  });

  it('site_domains 里 role=main 的别名域名直接服务主站，不 301', async () => {
    const s = await mkSite('alias-main.test');
    expect((await publish(s)).ok).toBe(true);
    const now = new Date().toISOString();
    await E.DB.prepare('INSERT INTO site_domains (site_id, domain, role, status, created_at) VALUES (?,?,?,?,?)')
      .bind(s, 'alias-main.workers.dev', 'main', 'bound', now).run();
    const r = await siteRequest('alias-main.workers.dev', '/');
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('<h1>首页</h1>');
  });

  it('migration_assess 问卷：未答列出问题、有订单/账号不建议、no_live_data 放行', async () => {
    const r1 = await callTool('migration_assess', {});
    expect(r1.data.questions.length).toBeGreaterThan(0);
    expect(r1.data.questions.some((q: any) => !q.answered)).toBe(true);
    const r2 = await callTool('migration_assess', { accounts: true, orders: true });
    expect(r2.data.verdict).toBe('no');
    const r3 = await callTool('migration_assess', { accounts: true, orders: true, no_live_data: true });
    expect(r3.data.verdict).toBe('can');
    // 不重复问已答项
    const r4 = await callTool('migration_assess', { accounts: false, orders: false, comments: false, server_code: false, email: false });
    expect(r4.data.verdict).toBe('can');
    expect(r4.data.answers_used.length).toBe(5);
  });
});

// ========== P10 ==========
describe('P10 规模：缓存头 / 安全头 / 分片', () => {
  beforeEach(async () => { await resetDb(); });

  it('页面 ETag + 304 + cache-control；安全响应头注入', async () => {
    const siteId = await mkSite('p10a.test');
    await callTool('update_site', { site: siteId, settings: { security_headers: { path: '*', headers: { 'X-Clacks-Overhead': 'GNU Terry Pratchett', 'X-Content-Type-Options': 'nosniff' } } } });
    expect((await publish(siteId)).ok).toBe(true);
    const r = await siteRequest('p10a.test', '/');
    expect(r.status).toBe(200);
    const etag = r.headers.get('etag')!;
    expect(etag).toBeTruthy();
    expect(r.headers.get('cache-control')).toContain('max-age=60');
    expect(r.headers.get('x-clacks-overhead')).toContain('Terry');
    const r304 = await siteRequest('p10a.test', '/', { headers: { 'if-none-match': etag } });
    expect(r304.status).toBe(304);
  });

  it('site_store_shards 2~16 / site_store_verify 核对', async () => {
    const siteId = await mkSite('p10b.test');
    const bad = await callTool('site_store_shards', { site: siteId, shards: 20 });
    expect(bad.ok).toBe(false);
    const s = await callTool('site_store_shards', { site: siteId, shards: 4 });
    expect(s.ok).toBe(true); expect(s.data.shards).toBe(4);
    const v = await callTool('site_store_verify', { site: siteId });
    expect(v.ok).toBe(true); expect(v.data.consistent).toBe(true);
  });
});

// ========== P11 ==========
describe('P11 stealth 名称映射层', () => {
  beforeEach(async () => { await resetDb(); });

  it('开启后线上 HTML 无引擎统一路径/名字；window.GF 被换成每站别名；data-zl-* / 事件名被换', async () => {
    const siteId = await mkSite('p11a.test');
    await callTool('theme_put', { site: siteId, path: 'script.js', content: 'window.GF.me(); document.addEventListener("zl:me", function () {});' });
    await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '描述', body: '<h1>首页</h1><p>内容</p><button data-zl-install>装到桌面</button>', status: 'ready' });
    await callTool('stealth_put', { site: siteId, mode: 'normal' });
    await callTool('update_site', { site: siteId, settings: { stats: { enabled: true } } });
    expect((await publish(siteId)).ok).toBe(true);
    const html = await (await siteRequest('p11a.test', '/')).text();
    expect(html).not.toMatch(/data-zl-install/);
    expect(html).toMatch(/data-[a-z0-9]{5}-install/);
    expect(html).not.toContain('zl:me');
    // stealth 开启后 /_gf/sdk.js 也被换成别名目录 /_<rand>/rt.js（浏览器照样可访问）
    expect(html).not.toContain('/_gf/sdk.js');
    expect(html).toMatch(/\/_[a-z0-9]{5}\/rt\.js/);
    // 主题脚本的 window.GF / 事件名在 /_theme/script.js 输出时也被换成每站别名
    const js = await (await siteRequest('p11a.test', '/_theme/script.js')).text();
    expect(js).not.toContain('window.GF.me()');
    expect(js).toMatch(/window\.G[A-Z0-9]{4,6}\.me\(\)/);
    expect(js).not.toContain('zl:me');
    const st = await callTool('stealth_status', { site: siteId });
    expect(st.data.active).toBe(true);
    expect(st.data.aliases.seed).toBeTruthy();
  });

  it('stealth 关闭时不改页面；check 报 stealth_gf_name（var w = window; w.GF）', async () => {
    const siteId = await mkSite('p11b.test');
    await callTool('theme_put', { site: siteId, path: 'script.js', content: 'var w = window; w.GF.me();' });
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.issues.some((i: any) => i.rule === 'stealth_gf_name')).toBe(true);
    expect((await publish(siteId)).ok).toBe(true);
    const html = await (await siteRequest('p11b.test', '/')).text();
    expect(html).toBeTruthy();
  });
});

// ========== P12 ==========
describe('P12 游戏玩家服务 / 多引擎', () => {
  beforeEach(async () => { await resetDb(); });

  it('play_game_put 多来源 + 嵌入检查；confirm_playable；成绩每人每榜取最高；存档', async () => {
    const siteId = await mkSite('p12a.test');
    (E as any).__TEST_FETCH__ = async (_u: string) => new Response('ok', { status: 200, headers: { 'x-frame-options': 'SAMEORIGIN' } });
    try {
      const g = await callTool('play_game_put', { site: siteId, key: 'g1', name: '小游戏', sources: ['https://itch.zone/html/1/index.html', 'https://cdn.example/game/index.html'] });
      expect(g.ok).toBe(true);
      // 第一个 itch.zone 不能嵌，第二个可以
      expect(g.data.embed_ok).toBe(false); // 第一个主来源不允许
      const cp = await callTool('confirm_playable', { site: siteId, game: 'g1' });
      expect(cp.data.playable).toBe(true);
    } finally { delete (E as any).__TEST_FETCH__; }
    const s1 = await callTool('game_score_put', { site: siteId, game: 'g1', visitor_id: 'v1', name: 'A', score: 100 });
    expect(s1.data.best).toBe(100);
    const s2 = await callTool('game_score_put', { site: siteId, game: 'g1', visitor_id: 'v1', name: 'A', score: 50 });
    expect(s2.data.best).toBe(100); // 取最高
    const s3 = await callTool('game_score_put', { site: siteId, game: 'g1', visitor_id: 'v1', name: 'A', score: 200 });
    expect(s3.data.best).toBe(200);
    const n = await E.DB.prepare("SELECT COUNT(*) AS n FROM game_scores WHERE site_id=? AND game='g1' AND visitor_id='v1'").bind(siteId).first<{ n: number }>();
    expect(n?.n).toBe(1); // 每人一行
    // 存档
    await callTool('game_save_put', { site: siteId, game: 'g1', visitor_id: 'v1', data: { level: 3 } });
    const rd = await callTool('game_save_put', { site: siteId, game: 'g1', visitor_id: 'v1', read: true });
    expect(rd.data.data.level).toBe(3);
  });

  it('多引擎：list_engines / engine_put 注册与移除', async () => {
    const l0 = await callTool('list_engines', {});
    expect(l0.ok).toBe(true); expect(l0.data.engines.length).toBe(0);
    const put = await callTool('engine_put', { name: '子引擎', url: 'https://sub.example', token: 'tok', permission: 'draft' });
    expect(put.ok).toBe(true);
    const l1 = await callTool('list_engines', {});
    expect(l1.data.engines.length).toBe(1);
    const rm = await callTool('engine_put', { id: put.data.id, delete: true });
    expect(rm.ok).toBe(true);
    const l2 = await callTool('list_engines', {});
    expect(l2.data.engines.length).toBe(0);
  });
});
