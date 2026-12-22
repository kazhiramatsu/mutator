import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { increment } from '../src/math.ts';

test('increment', () => {
  expect(increment(Number(env.COUNT))).toBeGreaterThan(0);
});
