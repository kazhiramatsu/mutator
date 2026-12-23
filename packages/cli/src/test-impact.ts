// Test changes select mutation work; regressions compare verdicts only for unchanged code.
import { type Mutant, type MutantResult, type TestInfo, killingTests, testFileOf, relativePath as relative } from '@mizchi/mutator-core';
import type { CliSnapshot } from './coverage-cache.ts';
import type { ReportEntry } from './run.ts';
import { isUndetected } from './status.ts';

export interface SelectionReason {
  key: string;
  reason: 'changedTest';
  tests: string[];
}

export interface DetectionRegression {
  key: string;
  status: 'Survived' | 'NoCoverage';
  previousKillers: string[];
  /** Whole-file detections that could not be attributed to a named test. */
  previousFiles?: string[];
}

type PriorDetection = Omit<DetectionRegression, 'status'> & { scopeHash: string };

export interface TestReview {
  selection: SelectionReason[];
  tests: TestChanges;
  regressions: (DetectionRegression & { scopeHash: string })[];
  /** Removed detectors still to recheck. No regression is established until a verdict arrives. */
  pendingRechecks?: PriorDetection[];
}

export interface TestChanges {
  added: string[];
  changed: string[];
  removed: string[];
}

export function compareTests(before: readonly TestInfo[], after: readonly TestInfo[]): TestChanges {
  const old = new Map(before.map((t) => [t.id, t.fingerprint]));
  const current = new Map(after.map((t) => [t.id, t.fingerprint]));
  return {
    added: [...current.keys()].filter((id) => !old.has(id)).sort(),
    changed: [...current.keys()].filter((id) => old.has(id) && old.get(id) !== current.get(id)).sort(),
    removed: [...old.keys()].filter((id) => !current.has(id)).sort(),
  };
}

/** New, removed or edited tests (helper changes are part of their fingerprints). */
export function changedTestIds(before: readonly TestInfo[], after: readonly TestInfo[]): Set<string> {
  const changes = compareTests(before, after);
  return new Set([...changes.added, ...changes.changed, ...changes.removed]);
}

/** Coverage first; tests without reached mutants fall back to their observed import graph. */
export function testChangeSelection(input: {
  root: string;
  changed: ReadonlySet<string>;
  mutants: readonly Mutant[];
  coverage: ReadonlyMap<string, readonly string[]>;
  previous: readonly MutantResult[];
  deps: ReadonlyMap<string, readonly string[]>;
  prior?: readonly SelectionReason[];
}): SelectionReason[] {
  const reasons = new Map<string, Set<string>>();
  const reached = new Set<string>();
  const alive = new Set(input.mutants.map((m) => m.key));
  const add = (key: string, tests: readonly string[]) => {
    if (!alive.has(key)) return;
    for (const test of tests) if (input.changed.has(test)) {
      reasons.set(key, (reasons.get(key) ?? new Set()).add(test));
      reached.add(test);
    }
  };
  for (const [key, tests] of input.coverage) add(key, tests);
  for (const result of input.previous) add(result.key, result.coveredBy);
  for (const reason of input.prior ?? []) add(reason.key, reason.tests);
  const byFile = new Map<string, string[]>();
  for (const mutant of input.mutants) {
    const file = relative(input.root, mutant.file);
    const keys = byFile.get(file) ?? [];
    keys.push(mutant.key);
    byFile.set(file, keys);
  }
  for (const test of input.changed) {
    if (reached.has(test)) continue;
    for (const file of input.deps.get(testFileOf(test)) ?? []) {
      for (const key of byFile.get(file) ?? []) add(key, [test]);
    }
  }
  return [...reasons].sort(([a], [b]) => a.localeCompare(b)).map(([key, tests]) => ({ key, reason: 'changedTest', tests: [...tests].sort() }));
}

/** Keep review targets while their files remain in the Git diff, including deleted tests. */
export function reviewTestChanges(before: readonly TestInfo[], after: readonly TestInfo[], changedFiles: ReadonlySet<string>, prior?: TestChanges): TestChanges {
  const changes = compareTests(before, after);
  const present = new Set(after.map((test) => test.id));
  const inDiff = (id: string) => changedFiles.has(testFileOf(id));
  const added = [...new Set([...changes.added, ...(prior?.added ?? [])])].filter((id) => inDiff(id) && present.has(id)).sort();
  const newTests = new Set(added);
  return {
    added,
    changed: [...new Set([...changes.changed, ...(prior?.changed ?? [])])].filter((id) => inDiff(id) && present.has(id) && !newTests.has(id)).sort(),
    removed: [...new Set([...changes.removed, ...(prior?.removed ?? [])])].filter((id) => inDiff(id) && !present.has(id)).sort(),
  };
}

/**
 * What was detected before and has to be checked again, by the snapshots a run can compare with, best first:
 * the first one's own record, then what the others know of mutants that those before them leave undecided
 * (no test reached them, or none ran). Only what concerns the code as it is now counts.
 */
export function priorDetectionsOf(snapshots: readonly Pick<CliSnapshot, 'results' | 'testReview'>[], mutants: readonly Mutant[]): PriorDetection[] {
  const scopes = new Map(mutants.map((m) => [m.key, m.scope.hash]));
  const current = (r: { key: string; scopeHash: string }) => scopes.get(r.key) === r.scopeHash;
  const decided = new Set<string>();
  return snapshots.flatMap(({ results, testReview }, i) => {
    const killed = results.filter((r) => r.status === 'Killed').map((r): PriorDetection => (
      { key: r.key, previousKillers: [...killingTests(r)], ...(r.attribution?.files.length ? { previousFiles: r.attribution.files } : {}), scopeHash: r.scopeHash }));
    const recorded = [...(testReview?.regressions ?? []), ...(testReview?.pendingRechecks ?? [])].filter(current);
    // The first one's verdicts are compared as they are.
    const added = [...recorded, ...(i > 0 ? killed.filter(current) : [])].filter((r) => !decided.has(r.key));
    for (const r of results) if (r.status !== 'Pending' && r.status !== 'NoCoverage' && current(r)) decided.add(r.key);
    for (const r of recorded) decided.add(r.key);
    return added;
  });
}

/**
 * A renamed or edited function is not evidence that a test became weaker. `replaced`: the previous
 * verdicts are not carried over, or not decided by this run (--dry-run-only), so what was detected is kept
 * for every mutant it leaves pending.
 */
export function reviewDetections(previous: readonly MutantResult[], entries: readonly ReportEntry[], history: readonly PriorDetection[] = [], replaced = false) {
  const before = new Map(previous.map((r) => [r.key, r]));
  const known = new Map(history.map((r) => [r.key, r]));
  const regressions: DetectionRegression[] = [];
  const saved: TestReview['regressions'] = [];
  const pendingRechecks: PriorDetection[] = [];
  for (const e of entries) {
    if (e.status !== 'Pending' && !isUndetected(e.status)) continue;
    const old = before.get(e.mutant.key);
    const existing = known.get(e.mutant.key);
    if (e.status === 'Pending' && !e.focus && !existing && !replaced) continue;
    const prior = old?.status === 'Killed' && old.scopeHash === e.mutant.scope.hash && old.file === e.mutant.file
      ? { previousKillers: [...killingTests(old)], previousFiles: old.attribution?.files }
      : existing?.scopeHash === e.mutant.scope.hash ? existing : undefined;
    if (!prior) continue;
    const { previousKillers, previousFiles } = prior;
    const detection = { key: e.mutant.key, previousKillers, ...(previousFiles?.length ? { previousFiles } : {}) };
    const scopeHash = e.mutant.scope.hash;
    if (e.status === 'Pending') {
      pendingRechecks.push({ ...detection, scopeHash });
    } else {
      const regression = { ...detection, status: e.status as DetectionRegression['status'] };
      regressions.push(regression);
      saved.push({ ...regression, scopeHash });
    }
  }
  return { regressions, history: { regressions: saved, ...(pendingRechecks.length ? { pendingRechecks } : {}) } };
}
