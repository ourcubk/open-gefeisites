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
  },
});
