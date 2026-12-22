import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { RunClock, type RunClockOptions } from '../src/run-clock.ts';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const start = (options: Partial<RunClockOptions> = {}) => {
  const clock = new RunClock({ timeoutMs: 1000, stallMs: undefined, countLoading: false, files: 1, ...options });
  let expired = false;
  void clock.expired.then(() => { expired = true; });
  return { clock, after: async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); return expired; } };
};

test('the budget starts once a file has loaded', async () => {
  const { clock, after } = start();
  expect(await after(20_000)).toBe(false);
  clock.loaded('a');
  expect(await after(999)).toBe(false);
  expect(await after(1)).toBe(true);
});

test('loading the next file pauses the budget without refilling it', async () => {
  const { clock, after } = start({ files: 2 });
  clock.loaded('a');
  await after(600);
  clock.finished('a');
  expect(await after(20_000)).toBe(false);
  clock.loaded('b');
  expect(await after(399)).toBe(false);
  expect(await after(1)).toBe(true);
});

test('the budget keeps running while another file executes, and after the last file', async () => {
  const { clock, after } = start({ files: 2 });
  clock.loaded('a');
  clock.loaded('b');
  await after(400);
  clock.finished('a');
  await after(400);
  clock.finished('b');
  expect(await after(199)).toBe(false);
  expect(await after(1)).toBe(true);
});

test('a load that never ends still times out', async () => {
  const { after } = start();
  expect(await after(59_999)).toBe(false);
  expect(await after(1)).toBe(true);
});

test('loading counts for a mutant that runs while files load', async () => {
  const { after } = start({ countLoading: true, stallMs: 300 });
  expect(await after(300)).toBe(true);
});

test('progress renews the stall budget only', async () => {
  const { clock, after } = start({ stallMs: 400 });
  clock.loaded('a');
  await after(300);
  clock.progress();
  expect(await after(399)).toBe(false);
  expect(await after(1)).toBe(true);
});

test('a stopped clock never expires', async () => {
  const { clock, after } = start({ stallMs: 400 });
  clock.loaded('a');
  clock.stop();
  expect(await after(120_000)).toBe(false);
});

test('sideband progress keeps the stall timer alive and expires at the exact remainder after beats stop', async () => {
  let lastBeat = Date.now();
  const { clock, after } = start({
    timeoutMs: 5000,
    stallMs: 400,
    lastProgressAgeMs: () => Date.now() - lastBeat,
  });
  clock.loaded('a');
  // Beats advance up to t = 300, then stop at t = 300.
  await after(300);
  lastBeat = Date.now();
  // Stall timer fires at t = 400; age is 100 ms, so 300 ms remain (expires at t = 700).
  expect(await after(100)).toBe(false);
  expect(await after(299)).toBe(false);
  expect(await after(1)).toBe(true);
});

test('missing or stale sideband progress expires at stallMs', async () => {
  const { clock, after } = start({
    timeoutMs: 5000,
    stallMs: 400,
    lastProgressAgeMs: () => undefined,
  });
  clock.loaded('a');
  expect(await after(399)).toBe(false);
  expect(await after(1)).toBe(true);
});
