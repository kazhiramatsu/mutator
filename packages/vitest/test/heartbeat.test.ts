import { appendFileSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { HeartbeatStore, readLastBeatNs } from '../src/heartbeat.ts';

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mutator-hb-test-')));
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

test('readLastBeatNs returns undefined for missing, empty, or incomplete files', () => {
  expect(readLastBeatNs(join(dir, 'missing'))).toBeUndefined();
  const empty = join(dir, 'empty');
  writeFileSync(empty, '');
  expect(readLastBeatNs(empty)).toBeUndefined();
  const partial = join(dir, 'partial');
  writeFileSync(partial, '123456789');
  expect(readLastBeatNs(partial)).toBeUndefined();
});

test('readLastBeatNs returns the largest complete timestamp even with concurrent out-of-order appends', () => {
  const file = join(dir, 'concurrent');
  writeFileSync(file, '1000000000000005\n1000000000000002\n');
  expect(readLastBeatNs(file)).toBe(1000000000000005n);
});

test('readLastBeatNs skips a truncated first line when reading only the tail of a large file', () => {
  const file = join(dir, 'large');
  let latest = 1000000000000000n;
  for (let i = 1; i <= 50; i++) {
    latest += 100_000_000n;
    appendFileSync(file, `${latest}\n`);
  }
  expect(readLastBeatNs(file)).toBe(latest);
  // An incomplete trailing write does not invalidate the previous complete line.
  appendFileSync(file, '999999999999999999');
  expect(readLastBeatNs(file)).toBe(latest);
});

test('HeartbeatStore allocates per-run files, reports elapsed age, and cleans up on close', () => {
  const store = new HeartbeatStore();
  const first = store.allocate();
  const second = store.allocate();
  expect(first).not.toBe(second);
  expect(store.ageMs(first)).toBeUndefined();

  appendFileSync(first, `${process.hrtime.bigint()}\n`);
  const age = store.ageMs(first);
  expect(age).toBeDefined();
  expect(age!).toBeGreaterThanOrEqual(0);
  expect(age!).toBeLessThan(5000);

  store.remove(first);
  expect(existsSync(first)).toBe(false);
  store.close();
  expect(existsSync(join(first, '..'))).toBe(false);
});
