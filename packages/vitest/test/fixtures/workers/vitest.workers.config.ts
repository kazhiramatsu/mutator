import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineProject } from 'vitest/config';

export default defineProject({
  plugins: [
    cloudflareTest({
      // Before nodejs_compat became the default. The worker has no child_process.
      miniflare: { compatibilityDate: '2026-08-03', bindings: { COUNT: '4' } },
    }),
  ],
  test: { name: 'workers', include: ['test/worker.test.ts'] },
});
