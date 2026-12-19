// MCP 服务端（Streamable HTTP，JSON-RPC 2.0）：tools/list、tools/call、initialize、ping
import { Hono } from 'hono';
import type { Env, Permission } from './types';
import { ToolError, sha256Hex } from './types';
import { allTools, getTool, hasPermission, type ToolCallContext } from './tools/base';
import type { ToolDef } from './tools/base';
// 副作用导入：注册全部工具（v0.1 基础工具 + P1–P12 扩展）
import './tools/index';
import { registerAllFeatureTools } from './tools/index';
registerAllFeatureTools();

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

export function toolToMcp(t: ToolDef): Record<string, unknown> {
  const annotations: Record<string, unknown> = {
    ...(t.annotations ?? {}),
    readOnlyHint: t.readOnlyHint ?? false,
    destructiveHint: false,
    idempotentHint: t.readOnlyHint ?? false,
    openWorldHint: false,
  };
  return {
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations,
  };
}

async function authenticate(request: Request, env: Env): Promise<{ permission: Permission; actor: string } | null> {
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : (request.headers.get('x-api-key') ?? '').trim();
  if (!token) return null;
  if (token === 'dev-token' && env.ENGINE_VERSION?.startsWith('0') && (env as unknown as { ALLOW_DEV_TOKEN?: string }).ALLOW_DEV_TOKEN === 'true') {
    return { permission: 'publish', actor: 'dev' };
  }
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare('SELECT id, name, permission FROM tokens WHERE hash = ?').bind(hash).first<{ id: string; name: string; permission: Permission }>();
  if (!row) return null;
  await env.DB.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').bind(new Date().toISOString(), row.id).run().catch(() => {});
  return { permission: row.permission, actor: `token:${row.name}` };
}

function rpcResult(id: JsonRpcId, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'mcp-protocol-version': '2025-06-18' },
  });
}
function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } }), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'mcp-protocol-version': '2025-06-18' },
  });
}

export function createMcpApp() {
  const app = new Hono<{ Bindings: Env }>();

  // 工具调用的核心分发（也供 HTTP 内部路由复用）
  async function callTool(name: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<{ content: unknown; isError?: boolean; text: string }> {
    const tool = getTool(name);
    if (!tool) {
      const avail = allTools().map((t) => t.name).join('、');
      return { content: { error: `未知工具 ${name}`, code: 'bad_input', hint: `可用工具：${avail}` }, isError: true, text: `未知工具 ${name}；可用工具：${avail}` };
    }
    const need = tool.permission ?? (tool.readOnlyHint ? 'read' : 'draft');
    if (!hasPermission(ctx.permission, need)) {
      const content = { error: `当前令牌权限 ${ctx.permission} 不足，${name} 需要 ${need} 权限`, code: 'forbidden', hint: '换一个更高权限的令牌，或让管理员在后台建一个 ' + need + ' 令牌。' };
      return { content, isError: true, text: JSON.stringify(content) };
    }
    try {
      const result = await tool.handler(args, ctx);
      return { content: result, text: JSON.stringify(result) };
    } catch (e) {
      if (e instanceof ToolError) {
        const content = e.toJSON();
        return { content, isError: true, text: JSON.stringify(content) };
      }
      const msg = e instanceof Error ? e.message : String(e);
      const content = { error: `工具 ${name} 内部错误：${msg}`, code: 'internal_error' };
      return { content, isError: true, text: JSON.stringify(content) };
    }
  }

  /** 内部 API：后台/测试可直接调用，也可通过 MCP 协议调用 */
  app.post('/api/tools/:name', async (c) => {
    const auth = c.req.header('authorization');
    if (!auth) return c.json({ error: '缺少 Authorization: Bearer <token>', code: 'forbidden' }, 401);
    const actor = await authenticate(c.req.raw, c.env);
    if (!actor) return c.json({ error: '令牌无效', code: 'forbidden' }, 401);
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}));
    const res = await callTool(c.req.param('name'), body ?? {}, { env: c.env, permission: actor.permission, actor: actor.actor });
    return c.json(res.content as Record<string, unknown>, res.isError ? 400 : 200);
  });

  app.get('/api/tools', (c) => c.json({ tools: allTools().map(toolToMcp) }));

  app.post('/', async (c) => {
    const actor = await authenticate(c.req.raw, c.env);
    if (!actor) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized：缺少或无效的 Bearer 令牌' } }), {
        status: 401, headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer' },
      });
    }
    let req: JsonRpcRequest;
    try {
      req = await c.req.json<JsonRpcRequest>();
    } catch {
      return rpcError(null, -32700, 'Parse error：请求体不是合法 JSON');
    }
    const id = req.id ?? null;
    const method = req.method ?? '';
    if (!method) return rpcError(id, -32600, 'Invalid Request');
    const ctx: ToolCallContext = { env: c.env, permission: actor.permission, actor: actor.actor };

    switch (method) {
      case 'initialize': {
        const proto = req.params?.protocolVersion ?? '2025-06-18';
        return rpcResult(id, {
          protocolVersion: proto,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'open-gefeisites', version: c.env.ENGINE_VERSION ?? '0.2.0' },
          instructions: '你是建站助手：先读 get_guide("start")；所有写操作都会体检，publish 前调用 check。',
        });
      }
      case 'notifications/initialized':
        return new Response(null, { status: 202 });
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: allTools().map(toolToMcp) });
      case 'tools/call': {
        const name = String(req.params?.name ?? '');
        const args = (req.params?.arguments as Record<string, unknown>) ?? {};
        if (!name) return rpcError(id, -32602, 'Invalid params：缺少 name');
        const res = await callTool(name, args, ctx);
        return rpcResult(id, { content: [{ type: 'text', text: res.text }], ...(res.isError ? { isError: true } : {}) });
      }
      default:
        return rpcError(id, -32601, `Method not found：${method}`);
    }
  });

  // GET / 返回一个简单的服务说明（MCP 的 SSE 通道在 v0.1 未开）
  app.get('/', (c) => c.json({
    name: 'open-gefeisites MCP',
    transport: 'streamable-http (POST / with JSON-RPC 2.0)',
    auth: 'Authorization: Bearer <token>',
    tools: allTools().map((t) => t.name),
    read_only_tools: allTools().filter((t) => t.readOnlyHint).map((t) => t.name),
  }));

  return app;
}
