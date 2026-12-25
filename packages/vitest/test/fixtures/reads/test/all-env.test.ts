import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { total } from '../src/parse.ts';

test('lists every variable', () => {
  expect(Object.keys(process.env).length).toBeGreaterThan(0);
  expect(total([1])).toBe(1);
});

test('keeps a named lookup between a listing and a full copy', () => {
  process.env.MUTATOR_READS_BETWEEN = 'yes';
  try {
    const keys = Object.keys(process.env);
    const value = process.env.MUTATOR_READS_BETWEEN;
    const copy = { ...process.env };
    expect(keys).toContain('MUTATOR_READS_BETWEEN');
    expect(value).toBe(copy.MUTATOR_READS_BETWEEN);
  } finally {
    delete process.env.MUTATOR_READS_BETWEEN;
  }
});

test('reads a variable right after a child process got them all', () => {
  expect(spawnSync(process.execPath, ['-e', '']).status).toBe(0);
  expect(process.env.MUTATOR_READS_AFTER_LISTING).toBeUndefined();
});
