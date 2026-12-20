// 回归：默认新手主题 + 极简内容，check 不应误报（js_syntax 的 EvalError / 系统字体没加载 / 字体太多）
import { describe, it, expect, beforeEach } from 'vitest';
import { resetDb, callTool } from './helpers';

describe('体检不误报：js_syntax 与系统字体栈', () => {
  beforeEach(async () => { await resetDb(); });

  it('create_site 的默认 script.js 不再报 EvalError / js_syntax', async () => {
    const c = await callTool('create_site', { domain: 'jscheck.test', name: 'JS Check', lang: 'zh' });
    const siteId = c.data.site_id as string;
    await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '描述', body: '<h1>首页</h1><p>内容。</p>', status: 'ready' });
    const ck = await callTool('check', { site: siteId });
    const jsIssues = ck.data.issues.filter((i: any) => i.rule === 'js_syntax');
    expect(jsIssues).toEqual([]);
  });

  it('系统字体栈（-apple-system / Segoe UI / Roboto / Noto Sans SC / PingFang SC / Microsoft YaHei）不报未加载、不算字体太多', async () => {
    const c = await callTool('create_site', { domain: 'fontcheck.test', name: 'Font Check', lang: 'zh' });
    const siteId = c.data.site_id as string;
    await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '描述', body: '<h1>首页</h1><p>内容。</p>', status: 'ready' });
    const ck = await callTool('check', { site: siteId });
    const fontIssues = ck.data.issues.filter((i: any) => ['design_font_not_loaded', 'design_fonts_many'].includes(i.rule));
    expect(fontIssues, JSON.stringify(fontIssues)).toEqual([]);
  });

  it('真正用未加载的第三方字体仍会报 design_font_not_loaded', async () => {
    const c = await callTool('create_site', { domain: 'fontbad.test', name: 'Font Bad', lang: 'zh' });
    const siteId = c.data.site_id as string;
    await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '描述', body: '<h1>首页</h1><p>内容。</p>', status: 'ready' });
    await callTool('theme_put', { site: siteId, path: 'style.css', content: 'body { font-family: "Some Custom Font", sans-serif; }\n' });
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.issues.some((i: any) => i.rule === 'design_font_not_loaded')).toBe(true);
  });

  it('script.js 真正的语法错误（括号/引号不配对）仍会报 js_syntax', async () => {
    const c = await callTool('create_site', { domain: 'jsbad.test', name: 'JS Bad', lang: 'zh' });
    const siteId = c.data.site_id as string;
    await callTool('page_upsert', { site: siteId, path: '/', title: '首页', description: '描述', body: '<h1>首页</h1><p>内容。</p>', status: 'ready' });
    await callTool('theme_put', { site: siteId, path: 'script.js', content: 'function x() { console.log("oops" }\n' });
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.issues.some((i: any) => i.rule === 'js_syntax')).toBe(true);
  });
});

describe('引擎名检查开关 ENGINE_NAME_CHECK / 项目站域名', () => {
  beforeEach(async () => { await resetDb(); });

  it('默认校验：普通域名出现引擎名 → engine_name_in_content 报 error', async () => {
    const c = await callTool('create_site', { domain: 'normal-site.test', name: 'gefeisites 介绍站', lang: 'zh' });
    const siteId = c.data.site_id as string;
    await callTool('page_upsert', { site: siteId, path: '/', title: 'gefeisites 介绍', description: '描述', body: '<h1>gefeisites</h1><p>内容。</p>', status: 'ready' });
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.issues.some((i: any) => i.rule === 'engine_name_in_content')).toBe(true);
  });

  it('域名包含 open-gefeisites 的项目站自动跳过引擎名检查（llms.txt 等不再报 error）', async () => {
    const c = await callTool('create_site', { domain: 'open-gefeisites.demo.workers.dev', name: 'gefeisites 项目站', lang: 'zh' });
    const siteId = c.data.site_id as string;
    await callTool('page_upsert', { site: siteId, path: '/', title: 'open-gefeisites', description: '描述', body: '<h1>open-gefeisites</h1><p>内容。</p>', status: 'ready' });
    const ck = await callTool('check', { site: siteId });
    const engineIssues = ck.data.issues.filter((i: any) => String(i.rule).startsWith('engine_name_in_'));
    expect(engineIssues, JSON.stringify(engineIssues)).toEqual([]);
    // 其它规则照常执行：无 error
    expect(ck.data.errors).toBe(0);
  });

  it('域名包含 opengefeisites（无连字符）的项目站也自动跳过', async () => {
    const c = await callTool('create_site', { domain: 'opengefeisites.example.com', name: 'opengefeisites 站', lang: 'zh' });
    const siteId = c.data.site_id as string;
    await callTool('page_upsert', { site: siteId, path: '/', title: 'opengefeisites', description: '描述', body: '<h1>opengefeisites</h1><p>内容。</p>', status: 'ready' });
    const ck = await callTool('check', { site: siteId });
    expect(ck.data.issues.filter((i: any) => String(i.rule).startsWith('engine_name_in_'))).toEqual([]);
  });

  it('shouldSkipEngineNameCheck：ENGINE_NAME_CHECK=false 时任何域名都跳过；默认(true)不跳过普通域名', async () => {
    const { shouldSkipEngineNameCheck } = await import('../src/check');
    expect(shouldSkipEngineNameCheck({ domain: 'foo.bar' }, { ENGINE_NAME_CHECK: 'false' })).toBe(true);
    expect(shouldSkipEngineNameCheck({ domain: 'foo.bar' }, { ENGINE_NAME_CHECK: 'true' })).toBe(false);
    expect(shouldSkipEngineNameCheck({ domain: 'open-gefeisites.50207669.workers.dev' })).toBe(true);
    expect(shouldSkipEngineNameCheck({ domain: 'opengefeisites.org' })).toBe(true);
    expect(shouldSkipEngineNameCheck({ domain: 'my-site.com' })).toBe(false);
  });
});
