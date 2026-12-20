// 复现场景：站点曾经发布过 v1（当时首页是 draft，快照 0 页），之后首页改成 ready，再发布应生成 v2 且上线 1 页
import { describe, it, expect, beforeEach } from 'vitest';
import { resetDb, callTool, siteRequest } from './helpers';

describe('从「0 页 v1」到重新发布', () => {
  beforeEach(async () => { await resetDb(); });

  it('v1 只有首页 draft 时发布 → published_pages 为空 → 访问 404；首页改 ready 再发布 → v2 有 1 页 → 访问 200', async () => {
    const c = await callTool('create_site', { domain: 'repub.test', name: 'My Site', lang: 'zh' });
    const siteId = c.data.site_id as string;

    // v1：首页还是 draft
    const p1 = await callTool('publish', { site: siteId });
    expect(p1.ok).toBe(true);
    expect(p1.data.version).toBe(1);
    const r404 = await siteRequest('repub.test', '/');
    expect(r404.status).toBe(404);

    // 首页改成 ready（模拟用户编辑后）
    await callTool('page_upsert', { site: siteId, path: '/', title: 'My Site', description: '描述', body: '<h1>My Site</h1><p>内容。</p>', status: 'ready' });

    const p2 = await callTool('publish', { site: siteId });
    expect(p2.ok).toBe(true);
    expect(p2.data.version).toBe(2);
    const r200 = await siteRequest('repub.test', '/');
    expect(r200.status).toBe(200);
  });
});
