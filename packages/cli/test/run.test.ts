import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { formatMutationTestingJson } from '../src/mte-report.ts';
import { runMutation } from '../src/run.ts';
import { fixtureGit as git } from './fixture-git.ts';

const fixture = fileURLToPath(new URL('../../vitest/test/fixtures/basic', import.meta.url));
// Inside the workspace so the fixture resolves `vitest` from the root node_modules.
const tmpRoot = fileURLToPath(new URL('../../../.tmp', import.meta.url));

describe('runMutation', { timeout: 60_000 }, () => {
  let root: string;
  beforeEach(() => {
    mkdirSync(tmpRoot, { recursive: true });
    root = join(tmpRoot, `run-${process.pid}-${Math.random().toString(36).slice(2)}`);
    cpSync(fixture, root, { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const byStatus = (report: Awaited<ReturnType<typeof runMutation>>) => {
    const out: Record<string, string[]> = {};
    for (const r of report.entries) (out[r.status] ??= []).push(`${r.mutant.original} -> ${r.mutant.replacement}`);
    return out;
  };

  test('tests that run but reach no mutant flag the setup', async () => {
    rmSync(join(root, 'test'), { recursive: true, force: true });
    mkdirSync(join(root, 'test'));
    writeFileSync(join(root, 'test/other.test.ts'), "import { expect, test } from 'vitest';\ntest('other', () => { expect(1).toBe(1); });\n");
    const report = await runMutation({ root, typecheck: false });
    expect(report.noCoverage).toBe(true);
    // Also from the cache, and after re-collecting a changed test file, where every mutant gets an
    // (empty) coverage entry.
    expect((await runMutation({ root, typecheck: false })).noCoverage).toBe(true);
    writeFileSync(join(root, 'test/other.test.ts'), "import { expect, test } from 'vitest';\ntest('other', () => { expect(2).toBe(2); });\n");
    const recollected = await runMutation({ root, typecheck: false });
    expect(recollected.dryRunFiles).toEqual(['test/other.test.ts']);
    expect(recollected.noCoverage).toBe(true);
  });

  test('coverage only inside tests, or only while modules load, counts as reaching mutants', async () => {
    const only = (files: Record<string, string>) => {
      rmSync(join(root, 'src'), { recursive: true, force: true });
      rmSync(join(root, 'test'), { recursive: true, force: true });
      for (const [file, content] of Object.entries(files)) {
        mkdirSync(join(root, file, '..'), { recursive: true });
        writeFileSync(join(root, file), content);
      }
    };
    only({
      'src/f.ts': 'export function f(x: number): number {\n  return x + 1;\n}\n',
      'test/f.test.ts': "import { expect, test } from 'vitest';\nimport { f } from '../src/f.ts';\ntest('f', () => { expect(f(1)).toBe(2); });\n",
    });
    expect((await runMutation({ root, typecheck: false, snapshotPath: join(root, '.mutator/a.json') })).noCoverage).toBeUndefined();
    only({
      'src/c.ts': 'export const limit = 2 * 3;\n',
      'test/c.test.ts': "import { test } from 'vitest';\nimport '../src/c.ts';\ntest('loads', () => {});\n",
    });
    const loaded = await runMutation({ root, typecheck: false, snapshotPath: join(root, '.mutator/b.json') });
    expect(loaded.entries.length).toBeGreaterThan(0);
    expect(loaded.noCoverage).toBeUndefined();
  });

  test('no mutant to reach (include matches nothing) is not this warning', async () => {
    expect((await runMutation({ root, typecheck: false, include: ['nothing/**'] })).noCoverage).toBeUndefined();
  });

  test('reached mutants left pending (time budget) are coverage: no setup warning', async () => {
    // No weak mutation either: every reached mutant waits for a run, so only unreached ones get a verdict.
    const report = await runMutation({ root, typecheck: false, timeBudget: 0, weakMutation: false });
    expect(report.entries.some((e) => e.status === 'Pending')).toBe(true);
    expect(report.noCoverage).toBeUndefined();
  });

  test('a project without tests is not a setup problem of that kind', async () => {
    rmSync(join(root, 'test'), { recursive: true, force: true });
    const report = await runMutation({ root, typecheck: false });
    expect(report.noCoverage).toBeUndefined();
  });

  test('full run classifies every mutant', async () => {
    const report = await runMutation({ root });
    const statuses = byStatus(report);
    expect(statuses.Killed).toContain('a + b -> a - b');
    expect(statuses.Killed).toContain('10 * 2 -> 10 / 2');
    expect(statuses.Survived).toContain('age >= 18 -> age > 18');
    expect(statuses.NoCoverage).toContain('x * 3 -> x / 3');
    expect(report.executed).toBe(report.entries.filter((e) => e.source === 'run').length);
    expect(report.score).toBeGreaterThan(0);
    // Nothing ran out of time, so nothing was re-run.
    expect(report.timeoutRetries).toBeUndefined();
    expect(report.runtimeErrorRetries).toBeUndefined();
    // Tests reach the code: no setup warning.
    expect(report.noCoverage).toBeUndefined();
  });

  test.each(['unchanged', 'source', 'test', 'kill-matrix'])('resuming interrupted execution (%s)', async (change) => {
    const options = { root, concurrency: 1, typecheck: false, killMatrix: false };
    const interruptAfter = (count: number) => (line: string) => {
      if (line.startsWith(`[${count}/`)) throw new Error('interrupted');
    };
    await expect(runMutation({ ...options, log: interruptAfter(1) })).rejects.toThrow('interrupted');
    if (change === 'source' || change === 'test') {
      const path = join(root, change === 'source' ? 'src/math.ts' : 'test/math.test.ts');
      writeFileSync(path, readFileSync(path, 'utf8') + '\n// changed input\n');
    } else if (change === 'kill-matrix') {
      options.killMatrix = true;
    } else {
      // A second interruption retains both the restored verdict and the new one.
      await expect(runMutation({ ...options, log: interruptAfter(2) })).rejects.toThrow('interrupted');
    }
    const resumed = await runMutation(options);
    const cold = await runMutation({ ...options, snapshotPath: join(root, '.mutator/control.json') });
    const restored = change === 'unchanged' ? 2 : 0;
    expect(byStatus(resumed)).toEqual(byStatus(cold));
    expect(resumed.executed).toBe(cold.executed - restored);
    expect(resumed.entries.filter((entry) => entry.source === 'reuse')).toHaveLength(restored);
    expect((await runMutation(options)).executed).toBe(0);
  });

  test('parallel execution gives the same verdicts as sequential', async () => {
    const sequential = await runMutation({ root, concurrency: 1, snapshotPath: join(root, '.mutator/seq.json') });
    const parallel = await runMutation({ root, concurrency: 3, snapshotPath: join(root, '.mutator/par.json') });
    expect(parallel.executed).toBe(sequential.executed);
    expect(byStatus(parallel)).toEqual(byStatus(sequential));
  });

  test('Vitest receives the full budget for the baseline and a share for each mutation session', async () => {
    writeFileSync(join(root, 'vitest.config.ts'), "export default { test: { maxWorkers: 8, globalSetup: './workers.ts' } };");
    writeFileSync(join(root, 'workers.ts'), [
      "import { appendFileSync } from 'node:fs';",
      "export default function setup(project) { appendFileSync(new URL('./workers.log', import.meta.url), project.config.maxWorkers + '\\n'); }",
    ].join('\n'));
    const report = await runMutation({ root, typecheck: false, concurrency: 2, maxWorkers: 3 });
    expect(report.executed).toBeGreaterThan(1);
    const limits = readFileSync(join(root, 'workers.log'), 'utf8').trim().split('\n').map(Number);
    expect(limits[0]).toBe(3);
    expect(new Set(limits.slice(1))).toEqual(new Set([1, 2]));
  });

  test('weak mutation: a covered mutant no test infects is Survived without running', async () => {
    const report = await runMutation({ root, concurrency: 1 });
    const boundary = report.entries.find((e) => e.mutant.original === 'age >= 18' && e.mutant.replacement === 'age > 18')!;
    expect(boundary).toMatchObject({ status: 'Survived', source: 'static' });
    expect(boundary.coveredBy.length).toBeGreaterThan(0);
    const flipped = report.entries.find((e) => e.mutant.original === 'age >= 18' && e.mutant.replacement === 'age < 18')!;
    expect(flipped).toMatchObject({ status: 'Killed', source: 'run' });
  });

  test('accepted survivors are Ignored with their reason, without touching the cache', async () => {
    const first = await runMutation({ root });
    const survivor = first.entries.find((e) => e.status === 'Survived')!;
    const accepted = await runMutation({ root, accepted: new Map([[survivor.mutant.key, 'equivalent'], ['gone', 'old']]) });
    const entry = accepted.entries.find((e) => e.mutant.key === survivor.mutant.key)!;
    expect([entry.status, entry.accepted]).toEqual(['Ignored', 'equivalent']);
    expect(accepted.score).toBeGreaterThan(first.score);
    expect(accepted.acceptance).toEqual({ killed: [], stale: ['gone'], compileError: [] });
    const again = await runMutation({ root });
    expect(again.executed).toBe(0);
    expect(again.entries.find((e) => e.mutant.key === survivor.mutant.key)!.status).toBe('Survived');
    expect(again.acceptance).toBeUndefined();
  });

  test('a run of some files leaves the accepted mutants of the other files unjudged', async () => {
    writeFileSync(join(root, 'src/other.ts'), 'export function inc(x: number): number {\n  return x + 1;\n}\n');
    const full = await runMutation({ root, typecheck: false });
    const inMath = full.entries.find((e) => e.mutant.file.endsWith('math.ts'))!.mutant.key;
    const accepted = new Map([[inMath, 'equivalent'], ['gone', 'old'], ['removed', 'old']]);
    const acceptedFiles = new Map([[inMath, 'src/math.ts'], ['gone', 'src/other.ts'], ['removed', 'src/removed.ts']]);
    // The mutant in math.ts still exists; only an entry of a file in the run, or of a deleted file, is stale.
    const narrowed = await runMutation({ root, typecheck: false, include: ['src/other.ts'], accepted, acceptedFiles });
    expect(narrowed.entries.every((e) => e.mutant.file.endsWith('other.ts'))).toBe(true);
    expect(narrowed.acceptance).toEqual({ killed: [], stale: ['gone', 'removed'], compileError: [] });
    const all = await runMutation({ root, typecheck: false, accepted, acceptedFiles });
    expect(all.acceptance?.stale).toEqual(['gone', 'removed']);
  });

  test('--only runs and reports just the given mutants', async () => {
    const first = await runMutation({ root });
    const boundary = first.entries.find((e) => `${e.mutant.original} -> ${e.mutant.replacement}` === 'age >= 18 -> age > 18')!;
    expect(boundary.status).toBe('Survived');
    const testFile = join(root, 'test', readdirSync(join(root, 'test'))[0]!);
    writeFileSync(testFile, `${readFileSync(testFile, 'utf8')}\ntest('boundary', () => {\n  expect(isAdult(18)).toBe(true);\n});\n`);
    const only = await runMutation({ root, only: new Set([boundary.mutant.key, 'unknown']) });
    expect(only.entries.filter((e) => e.focus).map((e) => [e.mutant.key, e.status])).toEqual([[boundary.mutant.key, 'Killed']]);
    expect(only.executed).toBe(1);
    expect(only.selection).toBe('only');
    expect(only.unknownKeys).toEqual(['unknown']);
  });

  test('second run reuses everything from the snapshot', async () => {
    const first = await runMutation({ root });
    const second = await runMutation({ root });
    expect(second.executed).toBe(0);
    expect(byStatus(second)).toEqual(byStatus(first));
  });

  test('editing one function only re-runs mutants of that function', async () => {
    await runMutation({ root });
    const file = join(root, 'src/math.ts');
    writeFileSync(file, readFileSync(file, 'utf8').replace('return age >= 18;', 'return age >= 21;'));
    const report = await runMutation({ root });
    const ran = report.entries.filter((e) => e.source === 'run').map((e) => e.mutant.scope.id);
    expect(ran.length).toBeGreaterThan(0);
    expect(new Set(ran)).toEqual(new Set(['isAdult']));
  });

  test('--since restricts execution to mutants inside the diff', async () => {
    const file = join(root, 'src/math.ts');
    writeFileSync(file, readFileSync(file, 'utf8').replace('return a + b;', 'return b + a;'));
    const report = await runMutation({ root, since: 'HEAD' });
    const ran = report.entries.filter((e) => e.source === 'run').map((e) => e.mutant.original);
    expect(ran.length).toBeGreaterThan(0);
    expect(ran.every((o) => o.includes('b + a') || o === 'b + a')).toBe(true);
    expect(report.entries.some((e) => e.source === 'skipped')).toBe(true);
    // The score covers the changed code only: the untested `unused` function (NoCoverage) is outside the diff.
    expect(report.scope).toBe('diff');
    const inDiff = report.entries.filter((e) => e.source === 'run');
    const detected = inDiff.filter((e) => e.status === 'Killed' || e.status === 'Timeout').length;
    expect(report.score).toBeCloseTo(detected / inDiff.length);
    const json = formatMutationTestingJson(report, root);
    const reported = json.files['src/math.ts']!.mutants.filter((m) => m.status !== 'Pending');
    expect(reported.map((m) => m.id)).toEqual(report.entries.filter((e) => e.focus === 'diff' && e.status !== 'Pending').map((e) => e.mutant.key));
  });

  test('a test-only change re-runs the mutants it covers', async () => {
    await runMutation({ root });
    const testFile = join(root, 'test/math.test.ts');
    writeFileSync(testFile, readFileSync(testFile, 'utf8').replace('expect(isAdult(3)).toBe(false);', 'expect(isAdult(3)).toBe(false);\n    expect(isAdult(18)).toBe(true);'));
    const report = await runMutation({ root });
    const boundary = report.entries.find((e) => e.mutant.original === 'age >= 18' && e.mutant.replacement === 'age > 18')!;
    expect(boundary.source).toBe('run');
    expect(boundary.status).toBe('Killed');
  });
});
