import { expect, test } from 'vitest';
import { hash } from '../src/hash.ts';
import { describeError, instrumentFlags, testFingerprint } from '../src/runner.ts';

test('baseline errors include nested and serialized causes and stop at cycles', () => {
  const outer = new Error('worker failed');
  outer.cause = { name: 'TypeError', message: 'invalid config', cause: outer };
  const message = describeError(outer);
  expect(message).toContain('Error: worker failed\nCaused by: TypeError: invalid config');
  expect(message.match(/worker failed/g)).toHaveLength(1);
  expect(describeError(new Error('startup failed', { cause: Object.create(null) }))).toContain('Error: startup failed');
  expect(describeError({ message: 'pool failed', cause: new Error('worker failed', { cause: 'config missing' }) }))
    .toBe('pool failed\nCaused by: Error: worker failed\nCaused by: config missing');
});

test("a test's fingerprint changes with its file's content and with its id", () => {
  expect(testFingerprint('h1', 'a.test.ts#adds')).toBe(hash('h1\0a.test.ts#adds'));
  expect(testFingerprint('h2', 'a.test.ts#adds')).not.toBe(testFingerprint('h1', 'a.test.ts#adds'));
  expect(testFingerprint('h1', 'a.test.ts#subtracts')).not.toBe(testFingerprint('h1', 'a.test.ts#adds'));
});

test('instrumentFlags keeps the instrument options that are set and nothing else', () => {
  const mutators = [{ name: 'Custom', visit: () => [] }] as never;
  expect(instrumentFlags({ arid: false, weak: false, excludedMutators: ['Regex'], mutators, targets: ['/p/a.ts'] } as never)).toEqual({
    arid: false,
    weak: false,
    excludedMutators: ['Regex'],
    mutators,
  });
  expect(instrumentFlags({ arid: undefined, ignorers: undefined } as never)).toEqual({});
  expect(Object.keys(instrumentFlags({ arid: undefined } as never))).toEqual([]);
});
