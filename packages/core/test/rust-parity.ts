// Run the same fixtures through both implementations with `just rust-parity`.
// JSON and materializing the call graph are confined to this test bridge.
import { deepStrictEqual, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as ts from '../src/plan.ts';
import * as diff from '../src/diff.ts';
import type { PlanEntry, PlanInput } from '../src/types.ts';

const enabled = process.env.MUTATOR_RUST_CHECK === '1';
const binary = enabled ? buildPlanner() : undefined;

function buildPlanner(): string {
  const output = execFileSync('cargo', [
    'build', '--locked', '-p', 'mutator-core', '--example', 'planner', '--message-format=json-render-diagnostics',
  ], { encoding: 'utf8' });
  for (const line of output.trim().split('\n')) {
    const artifact = JSON.parse(line);
    if (artifact.reason === 'compiler-artifact' && artifact.target.name === 'planner' && artifact.executable) {
      return artifact.executable;
    }
  }
  throw new Error('Cargo did not report a planner executable');
}

function rust(request: unknown): unknown {
  const input = JSON.stringify(request, (_, v: unknown) => {
    if (v instanceof Set) return [...v];
    if (v instanceof Map) return Object.fromEntries(v);
    return v;
  });
  ok(binary);
  return JSON.parse(execFileSync(binary, { input, encoding: 'utf8' }));
}

function relations({ mutants, previous, related }: PlanInput) {
  if (!related) return undefined;
  const current = new Set(mutants.map((m) => `${m.file}#${m.scope.id}`));
  const old = new Set(previous?.results.map((r) => `${r.file}#${r.scopeId}`));
  return new Map([...current].map((a) => [a, [...old].filter((b) => related(a, b))]));
}

type Decision =
  | { kind: 'reuse'; previousIndex: number; dropMatrix: boolean }
  | { kind: 'run'; tests: string[]; isStatic: boolean; timeoutMs: number }
  | { kind: 'ignored'; reason: string }
  | { kind: 'noCoverage' }
  | { kind: 'notInfected' };

export const plan: typeof ts.plan = enabled ? (input) => {
  const decisions = rust({ op: 'plan', input, related: relations(input) }) as Decision[];
  const actual = decisions.map((d, i): PlanEntry => {
    const mutant = input.mutants[i]!;
    if (d.kind !== 'reuse') return { mutant, ...d };
    const previous = input.previous?.results[d.previousIndex];
    ok(previous);
    const result = { ...previous };
    if (d.dropMatrix) delete result.matrix;
    return { kind: 'reuse', mutant, result };
  });
  deepStrictEqual(actual, ts.plan(input));
  return actual;
} : ts.plan;

export const mergeCoverage: typeof ts.mergeCoverage = enabled ? (previous, recollected, recollectedTests, mutants) => {
  const rows = rust({ op: 'mergeCoverage', previous, recollected, recollectedTests, mutants }) as [string, string[]][];
  deepStrictEqual(rows, [...ts.mergeCoverage(previous, recollected, recollectedTests, mutants)]);
  return new Map(rows);
} : ts.mergeCoverage;

function compare<T>(request: unknown, expected: T): T {
  const actual = rust(request);
  deepStrictEqual(actual, expected);
  return actual as T;
}

export const parseUnifiedDiff: typeof diff.parseUnifiedDiff = enabled
  ? (text) => compare({ op: 'parse', text }, diff.parseUnifiedDiff(text))
  : diff.parseUnifiedDiff;
export const changedLines: typeof diff.changedLines = enabled
  ? (file) => compare({ op: 'lines', file }, diff.changedLines(file))
  : diff.changedLines;
export const lineRanges: typeof diff.lineRanges = enabled
  ? (source, lines) => compare({ op: 'ranges', source, lines }, diff.lineRanges(source, lines))
  : diff.lineRanges;
export const selectMutants: typeof diff.selectMutants = enabled ? (mutants, changed, mode) => {
  const indices = rust({ op: 'select', mutants, changed, mode }) as number[];
  const actual = indices.map((i) => mutants[i]!);
  deepStrictEqual(actual, diff.selectMutants(mutants, changed, mode));
  return actual;
} : diff.selectMutants;
