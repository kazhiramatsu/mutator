import fs from 'node:fs';
import { expect, test, vi } from 'vitest';
import { half } from '../src/half.ts';

// Not selected in a mutant run: Vitest reports them as skipped in one message larger than a socket buffer.
for (let i = 0; i < 5000; i++) test(`other ${i}`, () => {});

const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {});

for (let i = 1; i <= 8; i++) {
  test(`step ${i}`, () => {
    const end = performance.now() + (half(i) > i ? 500 : 0);
    while (performance.now() < end);
    expect(half(i)).toBeGreaterThan(0);
    expect(write).not.toHaveBeenCalled();
  });
}
