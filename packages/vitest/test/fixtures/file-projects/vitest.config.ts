import { defineConfig } from 'vitest/config';

// Every kind of project that gets a Vite server of its own: a config file, a directory with
// a config, one without, and a nested config that declares projects itself.
export default defineConfig({
  test: {
    projects: [
      { extends: false, test: { name: 'inline', include: ['test/**/*.test.ts'] } },
      './vitest.unit.config.ts',
      'packages/*',
    ],
  },
});
