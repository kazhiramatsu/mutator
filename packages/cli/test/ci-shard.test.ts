import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { ownsMutant, parseShard } from '../src/ci-shard.ts';
import { runMutation } from '../src/run.ts';
import { snapshotFiles } from '../src/snapshot-store.ts';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

describe('CI shard assignment', () => {
  test('parses one-based INDEX/COUNT and rejects invalid or unsafe integers', () => {
    expect(parseShard('2/4')).toEqual({ index: 2, total: 4 });
    for (const value of ['0/4', '5/4', '1/0', '1.5/4', '1', '1/2/3', '-1/4', '1/Infinity', '1/9007199254740992']) {
      expect(() => parseShard(value), value).toThrow('shard');
    }
  });

  test('every key belongs to exactly one shard, independently of input order', () => {
    const keys = Array.from({ length: 1000 }, (_, i) => `mutant-${i}`);
    const parts = Array.from({ length: 7 }, (_, i) => keys.filter((key) => ownsMutant(key, { index: i + 1, total: 7 })));
    expect(parts.flat().sort()).toEqual([...keys].sort());
    expect(new Set(parts.flat()).size).toBe(keys.length);
    expect(parts.every((part) => part.length > 100)).toBe(true);
    expect([...keys].reverse().filter((key) => ownsMutant(key, { index: 2, total: 7 })).reverse()).toEqual(parts[1]);
  });

  test('snapshots for different shards and counts are separate from a full run', () => {
    const paths = [undefined, { index: 1, total: 2 }, { index: 2, total: 2 }, { index: 1, total: 3 }]
      .map((shard) => snapshotFiles('/project', { root: '/project', ...(shard ? { shard } : {}) }));
    expect(new Set(paths.flat()).size).toBe(paths.flat().length);
  });
});

test('shards partition a full run, retain their own caches, and compose with sampling', { timeout: 120_000 }, async () => {
  const tmp = join(import.meta.dirname, '../../../.tmp');
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(join(tmp, 'ci-shard-'));
  roots.push(root);
  cpSync(join(import.meta.dirname, 'fixtures/multi'), root, { recursive: true });
  const base = { root, concurrency: 1, typecheck: false, weakMutation: false } as const;
  const messages: string[] = [];
  const full = await runMutation({ ...base, log: (message) => messages.push(message) });
  expect(full.estimate?.mutants).toBe(full.executed);
  expect(messages.some((message) => message.startsWith('estimated mutant execution:'))).toBe(true);
  const fullSnapshot = readFileSync(join(root, '.mutator/snapshot.json'), 'utf8');
  const parts = [];
  for (let index = 1; index <= 3; index++) {
    const shard = { index, total: 3 };
    const report = await runMutation({ ...base, shard });
    expect(report.shard).toEqual(shard);
    expect(report.entries.length).toBeGreaterThan(0);
    expect(report.entries.every((e) => ownsMutant(e.mutant.key, shard))).toBe(true);
    expect(report.notRun).toEqual({ sampled: 0, budget: 0 });
    expect(existsSync(snapshotFiles(root, { ...base, shard })[0]!)).toBe(true);
    const warm = await runMutation({ ...base, shard });
    expect(warm.executed).toBe(0);
    expect(warm.dryRunFiles).toEqual([]);
    const accepted = new Map(full.entries.filter((entry) => entry.status === 'Survived').map((entry) => [entry.mutant.key, 'equivalent']));
    const reviewed = await runMutation({ ...base, shard, accepted });
    expect(reviewed.acceptance?.stale ?? []).toEqual([]);
    parts.push(report);
  }
  const statuses = (entries: typeof full.entries) => Object.fromEntries(entries.map((e) => [e.mutant.key, e.status]));
  expect(statuses(parts.flatMap((p) => p.entries))).toEqual(statuses(full.entries));
  expect(parts.reduce((n, p) => n + p.entries.length, 0)).toBe(full.entries.length);
  expect(readFileSync(join(root, '.mutator/snapshot.json'), 'utf8')).toBe(fullSnapshot);

  const total = full.entries.length + 1;
  const empty = Array.from({ length: total }, (_, i) => ({ index: i + 1, total }))
    .find((shard) => full.entries.every((entry) => !ownsMutant(entry.mutant.key, shard)))!;
  const otherKey = full.entries[0]!.mutant.key;
  const emptyReport = await runMutation({ ...base, shard: empty, only: new Set([otherKey]) });
  expect(emptyReport.entries).toEqual([]);
  expect(emptyReport.executed).toBe(0);
  expect(emptyReport.unknownKeys).toBeUndefined();
  expect(emptyReport.noCoverage).toBeUndefined();

  const sampled = await runMutation({ ...base, mutantsPerLine: 1, snapshotPath: join(root, '.mutator/sampled.json') });
  const sampledParts = [];
  for (let index = 1; index <= 3; index++) {
    sampledParts.push(await runMutation({ ...base, mutantsPerLine: 1, shard: { index, total: 3 }, snapshotPath: join(root, `.mutator/sampled-${index}.json`) }));
  }
  expect(statuses(sampledParts.flatMap((p) => p.entries))).toEqual(statuses(sampled.entries));
});

/** A project of two test files (one without `flagTest`) over one source; `source(x)` writes the source with `x` as what `pick` returns without the flag. */
function flagProject({ flagTest = true } = {}) {
  const tmp = join(import.meta.dirname, '../../../.tmp');
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(join(tmp, 'ci-shard-flag-'));
  roots.push(root);
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  const source = (otherwise: string) => writeFileSync(join(root, 'src/a.ts'), `export function pass(v: number): number {
  return v + 1;
}
export function pick(flag: boolean, v: number): number {
  if (flag) {
    return v * 2;
  }
  return ${otherwise};
}
`);
  source('0');
  writeFileSync(join(root, 'vitest.config.ts'), "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['test/**/*.test.ts'] } });\n");
  if (flagTest) writeFileSync(join(root, 'test/flag.test.ts'), "import { expect, test } from 'vitest';\nimport { pick } from '../src/a.ts';\ntest('flag', () => { expect(pick(true, 3)).toBe(6); });\n");
  writeFileSync(join(root, 'test/otherwise.test.ts'), "import { expect, test } from 'vitest';\nimport { pass, pick } from '../src/a.ts';\ntest('otherwise', () => { expect([0, 6]).toContain(pick(false, pass(5))); });\n");
  return { root, source };
}

test.each([
  ['only other shards mutate', [], true],
  // Then `v * 2` is the only mutant of `pick`: no test reaches it, or only one that does not kill the mutant below.
  ['has no mutant', ['BlockStatement', 'ConditionalExpression', 'FnValue'], false],
  ['has no mutant, in a function where another test reaches one', ['BlockStatement', 'ConditionalExpression', 'FnValue'], true],
])('a cached shard re-runs a mutant when its tests also run changed code that %s', { timeout: 120_000 }, async (_, excludedMutators, flagTest) => {
  const { root, source } = flagProject({ flagTest });
  const base = { root, concurrency: 1, typecheck: false, excludedMutators } as const;
  const full = await runMutation({ ...base, snapshotPath: join(root, '.mutator/full.json') });
  const key = (original: string, replacement: string) => full.entries.find(({ mutant: m }) => m.original === original && m.replacement === replacement)!.mutant.key;
  const survivor = key('v + 1', 'v - 1');
  const inPick = key('v * 2', 'v / 2');
  // A shard that has a mutant of `pick`, but none that otherwise.test.ts reaches.
  const others = full.entries.filter((e) => e.mutant.scope.id === 'pick' && e.coveredBy.includes('test/otherwise.test.ts#otherwise')).map((e) => e.mutant.key);
  expect(others.length > 0).toBe(excludedMutators.length === 0);
  const shards = Array.from({ length: 200 }, (_, n) => Array.from({ length: n + 2 }, (_, i) => ({ index: i + 1, total: n + 2 }))).flat();
  const shard = shards.find((s) => ownsMutant(survivor, s) && ownsMutant(inPick, s) === (excludedMutators.length === 0) && !others.some((k) => ownsMutant(k, s)))!;
  const entry = async () => (await runMutation({ ...base, shard })).entries.find((e) => e.mutant.key === survivor)!;
  expect(await entry()).toMatchObject({ status: 'Survived', source: 'run' });
  source('v');
  expect(await entry()).toMatchObject({ status: 'Killed', source: 'run', killedBy: ['test/otherwise.test.ts#otherwise'] });
  // The same when another job has collected the coverage after the edit.
  source('0');
  expect(await entry()).toMatchObject({ status: 'Survived', source: 'run' });
  source('v');
  await runMutation({ ...base, dryRunOnly: true });
  expect(await entry()).toMatchObject({ status: 'Killed', source: 'run' });
});

test('shards start from the snapshot of a --dry-run-only run: no dry run, the same verdicts', { timeout: 120_000 }, async () => {
  const { root, source } = flagProject();
  // `s === undefined -> false` makes no difference to the test (weak mutation decides it), and does not compile.
  writeFileSync(join(root, 'src/b.ts'), "export function sum(a: number, b: number): number {\n  return a + b;\n}\nexport function len(s: string | undefined): number {\n  if (s === undefined) {\n    return 0;\n  }\n  return s.length;\n}\n");
  writeFileSync(join(root, 'test/sum.test.ts'), "import { expect, test } from 'vitest';\nimport { len, sum } from '../src/b.ts';\ntest('sum', () => { expect(sum(1, 2)).toBe(3); expect(len('x')).toBe(1); });\n");
  writeFileSync(join(root, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "module": "nodenext", "allowImportingTsExtensions": true, "noEmit": true, "types": [] }, "include": ["src"] }');
  const base = { root, concurrency: 1 } as const;
  const messages: string[] = [];
  const run = (options: Partial<Parameters<typeof runMutation>[0]> = {}) => { messages.length = 0; return runMutation({ ...base, ...options, log: (message) => messages.push(message) }); };
  const statuses = (reports: Awaited<ReturnType<typeof run>>[]) => Object.fromEntries(reports.flatMap((r) => r.entries).map((e) => [e.mutant.key, `${e.status} ${e.reason ?? ''}`]).sort());
  const shards = (options = {}) => [1, 2].reduce(async (done, index) => [...await done, await run({ ...options, shard: { index, total: 2 } })], Promise.resolve<Awaited<ReturnType<typeof run>>[]>([]));

  const prepared = await run({ dryRunOnly: true });
  expect(prepared.executed).toBe(0);
  expect(prepared.dryRunFiles).toHaveLength(3);
  expect(new Set(prepared.entries.map((e) => e.status))).toContain('Pending');
  expect(new Set(prepared.entries.map((e) => e.status))).not.toContain('Killed');
  expect(messages.join('\n')).toMatch(/\d+ mutants, \d+ to run.*left to later runs \(--dry-run-only\)/);
  const typechecks = () => messages.filter((m) => m.startsWith('typecheck'));
  expect(typechecks()).toEqual([]);

  const parts = await shards();
  expect(parts.map((p) => p.dryRunFiles)).toEqual([[], []]);
  expect(parts.every((p) => p.executed > 0)).toBe(true);
  const cold = statuses([await run({ snapshotPath: join(root, '.mutator/cold.json') })]);
  expect(typechecks()).toHaveLength(1);
  expect(statuses(parts)).toEqual(cold);

  // It keeps the type verdicts of the runs before it.
  expect(statuses([await run()])).toEqual(cold);
  await run({ dryRunOnly: true });
  await run();
  expect(typechecks()).toEqual([]);

  // After an edit, a shard takes the coverage from the new unsharded snapshot, and keeps its own verdicts that still hold.
  source('v');
  expect((await run({ dryRunOnly: true })).dryRunFiles).toEqual(['test/flag.test.ts', 'test/otherwise.test.ts']);
  const edited = await shards();
  expect(edited.map((p) => p.dryRunFiles)).toEqual([[], []]);
  // (static: decided by the type check)
  const sources = edited.flatMap((p) => p.entries).filter((e) => e.source !== 'static').map((e) => [e.mutant.file.endsWith('b.ts') ? 'b.ts' : 'a.ts', e.source].join(' '));
  expect([...new Set(sources)].sort()).toEqual(['a.ts run', 'b.ts reuse']);
  expect(statuses(edited)).toEqual(statuses([await run({ snapshotPath: join(root, '.mutator/cold-edited.json') })]));
});
