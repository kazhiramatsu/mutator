import { expect, test } from 'vitest';
import { works } from '../src/flags.ts';

test('works', () => {
  expect(works()).toBe(true);
});
