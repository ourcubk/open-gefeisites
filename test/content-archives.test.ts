// 内容站：模板列表查询（where/sort/limit/offset）+ 自动归档页（标签/分类/年份/索引）+ 分页
import { describe, it, expect, beforeEach } from 'vitest';
import { resetDb, callTool, siteRequest } from './helpers';

const LONG = '这是一段用于撑起首页字数的站点介绍内容，说明本站提供文章、攻略与常见问题。'.repeat(12);

/** 取页面 <main> 内的正文（避开 header 导航里的文章链接） */
function mainOf(html: string): string {
  const m = html.match(/<main>([\s\S]*?)<\/main>/);
  return m ? m[1] : html;
}

async function setupContentSite(domain: string, settings: Record<string, unknown> = {}) {
  const c = await callTool('create_site', { domain, name: '内容站示例', type: 'content', lang: 'zh' });
  const siteId = c.data.site_id as string;
  await callTool('page_upsert', {
    site: siteId, path: '/', title: '内容站示例', description: '一个内容站首页描述。',
    body: `<h1>内容站示例</h1><p>${LONG}</p><p><a href="/tags/seo">SEO 标签</a> <a href="/archive">归档</a></p>`,
    status: 'ready',
  });
  await callTool('page_upsert', {
    site: siteId, path: '/blog/a', kind: 'post', title: '文章 A', description: '文章 A 描述',
    body: '<h1>文章 A</h1><p>正文 A。</p>', content: { published: '2026-12-01', tags: ['seo', 'tools'], category: 'Tech' }, status: 'ready',
  });
  await callTool('page_upsert', {
    site: siteId, path: '/blog/b', kind: 'post', title: '文章 B', description: '文章 B 描述',
    body: '<h1>文章 B</h1><p>正文 B。</p>', content: { published: '2026-12-05', tags: ['seo'], category: 'Tech' }, status: 'ready',
  });
  await callTool('page_upsert', {
    site: siteId, path: '/blog/c', kind: 'post', title: '文章 C', description: '文章 C 描述',
    body: '<h1>文章 C</h1><p>正文 C。</p>', content: { published: '2026-11-20', tags: ['life'], category: 'Life' }, status: 'ready',
  });
  if (Object.keys(settings).length) await callTool('update_site', { site: siteId, settings });
  return siteId;
}

describe('内容站：模板列表查询与自动归档页', () => {
  beforeEach(async () => { await resetDb(); });

  it('模板 {{#each posts | where/sort/limit/offset}} 能按标签筛选、排序、分页', async () => {
    const siteId = await setupContentSite('listq.test');
    await callTool('theme_put', {
      site: siteId, path: 'layout.html',
      content: `<!doctype html><html lang="{{ lang }}"><head>{{@head}}</head><body>
<main>{{@body}}</main>
<section id="by-tag">{{#each posts | where:tags=seo | sort:-date | limit:2}}<a class="t" href="{{ path }}">{{ title }}</a>{{/each}}</section>
<section id="page2">{{#each posts | sort:-date | offset:1 | limit:1}}<span class="p">{{ title }}</span>{{/each}}</section>
<section id="years">{{#each archive_years}}<i>{{ name }}:{{ count }}</i>{{/each}}</section>
{{@body_end}}</body></html>`,
    });
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.errors, JSON.stringify(ck.data.issues.filter((i: any) => i.level === 'error'))).toBe(0);
    const pub = await callTool('publish', { site: siteId });
    expect(pub.ok, pub.text).toBe(true);

    const html = await (await siteRequest('listq.test', '/')).text();
    const tagSection = html.match(/<section id="by-tag">([\s\S]*?)<\/section>/)?.[1] ?? '';
    expect(tagSection).toContain('文章 B');
    expect(tagSection).toContain('文章 A');
    expect(tagSection).not.toContain('文章 C');
    // 按日期倒序：B(12-05) 在 A(12-01) 前
    expect(tagSection.indexOf('文章 B')).toBeLessThan(tagSection.indexOf('文章 A'));
    // offset:1 → 第二篇是文章 A
    const page2 = html.match(/<section id="page2">([\s\S]*?)<\/section>/)?.[1] ?? '';
    expect(page2).toContain('文章 A');
    // 归档索引变量
    const years = html.match(/<section id="years">([\s\S]*?)<\/section>/)?.[1] ?? '';
    expect(years).toContain('2026:3');
  });

  it('发布自动生成 /tags/<tag>、/category/<cat>、/archive/<year>、/archive 索引，并进 sitemap', async () => {
    const siteId = await setupContentSite('arch.test');
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.errors, JSON.stringify(ck.data.issues.filter((i: any) => i.level === 'error'))).toBe(0);
    const pub = await callTool('publish', { site: siteId });
    expect(pub.ok, pub.text).toBe(true);

    const tag = await siteRequest('arch.test', '/tags/seo');
    expect(tag.status).toBe(200);
    const tagHtml = mainOf(await tag.text());
    expect(tagHtml).toContain('文章 A');
    expect(tagHtml).toContain('文章 B');
    expect(tagHtml).not.toContain('文章 C');
    expect(tagHtml).toContain('<h1>');

    const cat = await siteRequest('arch.test', '/category/tech');
    expect(cat.status).toBe(200);
    const catHtml = mainOf(await cat.text());
    expect(catHtml).toContain('文章 A');
    expect(catHtml).toContain('文章 B');
    expect(catHtml).not.toContain('文章 C');

    const year = await siteRequest('arch.test', '/archive/2026');
    expect(year.status).toBe(200);
    const yearHtml = mainOf(await year.text());
    expect(yearHtml).toContain('文章 A');
    expect(yearHtml).toContain('文章 C');

    const index = await siteRequest('arch.test', '/archive');
    expect(index.status).toBe(200);
    const indexHtml = await index.text();
    expect(indexHtml).toContain('/archive/2026');
    expect(indexHtml).toContain('/tags/seo');

    const sm = await (await siteRequest('arch.test', '/sitemap.xml')).text();
    expect(sm).toContain('/tags/seo');
    expect(sm).toContain('/category/tech');
    expect(sm).toContain('/archive/2026');
    expect(sm).toContain('/archive</loc>');

    // 不存在归档 / 非文章标签 → 404
    expect((await siteRequest('arch.test', '/tags/nope')).status).toBe(404);
  });

  it('分页：page_size=1 时 /tags/seo 有下一页链接，/tags/seo/page/2 有上一页与第二篇', async () => {
    const siteId = await setupContentSite('archpage.test', { archives: { page_size: 1 } });
    const pub = await callTool('publish', { site: siteId });
    expect(pub.ok, pub.text).toBe(true);

    const p1 = await siteRequest('archpage.test', '/tags/seo');
    expect(p1.status).toBe(200);
    const p1Html = mainOf(await p1.text());
    expect(p1Html).toContain('文章 B');
    expect(p1Html).not.toContain('文章 A');
    expect(p1Html).toContain('/tags/seo/page/2');

    const p2 = await siteRequest('archpage.test', '/tags/seo/page/2');
    expect(p2.status).toBe(200);
    const p2Html = mainOf(await p2.text());
    expect(p2Html).toContain('文章 A');
    expect(p2Html).not.toContain('文章 B');
    expect(p2Html).toContain('href="/tags/seo"');

    const sm = await (await siteRequest('archpage.test', '/sitemap.xml')).text();
    expect(sm).toContain('/tags/seo/page/2');
  });

  it('archives:false 关闭归档页生成：/tags/seo 404 且 sitemap 不含归档路径', async () => {
    const siteId = await setupContentSite('archoff.test');
    await callTool('update_site', { site: siteId, settings: { archives: false } });
    // 首页里指向 /tags/seo 的链接在关闭归档后应被当死链（验证 check 也同步感知）
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.issues.some((i: any) => i.rule === 'dead_link' && i.path === '/')).toBe(true);
    await callTool('page_upsert', {
      site: siteId, path: '/', title: '内容站示例', description: '一个内容站首页描述。',
      body: `<h1>内容站示例</h1><p>${LONG}</p>`, status: 'ready',
    });
    const pub = await callTool('publish', { site: siteId });
    expect(pub.ok, pub.text).toBe(true);
    expect((await siteRequest('archoff.test', '/tags/seo')).status).toBe(404);
    const sm = await (await siteRequest('archoff.test', '/sitemap.xml')).text();
    expect(sm).not.toContain('/tags/');
    expect(sm).not.toContain('/archive');
  });

  it('自定义归档前缀（tag_base / category_base / archive_base）与排除 items', async () => {
    const siteId = await setupContentSite('archcustom.test', { archives: { tag_base: '/topic', category_base: '/cat', archive_base: '/blog/archive', items: ['tag', 'archive'] } });
    // 默认首页里的 /tags/seo、/archive 链接在自定义前缀后会被判死链，先去掉
    await callTool('page_upsert', {
      site: siteId, path: '/', title: '内容站示例', description: '一个内容站首页描述。',
      body: `<h1>内容站示例</h1><p>${LONG}</p>`, status: 'ready',
    });
    const pub = await callTool('publish', { site: siteId });
    expect(pub.ok, pub.text).toBe(true);
    expect((await siteRequest('archcustom.test', '/topic/seo')).status).toBe(200);
    expect((await siteRequest('archcustom.test', '/blog/archive/2026')).status).toBe(200);
    // items 里没有 category → 不生成
    expect((await siteRequest('archcustom.test', '/cat/tech')).status).toBe(404);
  });
});
