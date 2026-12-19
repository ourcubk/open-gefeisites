import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: { ALLOW_DEV_TOKEN: 'true', ADMIN_PASSWORD: 'test-password' },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    // 大站（1200 页）发布测试在并行跑全量时可能超过 5 秒
    testTimeout: 30000,
  },
});
