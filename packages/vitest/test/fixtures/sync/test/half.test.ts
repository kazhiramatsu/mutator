import { expect, test } from 'vitest';
import { half } from '../src/half.ts';

// Not selected in a mutant run: Vitest reports them as skipped in one message of about 500 KB, more than a socket takes at once.
for (let i = 0; i < 5000; i++) test(`other ${i}`, () => {});

// Synchronous: Vitest goes from one to the next without returning to the event loop. Slow only under a mutant.
for (let i = 1; i <= 10; i++) {
  test(`step ${i}`, () => {
    const end = performance.now() + (half(i) > i ? 500 : 0);
    while (performance.now() < end);
    expect(half(i)).toBeGreaterThan(0);
  });
}
