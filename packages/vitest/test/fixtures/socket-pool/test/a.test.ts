import { expect, test } from 'vitest';
import { hangs, works } from '../src/flags.ts';

test('finishes', async () => {
  if (hangs()) await new Promise((resolve) => setTimeout(resolve, 60_000));
});

test('works', () => {
  expect(works()).toBe(true);
});
