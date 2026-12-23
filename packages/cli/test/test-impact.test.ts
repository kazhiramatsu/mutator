import { describe, expect, test } from 'vitest';
import { instrument, toResult } from '@mizchi/mutator-core';
import { changedTestIds, priorDetectionsOf, reviewDetections, testChangeSelection } from '../src/test-impact.ts';
import type { ReportEntry } from '../src/run.ts';
import { sinceFocus } from '../src/since.ts';
import { legacyComparison } from '../src/reuse.ts';

const root = '/project';
const detectionRegressions = (...args: Parameters<typeof reviewDetections>) => reviewDetections(...args).regressions;
const mutants = instrument(`${root}/src/a.ts`, 'export const double = (n: number) => n * 2;').mutants;
const mutant = mutants[0]!;
const before = toResult(mutant, 'Killed', ['test/a.ts#old'], ['test/a.ts#old']);

describe('test change impact', () => {
  test('a removed module with a hash in its name is not a legacy test, even in saved regressions', () => {
    const test = 'test/a.ts#old';
    const absent = 'test/b#broken.test.ts';
    const snapshot = {
      toolVersion: '0.0.19', envHash: 'env', testFiles: { 'test/a.ts': 'hash' }, deps: {}, hits: {}, staticByFile: {},
      index: { [test]: { module: 'test/a.ts', taskId: 'a' } }, tests: [{ id: test, fingerprint: 'old', durationMs: 1 }],
      results: [{ ...before, killedBy: [test, absent] }],
      testReview: {
        selection: [], tests: { added: [], changed: [], removed: [test] },
        regressions: [{ key: 'earlier', scopeHash: 'old', previousKillers: [test, absent], status: 'Survived' as const }],
      },
    };
    expect(legacyComparison(snapshot, 'different')).toBeUndefined();
    const history = legacyComparison(snapshot, 'env')!;
    const entry: ReportEntry = { mutant, status: 'Survived', source: 'run', killedBy: [], coveredBy: [] };
    expect(detectionRegressions(history.results, [entry])[0]?.previousKillers).toEqual([test]);
    expect(history.testReview?.regressions[0]?.previousKillers).toEqual([test]);
    // A collision makes the name ambiguous, but the old kill still calls for a recheck.
    const ambiguous = legacyComparison({ ...snapshot, testFiles: { ...snapshot.testFiles, [test]: 'other' } }, 'env')!;
    expect(sinceFocus(new Set(), ambiguous.results, []).get(mutant.key)).toBe('recheck');
    expect(detectionRegressions(ambiguous.results, [entry])[0]?.previousKillers).toEqual([]);
    expect(sinceFocus(new Set(), [], [], ambiguous.testReview?.regressions).get('earlier')).toBe('recheck');
  });

  test('includes added, edited and removed tests but leaves unchanged tests alone', () => {
    const testInfo = (id: string, fingerprint = 'same') => ({ id, fingerprint, durationMs: 1 });
    expect(changedTestIds([testInfo('same'), testInfo('edit'), testInfo('removed')], [testInfo('same'), testInfo('edit', 'new'), testInfo('added')])).toEqual(new Set(['added', 'edit', 'removed']));
  });

  test('a new test without reached mutants falls back to its observed imports', () => {
    const reasons = testChangeSelection({ root, mutants, changed: new Set(['test/new.ts#new']), previous: [], coverage: new Map(), deps: new Map([['test/new.ts', ['src/a.ts']]]) });
    expect(reasons.map((r) => r.key)).toEqual(mutants.map((m) => m.key));
    expect(reasons.every((r) => r.tests[0] === 'test/new.ts#new')).toBe(true);
  });

  test('coverage of a removed mutant does not suppress the import fallback', () => {
    const reasons = testChangeSelection({ root, mutants, changed: new Set(['test/a.ts#old']), previous: [{ ...before, key: 'no-longer-exists' }], coverage: new Map(), deps: new Map([['test/a.ts', ['src/a.ts']]]) });
    expect(reasons.map((r) => r.key)).toEqual(mutants.map((m) => m.key).sort((a, b) => a.localeCompare(b)));
  });

  test('a deleted test keeps its former coverage in the selected work', () => {
    const reasons = testChangeSelection({ root, mutants, changed: new Set(['test/a.ts#old']), previous: [before], coverage: new Map(), deps: new Map() });
    expect(reasons).toEqual([{ key: mutant.key, reason: 'changedTest', tests: ['test/a.ts#old'] }]);
  });

  test('a file-only regression stays visible and cannot be cleared by an unrelated test with the same ID', () => {
    const file = 'test/a.ts#old';
    const old = { ...before, killedBy: [file, 'broken.ts'], attribution: { tests: [], files: [file], loadErrors: ['broken.ts'] } };
    const entry: ReportEntry = { mutant, status: 'Survived', source: 'run', killedBy: [], coveredBy: [] };
    const regressions = detectionRegressions([old], [entry]);
    expect(regressions).toEqual([{ key: mutant.key, status: 'Survived', previousKillers: [], previousFiles: [file] }]);
    const history = regressions.map(r => ({ ...r, scopeHash: mutant.scope.hash }));
    expect(detectionRegressions([], [entry], history)).toEqual(regressions);
    expect(sinceFocus(new Set(), [], [{ id: file }], history).get(mutant.key)).toBe('recheck');
  });

  test('an older snapshot adds detections that no newer one has decided, of the code as it is', () => {
    const detection = { key: mutant.key, previousKillers: ['test/a.ts#old'], scopeHash: mutant.scope.hash };
    const undecided = (status: 'Pending' | 'NoCoverage' | 'Survived') => ({ results: [toResult(mutant, status, [], [])] });
    const killed = { results: [before] };
    expect(priorDetectionsOf([undecided('Pending'), killed], mutants)).toEqual([detection]);
    expect(priorDetectionsOf([undecided('NoCoverage'), killed], mutants)).toEqual([detection]);
    expect(priorDetectionsOf([undecided('Survived'), killed], mutants)).toEqual([]);
    // The first one's kills are compared as they are.
    expect(priorDetectionsOf([killed, killed], mutants)).toEqual([]);
    const changed = { results: [{ ...before, scopeHash: 'changed' }] };
    expect(priorDetectionsOf([undecided('Pending'), changed], mutants)).toEqual([]);
    expect(priorDetectionsOf([changed, killed], mutants)).toEqual([detection]);
  });

  test('pending results and changed functions do not establish a detection regression', () => {
    const entry: ReportEntry = { mutant, status: 'Survived', source: 'run', killedBy: [], coveredBy: [] };
    expect(detectionRegressions([before], [entry])).toHaveLength(1);
    expect(detectionRegressions([before], [{ ...entry, status: 'Pending' }])).toEqual([]);
    expect(detectionRegressions([before], [{ ...entry, mutant: { ...mutant, scope: { ...mutant.scope, hash: 'changed' } } }])).toEqual([]);
    expect(detectionRegressions([], [entry])).toEqual([]);
  });
});
