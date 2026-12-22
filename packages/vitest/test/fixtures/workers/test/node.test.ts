import { expect, test } from 'vitest';
import { double } from '../src/math.ts';

test('double', () => {
  expect(double(3)).toBe(6);
});
