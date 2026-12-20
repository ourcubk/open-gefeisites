// 默认新手主题：create_site 后的初始主题与页面应开箱可渲染、可过体检（error=0）
import { describe, it, expect, beforeEach } from 'vitest';
import { resetDb, callTool, siteRequest } from './helpers';

describe('默认新手主题', () => {
  beforeEach(async () => { await resetDb(); });

  it('create_site 写入默认新手主题文件（layout + partials + style + script），首页 H1 与导航可渲染', async () => {
    const c = await callTool('create_site', { domain: 'starter.test', name: 'Starter Site', lang: 'zh' });
    expect(c.ok).toBe(true);
    const siteId = c.data.site_id as string;
    const g = await callTool('get_site', { site: siteId });
    const paths = g.data.theme_files.map((f: any) => f.path);
    expect(paths).toEqual(expect.arrayContaining(['layout.html', 'partials/header.html', 'partials/footer.html', 'style.css', 'script.js']));

    // 首页准备好即可预览/发布
    await callTool('page_upsert', { site: siteId, path: '/', title: 'Starter Site', description: '一个默认新手模板站点。', body: '<h1>Starter Site</h1><p>Hello from the starter theme.</p>', status: 'ready' });
    const ck = await callTool('check', { site: siteId });
    expect(ck.ok).toBe(true);
    expect(ck.data.errors, JSON.stringify(ck.data.issues.filter((i: any) => i.level === 'error'))).toBe(0);
  });

  it('默认主题线上渲染包含 header / main / footer、响应式断点与样式外链', async () => {
    const c = await callTool('create_site', { domain: 'starter2.test', name: 'Starter Two', lang: 'en' });
    const siteId = c.data.site_id as string;
    await callTool('page_upsert', { site: siteId, path: '/', title: 'Starter Two', description: 'Default starter theme.', body: '<h1>Starter Two</h1><p>Hello.</p>', status: 'ready' });
    const pub = await callTool('publish', { site: siteId });
    expect(pub.ok).toBe(true);

    const res = await siteRequest('starter2.test', '/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('site-header');
    expect(html).toContain('site-nav');
    expect(html).toContain('site-footer');
    expect(html).toContain('Starter Two');
    expect(html).toContain('/_theme/style.css');
    expect(html).toContain('/_theme/script.js');

    const cssRes = await siteRequest('starter2.test', '/_theme/style.css');
    expect(cssRes.status).toBe(200);
    const css = await cssRes.text();
    expect(css).toContain('@media (max-width: 640px)');
    // 主题里不出现引擎名字
    expect(css.toLowerCase()).not.toContain('gefeisites');
  });
});
