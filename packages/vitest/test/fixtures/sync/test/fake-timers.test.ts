import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { half } from '../src/half.ts';

const realNow = performance.now.bind(performance);

// Not selected in a mutant run: Vitest reports them as skipped in one message larger than a socket buffer.
for (let i = 0; i < 5000; i++) test(`other ${i}`, () => {});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

for (let i = 1; i <= 8; i++) {
  test(`step ${i}`, () => {
    const end = realNow() + (half(i) > i ? 500 : 0);
    while (realNow() < end);
    expect(half(i)).toBeGreaterThan(0);
  });
}
