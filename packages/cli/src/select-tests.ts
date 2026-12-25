// Rank tests for a diff from the last run, or from static imports before the first run.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { type MutantResult, killingTests, testFileOf, relativePath as relative } from '@mizchi/mutator-core';
import { extractScopes, selectAffectedTests } from '@mizchi/test-impact';
import { type Shard, ownsMutant } from './ci-shard.ts';
import { loadersOf } from './consumers.ts';
import { hasFullMatrix } from './kill-matrix.ts';
import { loadWarmSnapshot } from './reuse.ts';
import type { RunOptions } from './run.ts';
import { TEST_FILE, changesSince } from './since.ts';

export interface SelectionInput {
  root: string;
  /** Other shards supply coverage, but cannot rule out additional importers. */
  shard?: Shard;
  /** The snapshot's results (absolute files). */
  results: readonly MutantResult[];
  /** Tests collected by the run that wrote the snapshot. */
  tests: readonly { id: string }[];
  /** Prefer recorded paths to parsing a runner-specific id, e.g. when the path contains '#'. */
  index?: Readonly<Record<string, { module: string }>>;
  /** Changed scopes: absolute file -> scope ids (matched by id: changed code has a new hash). */
  scopes: ReadonlyMap<string, ReadonlySet<string>>;
  /** Files of the diff, relative to root. */
  changed: readonly string[];
  /** Sources whose test impact can be narrowed to individual scopes, relative to root. */
  sources: ReadonlySet<string>;
  /** The snapshot's test files (relative) and the local files each imports. */
  testFiles: Readonly<Record<string, unknown>>;
  deps: Readonly<Record<string, readonly string[]>>;
  sourceCoverage?: Readonly<Record<string, readonly string[]>>;
  sourceCoverageIncomplete?: readonly string[];
}

/** A selected test, or a whole test file when `test` is absent. */
export interface Picked {
  test?: string;
  file: string;
  /** Observed kills in changed scopes. Early exit can hide other killers. */
  kills?: number;
  /** Mutants in the changed scopes this test executed. */
  covers?: number;
  reason: string;
}

/** Positive evidence for ordering files. A missing row says nothing about a test's ability to fail. */
export interface TestFileDetection {
  /** Mutated source and detecting test file, both relative to the mutator project root. */
  source: string;
  file: string;
  scopeId: string;
  /** Each mutant counts once per file even if several tests in it failed. */
  kills: number;
  /** Subset of kills for which the complete set of detecting tests was recorded. */
  fullMatrixKills: number;
}

export interface Selection {
  /** 1. Killers of mutants in the changed scopes, most kills first. */
  killers: (Picked & { test: string; kills: number; covers: number })[];
  /** 2. Other tests covering the changed scopes; test files importing changed code the snapshot has no data for. */
  covering: Picked[];
  /** 3. Changed test files and importers of changed helpers, removed files or lost bindings. */
  changedTests: Picked[];
  /** One row per changed source scope and detecting file. */
  detections: TestFileDetection[];
}

/** Wire format of `mutator select-tests --format json`. */
export interface SelectionReport extends Selection {
  schemaVersion: 1;
  /** Requested Git diff base. The snapshot may have been recorded at a different revision. */
  since: string;
  basis: 'snapshot' | 'static';
  files: string[];
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function selectTests(input: SelectionInput): Selection {
  const { root, scopes } = input;
  const present = new Set(input.tests.map((t) => t.id));
  const fileOf = (id: string) => input.index?.[id]?.module ?? testFileOf(id);
  const detections = new Map<string, TestFileDetection>();
  const kills = new Map<string, number>();
  const covers = new Map<string, number>();
  const where = new Map<string, Set<string>>();
  const seen = new Set<string>();
  const bump = (counts: Map<string, number>, test: string, at: string) => {
    counts.set(test, (counts.get(test) ?? 0) + 1);
    where.set(test, (where.get(test) ?? new Set()).add(at));
  };
  for (const r of input.results) {
    if (!scopes.get(r.file)?.has(r.scopeId)) continue;
    const source = relative(root, r.file);
    const at = `${source}#${r.scopeId}`;
    if (!input.shard || ownsMutant(r.key, input.shard)) seen.add(`${r.file}#${r.scopeId}`);
    if (r.status === 'Killed') {
      const files = new Set(r.attribution?.files.filter(file => Object.hasOwn(input.testFiles, file)));
      for (const test of new Set(killingTests(r))) {
        if (present.has(test)) {
          bump(kills, test, at);
          files.add(fileOf(test));
        } else if (!r.attribution && r.killedBy.length === 1 && Object.hasOwn(input.testFiles, test)) {
          // A legacy single-path kill has no accompanying test or load error.
          files.add(test);
        }
      }
      const full = hasFullMatrix(r) && r.killedBy.every(id => present.has(id));
      for (const file of files) {
        const key = JSON.stringify([source, r.scopeId, file]);
        const row = detections.get(key) ?? { source, scopeId: r.scopeId, file, kills: 0, fullMatrixKills: 0 };
        row.kills++;
        if (full) row.fullMatrixKills++;
        detections.set(key, row);
      }
    }
    for (const t of new Set(r.coveredBy)) if (present.has(t)) bump(covers, t, at);
  }
  const rank = (counts: Map<string, number>) => [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || (covers.get(b) ?? 0) - (covers.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
  const scopesOf = (test: string) => [...where.get(test)!].sort().join(', ');

  const killers = rank(kills).map((test) => ({
    test,
    file: fileOf(test),
    kills: kills.get(test)!,
    covers: covers.get(test) ?? 0,
    reason: `killed ${plural(kills.get(test)!, 'mutant')} in ${scopesOf(test)}`,
  }));
  const covering: Picked[] = rank(new Map([...covers].filter(([t]) => !kills.has(t)))).map((test) => ({
    test,
    file: fileOf(test),
    covers: covers.get(test)!,
    reason: `covers ${plural(covers.get(test)!, 'mutant')} in ${scopesOf(test)}`,
  }));
  // Scope coverage also sees code without mutants. Retain incomplete collectors
  // as candidates: a missing observation is not evidence that they cannot reach it.
  for (const [file, ids] of scopes) {
    const rel = relative(root, file);
    for (const id of [...ids].sort()) {
      const at = `${rel}#${id}`;
      const observed = input.sourceCoverage?.[at]?.filter((t) => present.has(t));
      for (const test of observed ?? []) {
        if (!kills.has(test) && !covers.has(test)) covering.push({ test, file: fileOf(test), reason: `executed ${at}` });
      }
      for (const test of input.sourceCoverageIncomplete ?? []) {
        const module = fileOf(test);
        if (present.has(test) && input.deps[module]?.includes(rel) && !kills.has(test) && !covers.has(test) && !observed?.includes(test)) covering.push({ file: module, reason: `incomplete source coverage for ${at}` });
      }
      if (seen.has(`${file}#${id}`)) continue;
      if (observed?.length) continue;
      const loaders = loadersOf(rel, input.deps, input.testFiles);
      if (input.sourceCoverage && loaders.length === 0) {
        for (const file of Object.keys(input.testFiles).sort()) covering.push({ file, reason: `no source coverage for ${at}` });
      } else {
        for (const loader of loaders) covering.push({ file: loader, reason: `imports ${rel} (no snapshot data for ${id})` });
      }
    }
  }

  const changedTests: Picked[] = input.changed.filter((f) => f in input.testFiles || TEST_FILE.test(f)).map((file) => ({ file, reason: 'changed' }));
  const direct = new Set(changedTests.map((p) => p.file));
  for (const f of input.changed) {
    if (input.sources.has(f)) continue;
    for (const loader of loadersOf(f, input.deps, input.testFiles)) {
      if (!direct.has(loader)) changedTests.push({ file: loader, reason: `imports ${f}` });
    }
  }
  return { killers, covering, changedTests, detections: [...detections.keys()].sort().map(key => detections.get(key)!) };
}

/** Unique test files in rank order (for `vitest run $(mutator select-tests ...)`). */
export function selectionFiles(selection: Selection): string[] {
  const files = new Set<string>();
  for (const rows of [selection.killers, selection.detections, selection.covering, selection.changedTests]) {
    for (const row of rows) files.add(row.file);
  }
  return [...files];
}

/**
 * Select for the diff against `since` without running tests. Pass the same settings as runMutation.
 * A missing snapshot falls back to static imports. An incompatible one throws SnapshotError.
 * Scopes are taken whole, so an edit on a line without mutants still selects its function.
 */
export async function selectTestsSince(options: RunOptions & { since: string }): Promise<SelectionReport> {
  const root = realpathSync.native(options.root);
  const warm = await loadWarmSnapshot({ ...options, root });
  const report = (selection: Selection): SelectionReport => ({
    schemaVersion: 1, since: options.since, basis: warm ? 'snapshot' : 'static', files: selectionFiles(selection), ...selection,
  });
  if (!warm) {
    const { matches } = await selectAffectedTests({ root, since: options.since });
    return report({ killers: [], covering: matches.filter(m => m.reason !== 'changed'), changedTests: matches.filter(m => m.reason === 'changed'), detections: [] });
  }
  const { snapshot, files } = warm;
  const { lines, removed } = changesSince(root, options.since);
  const changed = [...new Set([...lines.keys(), ...removed])].sort();
  const scopedSources = new Set(files.map(file => relative(root, file)));
  const historical = Map.groupBy(snapshot.results, result => result.file);
  const scopes = new Map<string, Set<string>>();
  for (const rel of changed) {
    const file = join(root, rel);
    const current = scopedSources.has(rel) && lines.has(rel) ? extractScopes(file, readFileSync(file, 'utf8')) : [];
    const currentIds = new Set(current.map((s) => s.id));
    const previous = snapshot.scopes?.[rel];
    const previousIds = snapshot.scopes ? Object.keys(previous ?? {}) : (historical.get(file) ?? []).map(r => r.scopeId);
    const selected = new Set<string>();
    // A removed scope has no new-side mutant or line, but its old results still identify tests.
    const missing = previousIds.filter((id) => !currentIds.has(id));
    for (const id of missing) selected.add(id);
    // Importing or inspecting a removed binding can fail without ever executing its body.
    const bindings = new Set(current.flatMap((scope) => scope.declares ?? []));
    const lostBinding = Object.values(previous ?? {}).some((s) => s.declares?.some((name) => !bindings.has(name)));
    if (!current.length || lostBinding || (!snapshot.scopes && missing.length > 0)) scopedSources.delete(rel);
    const numbers = lines.get(rel);
    if (numbers !== undefined) {
      const historicalIds = new Set(historical.get(file)?.map(result => result.scopeId));
      for (const scope of current) {
        if (!historicalIds.has(scope.id) && previous?.[scope.id]?.hash === scope.hash) continue;
        if (numbers === null || numbers.some(line => scope.location.start.line <= line && line <= scope.location.end.line)) selected.add(scope.id);
      }
    }
    if (selected.size) scopes.set(file, selected);
  }
  const selection = selectTests({
    root,
    ...(options.shard && { shard: options.shard }),
    results: snapshot.results,
    tests: snapshot.tests,
    index: snapshot.index,
    scopes,
    changed,
    sources: scopedSources,
    testFiles: snapshot.testFiles,
    deps: snapshot.deps,
    ...(snapshot.sourceCoverage ? { sourceCoverage: snapshot.sourceCoverage, sourceCoverageIncomplete: snapshot.sourceCoverageIncomplete ?? [] } : {}),
  });
  // Test files deleted since the snapshot cannot run.
  const existing = new Set(selectionFiles(selection).filter(file => statSync(join(root, file), { throwIfNoEntry: false })?.isFile()));
  const exists = (p: { file: string }) => existing.has(p.file);
  return report({
    killers: selection.killers.filter(exists),
    covering: selection.covering.filter(exists),
    changedTests: selection.changedTests.filter(exists),
    detections: selection.detections.filter(exists),
  });
}
