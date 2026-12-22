import { afterAll, expect, test } from 'vitest';
import { half } from '../src/half.ts';

// Not selected in a mutant run: Vitest reports them as skipped in one message larger than a socket buffer.
for (let i = 0; i < 5000; i++) test(`other ${i}`, () => {});

let leaked = false;
let timer: ReturnType<typeof setTimeout> | undefined;
afterAll(() => {
  clearTimeout(timer);
});

// Synchronous tests with a leftover 0 ms timer from the first test. Without returning to the event
// loop between tests, the timer must not fire during the remaining synchronous tests.
for (let i = 1; i <= 8; i++) {
  test(`step ${i}`, () => {
    if (i === 1) timer = setTimeout(() => { leaked = true; }, 0);
    expect(leaked).toBe(false);
    const end = performance.now() + (half(i) > i ? 500 : 0);
    while (performance.now() < end);
    expect(half(i)).toBeGreaterThan(0);
  });
}
