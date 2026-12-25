// Planner: decides per mutant whether to reuse a cached result, skip, or run (and with which tests).
// Pure functions only; inputs are the contract types from types.ts.
import { killingTests } from './classify.ts';
import type {
  Mutant,
  MutantResult,
  MutantStatus,
  PlanEntry,
  PlanInput,
  RunSnapshot,
  TestInfo,
} from './types.ts';

const DEFAULT_TIMEOUT_FACTOR = 1.5;
const DEFAULT_TIMEOUT_MS = 5000;

export function toResult(
  mutant: Mutant,
  status: MutantStatus,
  killedBy: string[],
  coveredBy: string[],
  durationMs?: number,
): MutantResult {
  const r: MutantResult = {
    key: mutant.key,
    file: mutant.file,
    scopeId: mutant.scope.id,
    scopeHash: mutant.scope.hash,
    status,
    killedBy,
    coveredBy,
  };
  if (durationMs !== undefined) r.durationMs = durationMs;
  return r;
}

const scopeKey = (file: string, scopeId: string) => `${file}#${scopeId}`;

function validPrevious(
  previous: RunSnapshot | undefined,
  toolVersion: string,
  envHash: string,
): RunSnapshot | undefined {
  return previous && previous.toolVersion === toolVersion && previous.envHash === envHash
    ? previous
    : undefined;
}

/** Tests that are new, removed, or whose fingerprint changed. */
function changedTests(previous: RunSnapshot, tests: readonly TestInfo[]): Set<string> {
  const before = new Map(previous.tests.map((t) => [t.id, t.fingerprint]));
  const now = new Set(tests.map((t) => t.id));
  const changed = new Set<string>();
  for (const t of tests) if (before.get(t.id) !== t.fingerprint) changed.add(t.id);
  for (const id of before.keys()) if (!now.has(id)) changed.add(id);
  return changed;
}

/** Test -> changed scopes (hash changed or disappeared) it previously covered. */
function changedScopesByTest(previous: RunSnapshot, mutants: readonly Mutant[], impacted: ReadonlySet<string> | undefined): Map<string, Set<string>> {
  const current = new Map(mutants.map((m) => [scopeKey(m.file, m.scope.id), m.scope.hash]));
  const out = new Map<string, Set<string>>();
  for (const r of previous.results) {
    const sk = scopeKey(r.file, r.scopeId);
    if (current.get(sk) === r.scopeHash && !impacted?.has(sk)) continue;
    for (const t of r.coveredBy) out.set(t, (out.get(t) ?? new Set()).add(sk));
  }
  return out;
}

export function plan(input: PlanInput): PlanEntry[] {
  const { mutants, tests, coverage, staticKeys } = input;
  const previous = validPrevious(input.previous, input.toolVersion, input.envHash);
  const factor = input.options?.timeoutFactor ?? DEFAULT_TIMEOUT_FACTOR;
  const timeoutConst = input.options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const testById = new Map(tests.map((t) => [t.id, t]));
  const prevByKey = new Map(previous?.results.map((r) => [r.key, r]));
  const changed = previous ? changedTests(previous, tests) : new Set<string>();
  for (const t of input.affected?.tests ?? []) changed.add(t);
  const touched = previous ? changedScopesByTest(previous, mutants, input.affected?.scopes) : new Map<string, Set<string>>();
  const anyAffected = changed.size > 0 || touched.size > 0;
  // A test that ran changed code affects a mutant; with `related`, only when the
  // mutant's scope and the changed scope are connected (experimental call graph).
  const affects = (t: string, m: Mutant): boolean => {
    if (changed.has(t)) return true;
    const scopes = touched.get(t);
    if (!scopes) return false;
    if (!input.related) return true;
    const own = scopeKey(m.file, m.scope.id);
    for (const c of scopes) if (input.related(own, c)) return true;
    return false;
  };

  // test -> number of mutants it killed, per scope (for sibling-killer ordering)
  const killsByScope = new Map<string, Map<string, number>>();
  for (const r of previous?.results ?? []) {
    if (r.status !== 'Killed') continue;
    const sk = scopeKey(r.file, r.scopeId);
    const counts = killsByScope.get(sk) ?? new Map<string, number>();
    killsByScope.set(sk, counts);
    for (const t of killingTests(r)) counts.set(t, (counts.get(t) ?? 0) + 1);
  }

  // Every covering test is unaffected and none is new: running again would give the same
  // outcome for each test, not only the same verdict.
  const sameTests = (m: Mutant, prev: MutantResult, isStatic: boolean): boolean => {
    // A static mutant influences every test through module loading, so any affected test invalidates it.
    if (isStatic && anyAffected) return false;
    if (!prev.coveredBy.every((t) => !affects(t, m))) return false;
    if (prev.status === 'Timeout' || prev.status === 'RuntimeError') return true;
    const now = coverage?.get(m.key);
    if (coverage && prev.status === 'NoCoverage' && (now?.length ?? 0) > 0) return false;
    const before = new Set(prev.coveredBy);
    return !(now ?? []).some((t) => !before.has(t));
  };

  const canReuse = (m: Mutant, prev: MutantResult, isStatic: boolean): boolean => {
    if (prev.scopeHash !== m.scope.hash || prev.file !== m.file) return false;
    if (prev.status === 'Killed') return killingTests(prev).some((t) => testById.has(t) && !affects(t, m));
    // Re-checked every run: cheap, and the types it depends on may live in other files.
    if (prev.status === 'Ignored' || prev.status === 'Pending' || prev.status === 'CompileError') return false;
    return sameTests(m, prev, isStatic);
  };

  /** A reusable kill: still a full matrix only while its covering tests are all unaffected. */
  const reuse = (m: Mutant, prev: MutantResult, isStatic: boolean): PlanEntry | undefined => {
    if (prev.status !== 'Killed') return { kind: 'reuse', mutant: m, result: prev };
    const full = prev.matrix === true && !prev.attribution && sameTests(m, prev, isStatic);
    if (input.killMatrix && !full) return undefined;
    if (full || !prev.matrix) return { kind: 'reuse', mutant: m, result: prev };
    const { matrix: _stale, ...result } = prev;
    return { kind: 'reuse', mutant: m, result };
  };

  const selectTests = (m: Mutant, prev: MutantResult | undefined, isStatic: boolean): string[] => {
    // A static mutant also keeps the tests that reached it while running (code a beforeAll hook
    // of one file and a test of another both call): either may be the one that kills it.
    if (isStatic) return [...new Set([...(input.staticTests?.get(m.key) ?? tests.map((t) => t.id)), ...(coverage?.get(m.key) ?? [])])];
    if (coverage) return [...new Set(coverage.get(m.key) ?? [])];
    if (previous) return prev ? prev.coveredBy.filter((t) => testById.has(t)) : [];
    return tests.map((t) => t.id);
  };

  const order = (m: Mutant, prev: MutantResult | undefined, selected: string[]): string[] => {
    if (selected.length < 2) return selected;

    const own = prev ? killingTests(prev) : [];
    const killers = own.length ? new Map(own.map((t, i) => [t, i])) : undefined;
    const siblings = killsByScope.get(scopeKey(m.file, m.scope.id));
    // Compute each rank once. Only non-killers tie on the last position,
    // so the sibling count never changes the order of this mutant's killers.
    const ranked = selected.map((id) => ({
      id,
      killerIndex: killers?.get(id) ?? own.length,
      siblingKills: siblings?.get(id) ?? 0,
      duration: testById.get(id)?.durationMs ?? Infinity,
    }));
    ranked.sort((a, b) => {
      if (a.killerIndex !== b.killerIndex) return a.killerIndex - b.killerIndex;
      if (a.siblingKills !== b.siblingKills) return b.siblingKills - a.siblingKills;
      if (a.duration !== b.duration) return a.duration < b.duration ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return ranked.map((t) => t.id);
  };

  return mutants.map((m): PlanEntry => {
    if (m.ignored !== undefined) return { kind: 'ignored', mutant: m, reason: m.ignored };
    const isStatic = staticKeys.has(m.key);
    const prev = prevByKey.get(m.key);
    const reused = prev && canReuse(m, prev, isStatic) ? reuse(m, prev, isStatic) : undefined;
    if (reused) return reused;
    let selected = selectTests(m, prev, isStatic);
    if (selected.length === 0) return { kind: 'noCoverage', mutant: m };
    if (m.weak && !isStatic && input.infection) {
      const { infected, observed } = input.infection;
      const infecting = new Set(infected.get(m.key) ?? []);
      selected = selected.filter((t) => !observed.has(t) || infecting.has(t));
      if (selected.length === 0) return { kind: 'notInfected', mutant: m };
    }
    const ordered = order(m, prev, selected);
    const total = ordered.reduce((sum, t) => sum + (testById.get(t)?.durationMs ?? 0), 0);
    return {
      kind: 'run',
      mutant: m,
      tests: ordered,
      isStatic,
      timeoutMs: Math.round(total * factor) + timeoutConst,
    };
  });
}

/**
 * Full current coverage = previous coverage (for unchanged mutants, minus re-measured tests)
 * ∪ freshly recollected coverage. The caller is responsible for validating `previous`
 * (tool/env) and for dropping tests that no longer exist.
 */
export function mergeCoverage(
  previous: RunSnapshot | undefined,
  recollected: ReadonlyMap<string, readonly string[]>,
  recollectedTests: readonly string[],
  mutants: readonly Mutant[],
): Map<string, string[]> {
  const remeasured = new Set(recollectedTests);
  const prevByKey = new Map(previous?.results.map((r) => [r.key, r]));
  const out = new Map<string, string[]>();
  for (const m of mutants) {
    if (m.ignored !== undefined) continue;
    const prev = prevByKey.get(m.key);
    const kept =
      prev && prev.scopeHash === m.scope.hash && prev.file === m.file
        ? prev.coveredBy.filter((t) => !remeasured.has(t))
        : [];
    out.set(m.key, [...new Set([...kept, ...(recollected.get(m.key) ?? [])])]);
  }
  return out;
}
