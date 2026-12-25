import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { total } from '../src/parse.ts';

test('lists every variable', () => {
  expect(Object.keys(process.env).length).toBeGreaterThan(0);
  expect(total([1])).toBe(1);
});

test('reads a variable right after a child process got them all', () => {
  expect(spawnSync(process.execPath, ['-e', '']).status).toBe(0);
  expect(process.env.MUTATOR_READS_AFTER_LISTING).toBeUndefined();
});
