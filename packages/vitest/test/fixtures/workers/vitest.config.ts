import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'node', include: ['test/node.test.ts'] } },
      './vitest.workers.config.ts',
    ],
  },
});
