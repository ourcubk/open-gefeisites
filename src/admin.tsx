// 后台：Hono JSX 服务端渲染（无前端构建链）：站点列表 / 页面 / 主题 / 设置 / 体检 / 待办 / 发布历史 / 回收站 / 令牌
import { Hono, type Context } from 'hono';
import type { Env, IssueRow, PageRow, Permission, SiteRow, ThemeFileRow, TrashRow, VersionRow } from './types';
import { parseJson, nowIso, uid, sha256Hex, LEVEL_LABEL, SETTINGS_KEYS } from './types';
import {
  getPage, getSettings, getSiteById, getThemeFile, listIssues, listPages, listSites, listThemeFiles, listTrash,
  listVersions, listAudit, listTokens, normalizePath, putThemeFile, latestVersion, logAudit,
} from './db';
import { runCheck, syncIssues, themeFromRows } from './check';
import { publishSite, rollbackSite, restoreTrash, purgeExpiredTrash, PREVIEW_TTL_MS, signPreview } from './publish';
import { renderPage } from './render/context';
import { createToken, revokeToken } from './tokens';
import { allTools } from './tools/base';
import { GUIDE_SEGMENTS } from './guide';

export function createAdminApp() {
  const app = new Hono<{ Bindings: Env }>();

  // ---------- 登录：密码（ADMIN_PASSWORD 或后台 secret）→ cookie = sha256(password + salt) ----------
  const COOKIE = 'ogf_admin';
  const adminPassword = (env: Env): string => env.ADMIN_PASSWORD || 'admin';
  async function cookieValue(env: Env): Promise<string> {
    return (await sha256Hex('ogf-admin:' + adminPassword(env))).slice(0, 32);
  }
  function getCookie(c: { req: { header: (k: string) => string | undefined } }, name: string): string {
    const raw = c.req.header('cookie') ?? '';
    const m = raw.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
    return m ? decodeURIComponent(m[1]) : '';
  }
  async function isLoggedIn(c: { req: { header: (k: string) => string | undefined }; env: Env }): Promise<boolean> {
    return getCookie(c, COOKIE) === (await cookieValue(c.env));
  }

  app.use('*', async (c, next) => {
    const path = c.req.path.replace(/^\/admin/, '') || '/';
    if (path === '/login' || path === '/logout') return next();
    if (!(await isLoggedIn(c))) {
      if (path.startsWith('/api/')) return c.json({ error: '未登录' }, 401);
      return c.redirect('/admin/login');
    }
    await next();
  });

  app.get('/login', (c) => c.html(<LoginPage error="" />));
  app.post('/login', async (c) => {
    const body = await c.req.parseBody();
    const pw = String(body.password ?? '');
    if (pw === adminPassword(c.env)) {
      const v = await cookieValue(c.env);
      c.header('set-cookie', `${COOKIE}=${v}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 14}`);
      return c.redirect('/admin');
    }
    return c.html(<LoginPage error="密码不对（默认是 admin；生产请在 wrangler secret 设置 ADMIN_PASSWORD）" />, 401);
  });
  app.get('/logout', (c) => {
    c.header('set-cookie', `${COOKIE}=; Path=/admin; HttpOnly; Max-Age=0`);
    return c.redirect('/admin/login');
  });

  // ---------- 首页：站点列表 ----------
  app.get('/', async (c) => {
    const sites = await listSites(c.env.DB);
    const rows = [];
    for (const s of sites) {
      const pg = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM pages WHERE site_id = ? AND deleted_at IS NULL").bind(s.id).first<{ n: number }>();
      const meta = await c.env.DB.prepare('SELECT version FROM published_meta WHERE site_id = ?').bind(s.id).first<{ version: number }>();
      rows.push({ ...s, pages: pg?.n ?? 0, version: meta?.version ?? 0 });
    }
    return c.html(<Layout title="站点" active="sites" env={c.env}>
      <h1>站点</h1>
      <table>
        <thead><tr><th>域名</th><th>名称</th><th>类型</th><th>状态</th><th>页面</th><th>当前版本</th><th>更新时间</th><th></th></tr></thead>
        <tbody>
          {rows.map((s) => (
            <tr>
              <td><a href={`/admin/sites/${s.id}`}>{s.domain}</a></td>
              <td>{s.name}</td>
              <td>{s.type}</td>
              <td>{s.status}</td>
              <td>{s.pages}</td>
              <td>{s.version ? 'v' + s.version : '—'}</td>
              <td>{s.updated_at.slice(0, 19).replace('T', ' ')}</td>
              <td><a href={`https://${s.domain}/`} target="_blank">访问</a></td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={8}>还没有站点。用 MCP 工具 create_site 创建，或 <a href="/admin/new">在这里新建</a>。</td></tr>}
        </tbody>
      </table>
      <p><a href="/admin/new">+ 新建站点</a> · <a href="/admin/tokens">令牌</a> · <a href="/admin/trash">回收站</a> · <a href="/admin/guide">引导文档</a> · <a href="/admin/logout">退出</a></p>
    </Layout>);
  });

  app.get('/new', async (c) => c.html(<Layout title="新建站点" active="sites" env={c.env}>
    <h1>新建站点</h1>
    <form method="post" action="/admin/new">
      <label>域名 <input name="domain" required placeholder="example.com" /></label>
      <label>名称 <input name="name" /></label>
      <label>类型 <select name="type">
        {['content', 'tool', 'game', 'ai', 'multilingual', 'migrate'].map((t) => <option value={t}>{t}</option>)}
      </select></label>
      <label>语言 <input name="lang" value="en" /></label>
      <button type="submit">创建</button>
    </form>
  </Layout>));
  app.post('/new', async (c) => {
    const b = await c.req.parseBody();
    const domain = String(b.domain ?? '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '').replace(/^www\./, '');
    if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return c.redirect('/admin/new');
    const exists = await c.env.DB.prepare('SELECT id FROM sites WHERE domain = ?').bind(domain).first();
    if (exists) return c.redirect('/admin/new');
    const id = uid('site');
    const now = nowIso();
    const name = String(b.name ?? '') || domain;
    await c.env.DB.prepare('INSERT INTO sites (id, domain, name, type, lang, status, settings, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(id, domain, name, String(b.type ?? 'content'), String(b.lang ?? 'en'), 'draft', '{}', now, now).run();
    // 默认主题与首页
    const { DEFAULT_THEME } = await import('./tools/index');
    for (const [p, content] of [['layout.html', DEFAULT_THEME.layout], ['style.css', DEFAULT_THEME.css], ['script.js', DEFAULT_THEME.js]] as const) {
      await putThemeFile(c.env.DB, id, p, content, (await sha256Hex(content)).slice(0, 16), 'admin');
    }
    await c.env.DB.prepare('INSERT INTO pages (id, site_id, path, kind, title, description, body, format, content, status, version, updated_at, updated_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(uid('pg'), id, '/', 'page', name, '', `<h1>${name}</h1>\n<p>Welcome to ${name}.</p>`, 'html', '{}', 'draft', 1, now, 'admin', now).run();
    await logAudit(c.env.DB, 'create_site', domain, 'admin', id);
    return c.redirect(`/admin/sites/${id}`);
  });

  // ---------- 站点总览 ----------
  app.get('/sites/:id', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const pages = await listPages(c.env.DB, site.id);
    const theme = await listThemeFiles(c.env.DB, site.id);
    const meta = await c.env.DB.prepare('SELECT version, published_at FROM published_meta WHERE site_id = ?').bind(site.id).first<{ version: number; published_at: string }>();
    const issues = await listIssues(c.env.DB, site.id, 'open');
    const errors = issues.filter((i) => i.level === 'error').length;
    const latest = await latestVersion(c.env.DB, site.id);
    return c.html(<Layout title={site.domain} active="sites" env={c.env}>
      <p><a href="/admin">← 站点列表</a></p>
      <h1>{site.domain} <small>{site.name}</small></h1>
      <p class="meta">状态 {site.status} · 当前版本 {meta?.version ? 'v' + meta.version + '（' + meta.published_at.slice(0, 19).replace('T', ' ') + '）' : '未发布'} · 最新快照 {latest ? 'v' + latest.number : '—'}</p>
      <nav class="tabs">
        <a href={`/admin/sites/${site.id}`}>总览</a>
        <a href={`/admin/sites/${site.id}/pages`}>页面（{pages.length}）</a>
        <a href={`/admin/sites/${site.id}/theme`}>主题（{theme.length}）</a>
        <a href={`/admin/sites/${site.id}/settings`}>设置</a>
        <a href={`/admin/sites/${site.id}/check`}>体检与待办{errors ? `（${errors} 个必须改）` : ''}</a>
        <a href={`/admin/sites/${site.id}/versions`}>发布历史</a>
        <a href={`/admin/sites/${site.id}/preview`}>预览</a>
      </nav>
      <div class="grid">
        <section><h2>待办</h2>
          {issues.length === 0 ? <p>没有待办 🎉</p> : <ul>{issues.slice(0, 8).map((i) => <li><span class={`lv lv-${i.level}`}>{LEVEL_LABEL[i.level]}</span> {i.title} <code>{i.path}</code></li>)}</ul>}
          {issues.length > 8 && <p><a href={`/admin/sites/${site.id}/check`}>查看全部 {issues.length} 条</a></p>}
        </section>
        <section><h2>快捷操作</h2>
          <form method="post" action={`/admin/sites/${site.id}/check`}><button type="submit">运行体检</button></form>
          <form method="post" action={`/admin/sites/${site.id}/publish`}><button type="submit">发布</button></form>
          <p><a href={`/admin/sites/${site.id}/preview`} target="_blank">打开预览</a></p>
        </section>
        <section><h2>最近改动</h2>
          <ul>{(await listAudit(c.env.DB, site.id, 10)).map((a) => <li><code>{a.action}</code> {a.detail} <small>{a.created_at.slice(0, 19).replace('T', ' ')}</small></li>)}</ul>
        </section>
      </div>
    </Layout>);
  });

  // ---------- 页面 ----------
  app.get('/sites/:id/pages', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const pages = await listPages(c.env.DB, site.id);
    return c.html(<SiteLayout site={site} tab="pages" env={c.env}>
      <h2>页面（{pages.length}）<a class="btn" href={`/admin/sites/${site.id}/pages/new`}>+ 新建页面</a></h2>
      <table>
        <thead><tr><th>路径</th><th>类型</th><th>标题</th><th>状态</th><th>版本</th><th>更新时间</th><th></th></tr></thead>
        <tbody>
          {pages.map((p) => (
            <tr>
              <td><a href={`/admin/sites/${site.id}/pages/edit?path=${encodeURIComponent(p.path)}`}><code>{p.path}</code></a></td>
              <td>{p.kind}</td>
              <td>{p.title || <em>（空）</em>}</td>
              <td><span class={`st st-${p.status}`}>{p.status}</span></td>
              <td>{p.version}</td>
              <td>{p.updated_at.slice(0, 19).replace('T', ' ')}</td>
              <td>
                <form method="post" action={`/admin/sites/${site.id}/pages/delete`} class="inline" onsubmit="return confirm('移到回收站？')">
                  <input type="hidden" name="path" value={p.path} />
                  <button type="submit" class="link">删除</button>
                </form>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </SiteLayout>);
  });

  app.get('/sites/:id/pages/new', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    return c.html(<SiteLayout site={site} tab="pages" env={c.env}>
      <PageForm site={site} page={null} />
    </SiteLayout>);
  });
  app.get('/sites/:id/pages/edit', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const path = c.req.query('path') ?? '/';
    const page = await getPage(c.env.DB, site.id, path);
    if (!page) return c.notFound();
    return c.html(<SiteLayout site={site} tab="pages" env={c.env}>
      <PageForm site={site} page={page} />
    </SiteLayout>);
  });
  app.post('/sites/:id/pages/save', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const b = await c.req.parseBody();
    const path = normalizePath(String(b.path ?? '/'));
    const kind = String(b.kind ?? 'page');
    const title = String(b.title ?? '');
    const description = String(b.description ?? '');
    const body = String(b.body ?? '');
    const status = String(b.status ?? 'draft');
    const contentRaw = String(b.content ?? '{}');
    let content: Record<string, unknown>;
    try { content = JSON.parse(contentRaw || '{}'); } catch { content = {}; }
    const existing = await getPage(c.env.DB, site.id, path);
    const now = nowIso();
    if (existing) {
      await c.env.DB.prepare('UPDATE pages SET kind=?, title=?, description=?, body=?, content=?, status=?, version=version+1, updated_at=?, updated_by=? WHERE id=?')
        .bind(kind, title, description, body, JSON.stringify(content), status, now, 'admin', existing.id).run();
    } else {
      await c.env.DB.prepare('INSERT INTO pages (id, site_id, path, kind, title, description, body, format, content, status, version, updated_at, updated_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .bind(uid('pg'), site.id, path, kind, title, description, body, 'html', JSON.stringify(content), status, 1, now, 'admin', now).run();
    }
    await logAudit(c.env.DB, existing ? 'page_update' : 'page_create', path, 'admin', site.id);
    c.header('set-cookie', `flash=${encodeURIComponent('已保存 ' + path)}; Path=/admin; Max-Age=30`);
    return c.redirect(`/admin/sites/${site.id}/pages/edit?path=${encodeURIComponent(path)}`);
  });
  app.post('/sites/:id/pages/delete', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const b = await c.req.parseBody();
    const path = normalizePath(String(b.path ?? ''));
    if (path && path !== '/') {
      const { softDeletePage } = await import('./publish');
      await softDeletePage(c.env, site.id, path, 'admin', 'admin').catch(() => {});
    }
    return c.redirect(`/admin/sites/${site.id}/pages`);
  });

  // ---------- 主题 ----------
  app.get('/sites/:id/theme', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const files = await listThemeFiles(c.env.DB, site.id);
    const file = c.req.query('file');
    const cur = file ? await getThemeFile(c.env.DB, site.id, file) : files[0] ? await getThemeFile(c.env.DB, site.id, files[0].path) : null;
    return c.html(<SiteLayout site={site} tab="theme" env={c.env}>
      <h2>主题文件</h2>
      <div class="split">
        <ul class="filelist">
          {files.map((f) => <li class={cur?.path === f.path ? 'on' : ''}><a href={`/admin/sites/${site.id}/theme?file=${encodeURIComponent(f.path)}`}>{f.path}</a> <small>{f.content.length}B · v{f.version}</small></li>)}
        </ul>
        <div>
          {cur && (
            <form method="post" action={`/admin/sites/${site.id}/theme/save`}>
              <input type="hidden" name="path" value={cur.path} />
              <h3>{cur.path} <small>sha {cur.sha}</small></h3>
              <textarea name="content" rows={26} spellcheck={false}>{cur.content}</textarea>
              <button type="submit">保存</button>
            </form>
          )}
          <h3>新建/覆盖主题文件</h3>
          <form method="post" action={`/admin/sites/${site.id}/theme/save`}>
            <label>路径 <select name="path">
              {['layout.html', 'style.css', 'script.js'].map((p) => <option value={p}>{p}</option>)}
            </select></label>
            <label>partials 名称（可选，填了就用 partials/&lt;名字&gt;.html）<input name="partial" /></label>
            <label>内容 <textarea name="content" rows={6}></textarea></label>
            <button type="submit">保存</button>
          </form>
        </div>
      </div>
    </SiteLayout>);
  });
  app.post('/sites/:id/theme/save', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const b = await c.req.parseBody();
    let path = String(b.path ?? 'layout.html');
    const partial = String(b.partial ?? '').trim();
    if (partial) path = `partials/${partial.toLowerCase().replace(/[^a-z0-9_-]/g, '')}.html`;
    const content = String(b.content ?? '');
    if (path.endsWith('.html')) {
      try {
        const { validateTemplate } = await import('./render/template');
        validateTemplate(content);
      } catch (e) {
        return c.html(<ErrorPage message={e instanceof Error ? e.message : String(e)} back={`/admin/sites/${site.id}/theme?file=${encodeURIComponent(path)}`} />, 400);
      }
    }
    const sha = (await sha256Hex(content)).slice(0, 16);
    await putThemeFile(c.env.DB, site.id, path, content, sha, 'admin');
    await logAudit(c.env.DB, 'theme_put', path, 'admin', site.id);
    return c.redirect(`/admin/sites/${site.id}/theme?file=${encodeURIComponent(path)}`);
  });

  // ---------- 设置 ----------
  app.get('/sites/:id/settings', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const settings = getSettings(site);
    const saved = c.req.query('saved') === '1';
    return c.html(<SiteLayout site={site} tab="settings" env={c.env}>
      <h2>站点设置</h2>
      {saved && <p class="ok">已保存</p>}
      <form method="post" action={`/admin/sites/${site.id}/settings/save`}>
        <label>名称 <input name="name" value={site.name} /></label>
        <label>类型 <select name="type">{['content', 'tool', 'game', 'ai', 'multilingual', 'migrate'].map((t) => <option value={t} selected={site.type === t}>{t}</option>)}</select></label>
        <label>语言 <input name="lang" value={site.lang} /></label>
        <label>description <input name="site_description" value={String(settings.site_description ?? '')} /></label>
        <label>site_icon（URL 或 data URL）<input name="site_icon" value={String(settings.site_icon ?? '')} /></label>
        <label>site_logo（分享图 URL）<input name="site_logo" value={String(settings.site_logo ?? '')} /></label>
        <label>head_html <textarea name="head_html" rows={3}>{String(settings.head_html ?? '')}</textarea></label>
        <label>footer_html <textarea name="footer_html" rows={3}>{String(settings.footer_html ?? '')}</textarea></label>
        <label>llms_txt_extra <textarea name="llms_txt_extra" rows={3}>{String(settings.llms_txt_extra ?? '')}</textarea></label>
        <label>llms_full_txt <textarea name="llms_full_txt" rows={3}>{String(settings.llms_full_txt ?? '')}</textarea></label>
        <label>robots_extra <textarea name="robots_extra" rows={3}>{String(settings.robots_extra ?? '')}</textarea></label>
        <label>redirects（JSON）<textarea name="redirects" rows={4} spellcheck={false}>{JSON.stringify(settings.redirects ?? {}, null, 2)}</textarea></label>
        <label>gone_paths（JSON 数组）<textarea name="gone_paths" rows={2} spellcheck={false}>{JSON.stringify(settings.gone_paths ?? [], null, 2)}</textarea></label>
        <label>verify_files（JSON 对象）<textarea name="verify_files" rows={3} spellcheck={false}>{JSON.stringify(settings.verify_files ?? {}, null, 2)}</textarea></label>
        <label class="check"><input type="checkbox" name="rss" value="1" checked={settings.rss === true} /> rss</label>
        <label class="check"><input type="checkbox" name="www" value="1" checked={settings.www === true} /> www</label>
        <label class="check"><input type="checkbox" name="trailing_slash" value="1" checked={settings.trailing_slash === true} /> trailing_slash</label>
        <label class="check"><input type="checkbox" name="noindex" value="1" checked={settings.noindex === true} /> noindex</label>
        <button type="submit">保存设置</button>
      </form>
      <p class="meta">可用键（{SETTINGS_KEYS.length} 个）：{SETTINGS_KEYS.join('、')}</p>
    </SiteLayout>);
  });
  app.post('/sites/:id/settings/save', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const b = await c.req.parseBody();
    const settings: Record<string, unknown> = {};
    const strKeys = ['site_description', 'site_icon', 'site_logo', 'head_html', 'footer_html', 'llms_txt_extra', 'llms_full_txt', 'robots_extra'];
    for (const k of strKeys) { const v = String(b[k] ?? '').trim(); if (v) settings[k] = v; }
    for (const k of ['rss', 'www', 'trailing_slash', 'noindex']) { if (b[k]) settings[k] = true; }
    for (const k of ['redirects', 'verify_files', 'gone_paths']) {
      const raw = String(b[k] ?? '').trim();
      if (!raw) continue;
      try {
        const v = JSON.parse(raw);
        if (v && (Array.isArray(v) ? v.length : Object.keys(v).length)) settings[k] = v;
      } catch {
        return c.html(<ErrorPage message={`${k} 不是合法 JSON`} back={`/admin/sites/${site.id}/settings`} />, 400);
      }
    }
    await c.env.DB.prepare('UPDATE sites SET name=?, type=?, lang=?, settings=?, updated_at=? WHERE id=?')
      .bind(String(b.name ?? site.name), String(b.type ?? site.type), String(b.lang ?? site.lang), JSON.stringify(settings), nowIso(), site.id).run();
    await logAudit(c.env.DB, 'update_site', 'settings', 'admin', site.id);
    return c.redirect(`/admin/sites/${site.id}/settings?saved=1`);
  });

  // ---------- 体检 / 待办 ----------
  async function renderCheck(c: Context<{ Bindings: Env }>): Promise<Response> {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return new Response('Not Found', { status: 404 });
    const settings = getSettings(site);
    const pages = await listPages(c.env.DB, site.id);
    const theme = themeFromRows(await listThemeFiles(c.env.DB, site.id));
    const result = runCheck({ site, settings, pages, theme });
    await syncIssues(c.env.DB, site.id, result);
    const issues = await listIssues(c.env.DB, site.id);
    const open = issues.filter((i) => i.status === 'open');
    return c.html(<SiteLayout site={site} tab="check" env={c.env}>
      <h2>体检结果</h2>
      <p class="summary">
        <span class="lv lv-error">必须改 {result.errors}</span>
        <span class="lv lv-warn">建议 {result.warns}</span>
        <span class="lv lv-info">提醒 {result.infos}</span>
        {result.ok ? <strong class="ok">可以发布</strong> : <strong class="bad">不能发布，先修必须改</strong>}
      </p>
      <form method="post" action={`/admin/sites/${site.id}/publish`}><button type="submit" disabled={!result.ok}>发布</button></form>
      <h3>复制给 AI（copy_text）</h3>
      <textarea rows={6} readonly>{result.copy_text}</textarea>
      <h3>全部问题（{result.issues.length}）</h3>
      <table>
        <thead><tr><th>级别</th><th>规则</th><th>位置</th><th>问题</th><th>在哪</th><th>为什么</th><th>怎么改</th></tr></thead>
        <tbody>
          {result.issues.map((i) => (
            <tr>
              <td><span class={`lv lv-${i.level}`}>{LEVEL_LABEL[i.level]}</span></td>
              <td><code>{i.rule}</code></td>
              <td><code>{i.path}</code></td>
              <td>{i.title}</td>
              <td>{i.where}</td>
              <td>{i.why}</td>
              <td>{i.how}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>待办（{issues.length}）</h3>
      <table>
        <thead><tr><th>状态</th><th>级别</th><th>位置</th><th>问题</th><th>更新时间</th><th></th></tr></thead>
        <tbody>
          {issues.map((i) => (
            <tr>
              <td>{i.status}{i.status === 'open' && !open.includes(i) ? '' : ''}</td>
              <td><span class={`lv lv-${i.level}`}>{LEVEL_LABEL[i.level]}</span></td>
              <td><code>{i.path}</code></td>
              <td>{i.title}</td>
              <td>{i.updated_at.slice(0, 19).replace('T', ' ')}</td>
              <td>{i.status === 'open' && (
                <form method="post" action={`/admin/sites/${site.id}/issues/status`} class="inline">
                  <input type="hidden" name="id" value={i.id} />
                  <input type="hidden" name="status" value="dismissed" />
                  <button type="submit" class="link">忽略</button>
                </form>
              )}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </SiteLayout>);
  }
  app.get('/sites/:id/check', async (c) => renderCheck(c));
  app.post('/sites/:id/check', async (c) => renderCheck(c));
  app.post('/sites/:id/issues/status', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const b = await c.req.parseBody();
    await c.env.DB.prepare('UPDATE issues SET status=?, updated_at=? WHERE id=? AND site_id=?').bind(String(b.status ?? 'dismissed'), nowIso(), String(b.id ?? ''), site.id).run();
    return c.redirect(`/admin/sites/${site.id}/check`);
  });

  // ---------- 发布 / 历史 / 回滚 ----------
  app.post('/sites/:id/publish', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    try {
      const res = await publishSite(c.env, site, 'admin');
      return c.redirect(`/admin/sites/${site.id}/versions?published=${res.version}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const hint = (e as { hint?: string }).hint ?? '';
      return c.html(<ErrorPage message={`${msg}\n\n${hint}`} back={`/admin/sites/${site.id}/check`} />, 400);
    }
  });
  app.get('/sites/:id/versions', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const versions = await listVersions(c.env.DB, site.id);
    const meta = await c.env.DB.prepare('SELECT version, published_at FROM published_meta WHERE site_id = ?').bind(site.id).first<{ version: number; published_at: string }>();
    const just = c.req.query('published');
    return c.html(<SiteLayout site={site} tab="versions" env={c.env}>
      <h2>发布历史</h2>
      {just && <p class="ok">已发布 v{just}</p>}
      <table>
        <thead><tr><th>版本</th><th>改了什么</th><th>页数</th><th>大小</th><th>时间</th><th>操作人</th><th></th></tr></thead>
        <tbody>
          {versions.map((v) => (
            <tr>
              <td>v{v.number} {meta?.version === v.number ? <strong>（当前）</strong> : ''}</td>
              <td>{v.summary}</td>
              <td>{v.pages_count}</td>
              <td>{Math.round(v.byte_size / 1024)} KB {v.drive === 'kv' ? '（KV 分块 ×' + v.chunk_count + '）' : ''}</td>
              <td>{v.created_at.slice(0, 19).replace('T', ' ')}</td>
              <td>{v.created_by}</td>
              <td>{meta?.version !== v.number && (
                <form method="post" action={`/admin/sites/${site.id}/rollback`} class="inline" onsubmit={`return confirm('回滚到 v${v.number}？')`}>
                  <input type="hidden" name="version" value={v.number} />
                  <button type="submit" class="link">回滚到此版本</button>
                </form>
              )}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </SiteLayout>);
  });
  app.post('/sites/:id/rollback', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const b = await c.req.parseBody();
    try {
      await rollbackSite(c.env, site, Number(b.version), 'admin');
      return c.redirect(`/admin/sites/${site.id}/versions`);
    } catch (e) {
      return c.html(<ErrorPage message={e instanceof Error ? e.message : String(e)} back={`/admin/sites/${site.id}/versions`} />, 400);
    }
  });

  // ---------- 预览 ----------
  app.get('/sites/:id/preview', async (c) => {
    const site = await getSiteById(c.env.DB, c.req.param('id') ?? '');
    if (!site) return c.notFound();
    const path = normalizePath(c.req.query('path') ?? '/');
    const pages = await listPages(c.env.DB, site.id);
    const theme = themeFromRows(await listThemeFiles(c.env.DB, site.id));
    const page = pages.find((p) => p.path === path) ?? pages.find((p) => p.path === '/') ?? pages[0];
    let html = '';
    let err = '';
    if (!page) err = '还没有页面';
    else {
      try {
        const ctxTheme = { ...theme, 'layout.html': theme['layout.html'] ?? (await import('./render/context')).DEFAULT_LAYOUT };
        html = renderPage({ site, settings: getSettings(site), baseUrl: '', page, allPages: pages, theme: ctxTheme, lang: site.lang, build: null, preview: true });
      } catch (e) { err = e instanceof Error ? e.message : String(e); }
    }
    const exp = Date.now() + PREVIEW_TTL_MS;
    const sig = await signPreview(c.env.ADMIN_PASSWORD || 'open-gefeisites-dev-secret', site.id, '/', exp);
    return c.html(<Layout title={'预览 · ' + site.domain} active="sites" env={c.env}>
      <p><a href={`/admin/sites/${site.id}`}>← {site.domain}</a></p>
      <h1>预览（草稿状态）</h1>
      <p class="meta">独立预览源：链接 1 小时有效（到期 {new Date(exp).toISOString().slice(0, 19).replace('T', ' ')}）。链接不执行第三方统计；只读当前站点草稿。</p>
      <p>签名预览链接：<code>/__preview/{site.id}{page?.path ?? '/'}?exp={exp}&amp;sig={sig}</code> <button type="button" class="link" onclick="navigator.clipboard.writeText(location.origin + this.previousElementSibling.textContent.split('?')[0].slice(0) + '?exp={exp}&sig={sig}');this.textContent='已复制'">复制</button></p>
      <form method="get" action={`/admin/sites/${site.id}/preview`}>
        <label>页面 <select name="path">{pages.map((p) => <option value={p.path} selected={page?.path === p.path}>{p.path}（{p.status}）</option>)}</select></label>
        <button type="submit">切换</button>
      </form>
      {err ? <p class="bad">渲染失败：{err}</p> : <iframe class="preview" src={`/__preview/${site.id}${page?.path ?? '/'}?exp=${exp}&sig=${sig}`} sandbox="allow-same-origin" title="预览" />}
    </Layout>);
  });

  // ---------- 回收站 ----------
  app.get('/trash', async (c) => {
    await purgeExpiredTrash(c.env);
    const rows = await listTrash(c.env.DB);
    return c.html(<Layout title="回收站" active="trash" env={c.env}>
      <h1>回收站</h1>
      <p class="meta">删除的页面与主题文件保留 30 天，到期自动清理。</p>
      <table>
        <thead><tr><th>类型</th><th>名称</th><th>删除人</th><th>删除时间</th><th></th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr>
              <td>{r.kind}</td>
              <td>{r.label}</td>
              <td>{r.deleted_by}</td>
              <td>{r.deleted_at.slice(0, 19).replace('T', ' ')}</td>
              <td>
                <form method="post" action="/admin/trash/restore" class="inline">
                  <input type="hidden" name="id" value={r.id} />
                  <button type="submit" class="link">恢复</button>
                </form>
              </td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={5}>回收站是空的</td></tr>}
        </tbody>
      </table>
    </Layout>);
  });
  app.post('/trash/restore', async (c) => {
    const b = await c.req.parseBody();
    try { await restoreTrash(c.env, String(b.id ?? '')); return c.redirect('/admin/trash'); }
    catch (e) { return c.html(<ErrorPage message={e instanceof Error ? e.message : String(e)} back="/admin/trash" />, 400); }
  });

  // ---------- 令牌 ----------
  app.get('/tokens', async (c) => {
    const tokens = await listTokens(c.env.DB);
    const fresh = c.req.query('token');
    return c.html(<Layout title="令牌" active="tokens" env={c.env}>
      <h1>MCP 令牌</h1>
      {fresh && <p class="ok">新令牌（只显示这一次）：<code>{fresh}</code></p>}
      <p class="meta">令牌用于 MCP 端点 /mcp（Authorization: Bearer &lt;token&gt;）。权限：read 只读 / draft 可写草稿 / publish 可发布与回滚。</p>
      <table>
        <thead><tr><th>名称</th><th>前缀</th><th>权限</th><th>创建时间</th><th>最近使用</th><th></th></tr></thead>
        <tbody>
          {tokens.map((t) => (
            <tr>
              <td>{t.name}</td>
              <td><code>{t.prefix}…</code></td>
              <td>{t.permission}</td>
              <td>{t.created_at.slice(0, 19).replace('T', ' ')}</td>
              <td>{t.last_used_at?.slice(0, 19).replace('T', ' ') ?? '—'}</td>
              <td><form method="post" action="/admin/tokens/delete" class="inline" onsubmit="return confirm('删除令牌？')"><input type="hidden" name="id" value={t.id} /><button type="submit" class="link">删除</button></form></td>
            </tr>
          ))}
          {tokens.length === 0 && <tr><td colSpan={6}>还没有令牌。首次启动会在日志里打印 bootstrap 令牌；这里也可以新建。</td></tr>}
        </tbody>
      </table>
      <h3>新建令牌</h3>
      <form method="post" action="/admin/tokens/create">
        <label>名称 <input name="name" required placeholder="my-ai" /></label>
        <label>权限 <select name="permission"><option value="read">read</option><option value="draft">draft</option><option value="publish">publish</option></select></label>
        <button type="submit">创建</button>
      </form>
      <h3>工具清单（{allTools().length} 个）</h3>
      <ul>{allTools().map((t) => <li><code>{t.name}</code> {t.readOnlyHint ? '（只读）' : ''} <small>{t.description.slice(0, 60)}</small></li>)}</ul>
    </Layout>);
  });
  app.post('/tokens/create', async (c) => {
    const b = await c.req.parseBody();
    const perm = String(b.permission ?? 'read') as Permission;
    const { token } = await createToken(c.env, String(b.name ?? 'token'), ['read', 'draft', 'publish'].includes(perm) ? perm : 'read');
    return c.redirect(`/admin/tokens?token=${encodeURIComponent(token)}`);
  });
  app.post('/tokens/delete', async (c) => {
    const b = await c.req.parseBody();
    await revokeToken(c.env, String(b.id ?? ''));
    return c.redirect('/admin/tokens');
  });

  // ---------- P5: 待确认队列 ----------
  app.get('/confirmations', async (c) => {
    const rows = await c.env.DB.prepare("SELECT * FROM confirmations ORDER BY CASE WHEN status='pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 100").all<{ id: string; site_id: string; action: string; detail: string; actor: string; status: string; result: string; created_at: string }>().catch(() => ({ results: [] }));
    const list = rows.results ?? [];
    return c.html(<Layout title="待确认" active="confirm" env={c.env}>
      <h1>待确认（{list.filter((x) => x.status === 'pending').length}）</h1>
      <p class="meta">AI 发起的敏感操作（改域名、存密钥、删会员等）在这里集中确认，确认完自动跳下一条。</p>
      <table>
        <thead><tr><th>操作</th><th>站点</th><th>发起人</th><th>详情</th><th>状态</th><th>时间</th><th></th></tr></thead>
        <tbody>
          {list.map((r) => (
            <tr>
              <td><code>{r.action}</code></td>
              <td>{r.site_id}</td>
              <td>{r.actor}</td>
              <td><code>{r.detail.slice(0, 120)}</code></td>
              <td>{r.status}</td>
              <td>{r.created_at.slice(0, 19).replace('T', ' ')}</td>
              <td>{r.status === 'pending' && (
                <form method="post" action="/admin/confirmations/decide" class="inline">
                  <input type="hidden" name="id" value={r.id} />
                  <button type="submit" name="approve" value="1" class="link">确认</button> ·
                  <button type="submit" name="approve" value="0" class="link">拒绝</button>
                </form>
              )}</td>
            </tr>
          ))}
          {list.length === 0 && <tr><td colSpan={7}>没有待确认的操作</td></tr>}
        </tbody>
      </table>
    </Layout>);
  });
  app.post('/confirmations/decide', async (c) => {
    const b = await c.req.parseBody();
    const { decideConfirmation } = await import('./feat/notify');
    await decideConfirmation(c.env, String(b.id ?? ''), String(b.approve ?? '') === '1').catch(() => {});
    return c.redirect('/admin/confirmations');
  });

  // ---------- P6: 订单总览 ----------
  app.get('/orders', async (c) => {
    const rows = await c.env.DB.prepare('SELECT o.*, s.domain FROM orders o LEFT JOIN sites s ON s.id = o.site_id ORDER BY o.created_at DESC LIMIT 200').all<Record<string, unknown>>().catch(() => ({ results: [] }));
    const list = rows.results ?? [];
    const paid = list.filter((o) => o.status === 'paid' && Number(o.test) === 0);
    const income = paid.reduce((s, o) => s + Number(o.amount_cents || 0) - Number(o.refunded_cents || 0), 0);
    return c.html(<Layout title="订单" active="orders" env={c.env}>
      <h1>订单（{list.length}）</h1>
      <p class="meta">已付 {paid.length} 笔 · 收入 ${(income / 100).toFixed(2)}（测试单不计入）</p>
      <table>
        <thead><tr><th>订单</th><th>站点</th><th>商品</th><th>金额</th><th>渠道</th><th>状态</th><th>时间</th></tr></thead>
        <tbody>
          {list.map((o) => (
            <tr>
              <td><code>{String(o.id)}</code>{Number(o.test) === 1 ? '（测试）' : ''}</td>
              <td>{String(o.domain ?? o.site_id)}</td>
              <td>{String(o.key)}（{String(o.kind)}）</td>
              <td>{Number(o.amount_cents || 0) / 100} {String(o.currency).toUpperCase()}</td>
              <td>{String(o.provider)}</td>
              <td>{String(o.status)}</td>
              <td>{String(o.created_at).slice(0, 19).replace('T', ' ')}</td>
            </tr>
          ))}
          {list.length === 0 && <tr><td colSpan={7}>还没有订单</td></tr>}
        </tbody>
      </table>
    </Layout>);
  });

  // ---------- P8: 工单 ----------
  app.get('/tickets', async (c) => {
    const rows = await c.env.DB.prepare('SELECT t.*, s.domain FROM tickets t LEFT JOIN sites s ON s.id = t.site_id ORDER BY t.created_at DESC LIMIT 200').all<Record<string, unknown>>().catch(() => ({ results: [] }));
    const list = rows.results ?? [];
    return c.html(<Layout title="工单" active="tickets" env={c.env}>
      <h1>工单（{list.length}）</h1>
      <p class="meta">访客提交的工单/留言。回复用 MCP 工具 ticket_reply，关闭用 ticket_close。</p>
      <table>
        <thead><tr><th>主题</th><th>站点</th><th>提交人</th><th>内容</th><th>状态</th><th>时间</th></tr></thead>
        <tbody>
          {list.map((t) => (
            <tr>
              <td>{String(t.subject)}</td>
              <td>{String(t.domain ?? t.site_id)}</td>
              <td>{String(t.email || t.name || '—')}</td>
              <td>{String(t.body).slice(0, 80)}</td>
              <td>{String(t.status)}</td>
              <td>{String(t.created_at).slice(0, 19).replace('T', ' ')}</td>
            </tr>
          ))}
          {list.length === 0 && <tr><td colSpan={6}>还没有工单</td></tr>}
        </tbody>
      </table>
    </Layout>);
  });

  // ---------- 引导文档 ----------
  app.get('/guide', (c) => c.html(<Layout title="引导文档" active="guide" env={c.env}>
    <h1>引导文档（get_guide）</h1>
    {GUIDE_SEGMENTS.map((s) => <section id={s.name}><h2>{s.title} <code>{s.name}</code></h2><p class="meta">{s.preview}</p><pre class="doc">{s.content}</pre></section>)}
  </Layout>));

  return app;
}

// ---------------- JSX 组件 ----------------
function Layout(props: { title: string; active: string; env: Env; children?: unknown }) {
  return (
    <html lang="zh">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{props.title} · open-gefeisites 后台</title>
        <style dangerouslySetInnerHTML={{ __html: ADMIN_CSS }} />
      </head>
      <body>
        <header class="top">
          <a class="brand" href="/admin">open-gefeisites</a>
          <nav>
            <a class={props.active === 'sites' ? 'on' : ''} href="/admin">站点</a>
            <a class={props.active === 'confirm' ? 'on' : ''} href="/admin/confirmations">待确认</a>
            <a class={props.active === 'orders' ? 'on' : ''} href="/admin/orders">订单</a>
            <a class={props.active === 'tickets' ? 'on' : ''} href="/admin/tickets">工单</a>
            <a class={props.active === 'tokens' ? 'on' : ''} href="/admin/tokens">令牌</a>
            <a class={props.active === 'trash' ? 'on' : ''} href="/admin/trash">回收站</a>
            <a class={props.active === 'guide' ? 'on' : ''} href="/admin/guide">引导</a>
            <a href="/admin/logout">退出</a>
          </nav>
        </header>
        <main>{props.children}</main>
      </body>
    </html>
  );
}

function SiteLayout(props: { site: SiteRow; tab: string; env: Env; children?: unknown }) {
  const s = props.site;
  const tab = props.tab;
  const link = (k: string, label: string) => <a class={tab === k ? 'on' : ''} href={`/admin/sites/${s.id}${k === 'overview' ? '' : '/' + k}`}>{label}</a>;
  return (
    <Layout title={s.domain} active="sites" env={props.env}>
      <p><a href="/admin">← 站点列表</a></p>
      <h1>{s.domain} <small>{s.name} · {s.type} · {s.status}</small></h1>
      <nav class="tabs">
        {link('overview', '总览')}
        {link('pages', '页面')}
        {link('theme', '主题')}
        {link('settings', '设置')}
        {link('check', '体检与待办')}
        {link('versions', '发布历史')}
        {link('preview', '预览')}
      </nav>
      {props.children}
    </Layout>
  );
}

function PageForm(props: { site: SiteRow; page: PageRow | null }) {
  const p = props.page;
  const s = props.site;
  return (
    <form method="post" action={`/admin/sites/${s.id}/pages/save`}>
      <h2>{p ? `编辑 ${p.path}` : '新建页面'} {p && <small>version {p.version} · {p.updated_at.slice(0, 19).replace('T', ' ')}</small>}</h2>
      <label>路径 <input name="path" value={p?.path ?? '/'} required /></label>
      <label>类型 <select name="kind">{['page', 'post', 'tool', 'game', 'legal'].map((k) => <option value={k} selected={(p?.kind ?? 'page') === k}>{k}</option>)}</select></label>
      <label>状态 <select name="status">{['draft', 'ready', 'offline'].map((k) => <option value={k} selected={(p?.status ?? 'draft') === k}>{k}</option>)}</select></label>
      <label>标题 <input name="title" value={p?.title ?? ''} /></label>
      <label>描述 <input name="description" value={p?.description ?? ''} /></label>
      <label>正文 HTML <textarea name="body" rows={20} spellcheck={false}>{p?.body ?? ''}</textarea></label>
      <label>content JSON <textarea name="content" rows={6} spellcheck={false}>{JSON.stringify(parseJson(p?.content, {}), null, 2)}</textarea></label>
      <button type="submit">保存</button>
    </form>
  );
}

function LoginPage(props: { error: string }) {
  return (
    <html lang="zh">
      <head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>登录 · open-gefeisites 后台</title><style dangerouslySetInnerHTML={{ __html: ADMIN_CSS }} /></head>
      <body>
        <main class="login">
          <h1>open-gefeisites 后台</h1>
          {props.error && <p class="bad">{props.error}</p>}
          <form method="post" action="/admin/login">
            <label>后台密码 <input type="password" name="password" required autofocus /></label>
            <button type="submit">登录</button>
          </form>
        </main>
      </body>
    </html>
  );
}

function ErrorPage(props: { message: string; back: string }) {
  return (
    <Layout title="出错了" active="" env={{} as Env}>
      <h1>出错了</h1>
      <pre class="bad">{props.message}</pre>
      <p><a href={props.back}>← 返回</a></p>
    </Layout>
  );
}

const ADMIN_CSS = `
:root { --fg:#1f2328; --muted:#59636e; --bg:#ffffff; --panel:#f6f8fa; --line:#d1d9e0; --accent:#0969da; --err:#cf222e; --warn:#9a6700; --ok:#1a7f37; }
* { box-sizing: border-box; }
body { margin:0; font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "Noto Sans SC", sans-serif; color: var(--fg); background: var(--bg); }
a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
.top { display:flex; align-items:center; gap:24px; padding:10px 24px; border-bottom:1px solid var(--line); background:var(--panel); }
.top .brand { font-weight:700; color:var(--fg); }
.top nav { display:flex; gap:16px; }
.top nav .on { font-weight:600; color:var(--fg); }
main { max-width: 1100px; margin: 0 auto; padding: 20px 24px 80px; }
h1 { font-size: 22px; margin: 8px 0 12px; } h1 small, h2 small, h3 small { font-weight:400; color:var(--muted); font-size:13px; }
h2 { font-size: 17px; margin: 22px 0 10px; } h3 { font-size: 15px; margin: 18px 0 8px; }
.meta { color: var(--muted); }
.tabs { display:flex; gap:4px; border-bottom:1px solid var(--line); margin: 10px 0 18px; flex-wrap: wrap; }
.tabs a { padding:6px 12px; border:1px solid transparent; border-bottom:none; border-radius:6px 6px 0 0; color:var(--muted); }
.tabs a.on { background:var(--bg); border-color:var(--line); color:var(--fg); font-weight:600; margin-bottom:-1px; }
table { width:100%; border-collapse: collapse; margin: 8px 0 16px; }
th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align: top; }
th { background: var(--panel); font-weight:600; }
code { background: var(--panel); padding: 1px 5px; border-radius: 4px; font-size: 12.5px; }
input, select, textarea, button { font: inherit; }
label { display:block; margin: 10px 0; } label input, label select, label textarea { display:block; width:100%; margin-top:4px; padding:6px 8px; border:1px solid var(--line); border-radius:6px; background:var(--bg); }
label.check { display:inline-flex; gap:6px; align-items:center; margin-right:16px; } label.check input { width:auto; display:inline; margin:0; }
button { padding:6px 14px; border:1px solid var(--line); border-radius:6px; background:var(--panel); cursor:pointer; }
button:hover { border-color: var(--accent); } button:disabled { opacity:.5; cursor:not-allowed; }
button.link { border:none; background:none; color:var(--accent); padding:0; }
.btn { display:inline-block; padding:4px 12px; border:1px solid var(--line); border-radius:6px; margin-left:10px; }
.inline { display:inline; }
.lv { display:inline-block; padding:1px 8px; border-radius:10px; font-size:12px; font-weight:600; margin-right:4px; }
.lv-error { background:#ffebe9; color:var(--err); } .lv-warn { background:#fff8c5; color:var(--warn); } .lv-info { background:#ddf4ff; color:var(--accent); }
.lv-error::after { content:''; }
.ok { color: var(--ok); } .bad { color: var(--err); }
.st { font-size:12px; padding:1px 8px; border-radius:10px; background:var(--panel); }
.st-ready { background:#dafbe1; color:var(--ok); } .st-draft { background:#fff8c5; color:var(--warn); } .st-offline { background:#ffebe9; color:var(--err); }
.grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 20px; }
.grid section { border:1px solid var(--line); border-radius:8px; padding: 4px 16px 12px; }
.split { display:grid; grid-template-columns: 240px 1fr; gap: 20px; }
.filelist { list-style:none; padding:0; margin:0; border:1px solid var(--line); border-radius:8px; overflow:hidden; }
.filelist li { padding:8px 12px; border-bottom:1px solid var(--line); } .filelist li.on { background: var(--panel); font-weight:600; }
textarea { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
.preview { width:100%; height: 640px; border:1px solid var(--line); border-radius:8px; background:#fff; }
pre.doc { background: var(--panel); padding: 12px 16px; border-radius: 8px; overflow:auto; font-size: 12.5px; white-space: pre-wrap; }
.login { max-width: 380px; margin: 80px auto; border:1px solid var(--line); border-radius:10px; padding: 24px; }
.summary .lv { margin-right: 10px; }
`;
