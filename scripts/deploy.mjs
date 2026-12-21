// 部署入口：从 .env 读取参数渲染 wrangler.toml 模板，并校验 ADMIN_PASSWORD
// 用法：npm run deploy（可追加 wrangler deploy 的参数，例如 --dry-run）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');

function fail(msg) {
  console.error(`\n[deploy] 部署已中止：${msg}\n`);
  process.exit(1);
}

// 加载 .env（已存在的进程环境变量优先）
if (fs.existsSync(envPath)) {
  const inherited = { ...process.env };
  process.loadEnvFile(envPath);
  for (const [k, v] of Object.entries(inherited)) {
    if (v !== undefined) process.env[k] = v;
  }
}

// 运行参数：会通过 --secrets-file 上传为 Worker secrets（不含仅本地用的 ALLOW_DEV_TOKEN）
const SECRET_KEYS = ['ADMIN_PASSWORD', 'ADMIN_PATH', 'PREVIEW_ORIGIN', 'DEFAULT_DOMAIN', 'ENGINE_VERSION', 'ENGINE_NAME_CHECK'];

if (!process.env.ADMIN_PASSWORD || !process.env.ADMIN_PASSWORD.trim()) {
  fail('未设置 ADMIN_PASSWORD。请在 .env 中设置（参考 .env.example）；不允许使用默认密码部署。');
}

const ids = {
  __D1_DATABASE_ID__: process.env.D1_DATABASE_ID,
  __KV_NAMESPACE_ID__: process.env.KV_NAMESPACE_ID,
};
for (const [placeholder, value] of Object.entries(ids)) {
  if (!value || !value.trim()) fail(`未设置 ${placeholder.replace(/^__|__$/g, '')}。请在 .env 中填写（参考 .env.example）。`);
}

// 渲染 wrangler 配置模板（占位符 → .env 里的真实资源 ID）
let config = fs.readFileSync(path.join(root, 'wrangler.toml'), 'utf8');
for (const [placeholder, value] of Object.entries(ids)) {
  config = config.split(placeholder).join(value.trim());
}
if (config.includes('__D1_DATABASE_ID__') || config.includes('__KV_NAMESPACE_ID__')) {
  fail('wrangler.toml 中的资源 ID 占位符替换失败。');
}

// 额外兜底：如果用户直接改了 wrangler.toml 去掉占位符，也检查其中不能再留占位符/空 ID
const generatedConfigPath = path.join(root, '.wrangler.deploy.toml');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ogf-deploy-'));
const secretsPath = path.join(tmpDir, 'secrets.json');

try {
  fs.writeFileSync(generatedConfigPath, config, 'utf8');

  const secrets = {};
  for (const key of SECRET_KEYS) {
    const value = process.env[key];
    if (typeof value === 'string' && value !== '') secrets[key] = value;
  }
  fs.writeFileSync(secretsPath, JSON.stringify(secrets), { encoding: 'utf8', mode: 0o600 });

  const wranglerBin = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!fs.existsSync(wranglerBin)) fail('找不到 wrangler，请先执行 npm install。');

  const args = [
    wranglerBin,
    'deploy',
    '--config', generatedConfigPath,
    '--secrets-file', secretsPath,
    ...process.argv.slice(2),
  ];
  const r = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', env: process.env });
  process.exitCode = r.status ?? 1;
} finally {
  fs.rmSync(generatedConfigPath, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
