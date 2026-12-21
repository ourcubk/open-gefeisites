import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        // 测试环境自备本地 R2（wrangler.toml 里 R2 是可选绑定，线上未开通 R2 时注释掉）
        r2Buckets: ['R2'],
        bindings: { ALLOW_DEV_TOKEN: 'true', ADMIN_PASSWORD: 'test-password', ENGINE_VERSION: '0.2.0' },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    // 大站（1200 页）发布测试在并行跑全量时可能超过 5 秒
    testTimeout: 30000,
  },
});
