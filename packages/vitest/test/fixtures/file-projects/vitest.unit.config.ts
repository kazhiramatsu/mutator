import { defineProject } from 'vitest/config';

export default defineProject({
  // A name collision must not suppress the session's own transform.
  plugins: [{ name: 'mutator:instrument' }],
  test: { name: 'file', include: ['test/**/*.test.ts'] },
});
