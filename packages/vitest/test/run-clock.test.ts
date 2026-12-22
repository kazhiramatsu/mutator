import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { RunClock, type RunClockOptions } from '../src/run-clock.ts';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const start = (options: Partial<RunClockOptions> = {}) => {
  const clock = new RunClock({ timeoutMs: 1000, stallMs: undefined, countLoading: false, files: 1, ...options });
  let expired: false | 'time' | 'extensionTime' = false;
  void clock.expired.then((cause) => { expired = cause; });
  return { clock, after: async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); return expired; } };
};

test('the budget starts once a file has loaded', async () => {
  const { clock, after } = start();
  expect(await after(20_000)).toBe(false);
  clock.loaded('a');
  expect(await after(999)).toBe(false);
  expect(await after(1)).toBe('time');
});

test('loading the next file pauses the budget without refilling it', async () => {
  const { clock, after } = start({ files: 2 });
  clock.loaded('a');
  await after(600);
  clock.finished('a');
  expect(await after(20_000)).toBe(false);
  clock.loaded('b');
  expect(await after(399)).toBe(false);
  expect(await after(1)).toBe('time');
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
  expect(await after(1)).toBe('time');
});

test('a load that never ends still times out', async () => {
  const { after } = start();
  expect(await after(59_999)).toBe(false);
  expect(await after(1)).toBe('time');
});

test('loading counts for a mutant that runs while files load', async () => {
  const { after } = start({ countLoading: true, stallMs: 300 });
  expect(await after(300)).toBe('time');
});

test('progress renews the stall budget only', async () => {
  const { clock, after } = start({ stallMs: 400 });
  clock.loaded('a');
  await after(300);
  clock.progress();
  expect(await after(399)).toBe(false);
  expect(await after(1)).toBe('time');
});

test('a stopped clock never expires', async () => {
  const { clock, after } = start({ stallMs: 400 });
  clock.loaded('a');
  clock.stop();
  expect(await after(120_000)).toBe(false);
});

describe('with an extension', () => {
  const extension = { idleMs: 500, maxMs: 3000 };

  test('goes on while tests make progress, up to its limit', async () => {
    const { clock, after } = start({ extension });
    clock.loaded('a');
    for (let i = 0; i < 9; i++) {
      expect(await after(300)).toBe(false);
      clock.progress();
    }
    expect(await after(299)).toBe(false);
    expect(await after(1)).toBe('extensionTime');
  });

  test('ends at the budget when nothing made progress lately', async () => {
    const { clock, after } = start({ extension });
    clock.loaded('a');
    await after(499);
    clock.progress();
    expect(await after(500)).toBe(false);
    expect(await after(1)).toBe('time');
  });

  test('ends when progress stops during the extension', async () => {
    const { clock, after } = start({ extension });
    clock.loaded('a');
    await after(900);
    clock.progress();
    expect(await after(499)).toBe(false);
    expect(await after(1)).toBe('time');
  });

  test('gives none to a run in which no test started', async () => {
    const { clock, after } = start({ extension });
    clock.loaded('a');
    expect(await after(1000)).toBe('time');
  });

  test('a check that runs late does not mistake a stuck run for one that used up the extension', async () => {
    for (const progress of [false, true]) {
      const { clock, after } = start({ extension });
      clock.loaded('a');
      if (progress) clock.progress();
      const now = performance.now();
      const late = vi.spyOn(performance, 'now').mockImplementation(() => now + 5000);
      expect(await after(1000)).toBe('time');
      late.mockRestore();
    }
  });

  test('loading the next file spends neither the extension nor the pause between tests', async () => {
    const { clock, after } = start({ files: 2, extension });
    clock.loaded('a');
    await after(900);
    clock.progress();
    await after(300);
    clock.finished('a');
    expect(await after(20_000)).toBe(false);
    clock.loaded('b');
    expect(await after(199)).toBe(false);
    expect(await after(1)).toBe('time');
  });
});
