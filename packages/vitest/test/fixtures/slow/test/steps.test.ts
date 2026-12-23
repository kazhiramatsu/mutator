import { expect, test } from 'vitest';
import { countdown, isLast } from '../src/steps.ts';

// Eight tests of 400 ms: longer than a short budget together, each of them quick to finish.
for (let step = 1; step <= 8; step++) {
  test(`step ${step}`, async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (step < 8) expect(isLast(step)).toBe(false);
  });
}

test('countdown', () => {
  expect(countdown(3)).toBe(3);
});
