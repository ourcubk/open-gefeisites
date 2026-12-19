// Worker 入口：一个 Worker 承载所有站
//   /admin/*    后台（Hono JSX 服务端渲染）
//   /mcp         MCP 端点（Streamable HTTP，POST JSON-RPC 2.0）
//   /__preview/* 预览（当前 origin 下的隔离路径；线上还有独立源 PREVIEW_ORIGIN）
//   其余         站点运行时：按 Host 路由到站点
// 定时任务（P8/P9/P10/P13）在默认导出里也有 scheduled()
import { Hono } from 'hono';
import type { Env, SiteRow } from './types';
import { createAdminApp } from './admin';
import { createMcpApp } from './mcp';
import { handleSiteRequest } from './runtime';
import { ensureBootstrapToken } from './tokens';

// 工程约定：每次冷启动只在空库时建一次 bootstrap 令牌，明文只进日志
let bootstrapped = false;
async function bootstrap(env: Env): Promise<void> {
  if (bootstrapped) return;
  bootstrapped = true;
  try {
    const r = await ensureBootstrapToken(env);
    if (r) console.log(`[open-gefeisites] 首次启动，已建令牌 ${r.name}：${r.token}（只显示这一次，请保存）`);
  } catch (e) {
    console.warn('[open-gefeisites] bootstrap skipped:', e instanceof Error ? e.message : e);
  }
}

/** 定时任务主入口（也可被测试直接调用）：IndexNow 补推 / 实验倒量 / 周报 / 巡检 */
export async function runScheduled(env: Env, hour: number): Promise<{ ok: true; tasks: string[] }> {
  const tasks: string[] = [];
  try {
    const { runWeeklyReportCron, runPatrolCron } = await import('./feat/ops');
    const { rebalanceExperiments } = await import('./feat/growth');
    const { runIndexNow } = await import('./feat/seo');
    const sites = await env.DB.prepare('SELECT * FROM sites').all<SiteRow>();
    // 每小时：推 IndexNow 队列 + 实验自动倒量
    for (const s of sites.results ?? []) {
      await rebalanceExperiments(env, s.id).catch(() => {});
      await runIndexNow(env, s).catch(() => {});
    }
    tasks.push('rebalance_experiments', 'indexnow_retry');
    if (hour === 1) {
      await runPatrolCron(env).catch(() => {});
      tasks.push('patrol');
    }
    if (hour === 1) {
      await runWeeklyReportCron(env).catch(() => {});
      tasks.push('weekly_report');
    }
  } catch (e) {
    console.warn('[open-gefeisites] scheduled error:', e instanceof Error ? e.message : e);
  }
  return { ok: true, tasks };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    await bootstrap(env);
    const url = new URL(request.url);
    const path = url.pathname;
    const adminPath = (env.ADMIN_PATH || '/admin').replace(/\/+$/, '') || '/admin';

    // MCP 端点
    if (path === '/mcp' || path.startsWith('/mcp/')) {
      const app = new Hono<{ Bindings: Env }>();
      app.route('/mcp', createMcpApp());
      return app.fetch(request, env, ctx);
    }

    // 后台（挂到 adminPath 前缀下，即 /admin/login 等）
    if (path === adminPath || path.startsWith(adminPath + '/')) {
      const app = new Hono<{ Bindings: Env }>();
      app.route(adminPath === '/' ? '' : adminPath, createAdminApp());
      return app.fetch(request, env, ctx);
    }

    // 预览：线上域名 + /__preview/<siteId>/<path>?exp&sig；若配置了 PREVIEW_ORIGIN，则在独立源上按 ?siteId= 解析
    if (path.startsWith('/__preview/')) {
      const m = path.match(/^\/__preview\/([^/]+)(\/.*)?$/);
      const siteId = m?.[1] ?? '';
      const site = siteId ? await env.DB.prepare('SELECT * FROM sites WHERE id = ?').bind(siteId).first<SiteRow>() : null;
      const inner = m ? path.replace(/^\/__preview\/[^/]+/, '') || '/' : path;
      const innerUrl = new URL(url.toString());
      innerUrl.pathname = '/__preview/' + siteId + inner;
      return handleSiteRequest(request, env, { preview: true, url: innerUrl, ...(site ? { site } : {}) });
    }

    // 站点运行时（按 Host）
    return handleSiteRequest(request, env, { url });
  },
  async scheduled(event: { cron?: string }, env: Env): Promise<void> {
    const hour = new Date().getUTCHours();
    await runScheduled(env, hour);
  },
};
