// 工具上下文与注册表基础
import type { Env, Permission } from '../types';
import { ToolError } from '../types';

export interface ToolCallContext {
  env: Env;
  permission: Permission;
  actor: string;
}

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema（MCP inputSchema） */
  inputSchema: Record<string, unknown>;
  /** 只读工具：readOnlyHint=true */
  readOnlyHint?: boolean;
  /** 需要的最低权限 */
  permission?: Permission;
  /** allowed origins / 其它 MCP annotations */
  annotations?: Record<string, unknown>;
  handler: (args: Record<string, any>, ctx: ToolCallContext) => Promise<unknown>;
}

const registry = new Map<string, ToolDef>();

export function defineTool(tool: ToolDef): ToolDef {
  registry.set(tool.name, tool);
  return tool;
}

export function allTools(): ToolDef[] {
  return [...registry.values()];
}
export function getTool(name: string): ToolDef | undefined {
  return registry.get(name);
}

/** 权限等级：read < draft < publish */
const PERM_RANK: Record<Permission, number> = { read: 1, draft: 2, publish: 3 };

export function hasPermission(caller: Permission, need: Permission): boolean {
  return PERM_RANK[caller] >= PERM_RANK[need];
}

/** 统一入参归一化：未知字段忽略（zod strip 行为），但类型错误要报清楚 */
export function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v === 'string' && v.trim()) return v;
  if (typeof v === 'number') return String(v);
  throw new ToolError('bad_input', `缺少必填参数 ${key}（字符串）`, `请在参数里传入 ${key}，例如 { "${key}": "..." }`);
}

export function optionalString(args: Record<string, unknown>, key: string, def = ''): string {
  const v = args[key];
  if (v === undefined || v === null) return def;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  throw new ToolError('bad_input', `参数 ${key} 应为字符串`);
}

/** 布尔宽容：true/"true"/1/"1"/"yes"/"on" */
export function boolArg(v: unknown, def = false): boolean {
  if (v === undefined || v === null || v === '') return def;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return ['true', '1', 'yes', 'on', 'y'].includes(v.trim().toLowerCase());
  return def;
}

/** 数组宽容：数组或 JSON 字符串 */
export function arrayArg(v: unknown): unknown[] | null {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim().startsWith('[')) {
    try { const x = JSON.parse(v); return Array.isArray(x) ? x : null; } catch { return null; }
  }
  return null;
}

/** 对象宽容：对象或 JSON 字符串 */
export function objectArg(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === 'string' && v.trim().startsWith('{')) {
    try { const x = JSON.parse(v); return x && typeof x === 'object' ? x : null; } catch { return null; }
  }
  return null;
}
