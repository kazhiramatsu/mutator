import { defineConfig } from 'vitest/config';

// A project added once the servers exist: it starts without mutator's plugins.
export default defineConfig({
  plugins: [{
    name: 'inject-project',
    async configureVitest({ injectTestProjects }) {
      await injectTestProjects({ extends: false, test: { name: 'injected', include: ['test/**/*.test.ts'] } });
    },
  }],
  test: { include: ['test/**/*.test.ts'] },
});
