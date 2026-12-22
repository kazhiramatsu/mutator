import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyRun, type MutantResult } from '@mizchi/mutator-core';
import { Ajv } from 'ajv';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as mutator from '../src/index.ts';
import { analyzeKillMatrix } from '../src/kill-matrix.ts';
import { runSharded } from '../src/shard.ts';
import { sinceFocus } from '../src/since.ts';
import { runMutation } from '../src/run.ts';
import { type Picked, type SelectionInput, selectTests, selectTestsSince, selectionFiles } from '../src/select-tests.ts';
import { fixtureGit } from './fixture-git.ts';

const root = '/p';
let n = 0;
const result = (file: string, scopeId: string, status: MutantResult['status'], killedBy: string[], coveredBy: string[]): MutantResult => ({
  key: `k${n++}`,
  file: `${root}/${file}`,
  scopeId,
  scopeHash: 'old',
  status,
  killedBy,
  coveredBy,
});

const A1 = 'test/a.test.ts#double';
const A2 = 'test/a.test.ts#combo';
const B1 = 'test/b.test.ts#greet';
const C1 = 'test/c.test.ts#other';

const base = (over: Partial<SelectionInput> = {}): SelectionInput => ({
  root,
  results: [
    result('src/a.ts', 'double', 'Killed', [A1], [A1, A2]),
    result('src/a.ts', 'double', 'Killed', [A1], [A1, A2]),
    result('src/a.ts', 'double', 'Killed', [A2], [A1, A2]),
    result('src/a.ts', 'double', 'Survived', [], [A1, A2, B1]),
    result('src/a.ts', 'isPositive', 'Killed', [C1], [C1]),
    result('src/b.ts', 'greet', 'Killed', [B1], [B1]),
  ],
  tests: [A1, A2, B1, C1].map((id) => ({ id })),
  scopes: new Map([[`${root}/src/a.ts`, new Set(['double'])]]),
  changed: ['src/a.ts'],
  sources: new Set(['src/a.ts', 'src/b.ts', 'src/new.ts']),
  testFiles: { 'test/a.test.ts': 'h', 'test/b.test.ts': 'h', 'test/c.test.ts': 'h' },
  deps: { 'test/a.test.ts': ['src/a.ts', 'test/helper.ts'], 'test/b.test.ts': ['src/b.ts'], 'test/c.test.ts': ['src/a.ts'] },
  ...over,
});

describe('selectTests', () => {
  test('credits a failing test but not another module that failed to load in the same run', () => {
    const verdict = classifyRun({
      selected: new Set([A1]), tests: [{ id: A1, failed: true, messages: ['failed'] }],
      fileErrors: [{ file: 'test/b.test.ts', message: 'cannot load' }], runErrors: [],
    });
    const selection = selectTests(base({ results: [{ ...result('src/a.ts', 'double', 'Killed', [], [A1]), ...verdict, matrix: true }] }));
    expect(selection.detections).toEqual([{ source: 'src/a.ts', scopeId: 'double', file: 'test/a.test.ts', kills: 1, fullMatrixKills: 0 }]);
    expect(selectionFiles(selection)).toEqual(['test/a.test.ts']);
  });

  test('a whole-file failure can have the same path as a collected test ID', () => {
    const path = 'test/a.test.ts#other.test.ts';
    const verdict = classifyRun({
      selected: new Set([B1]), tests: [{ id: B1, fileOnly: path, failed: true, messages: [] }],
      fileErrors: [], runErrors: [],
    });
    const row: MutantResult = { ...result('src/a.ts', 'double', 'Killed', [], []), ...verdict, matrix: true };
    const selection = selectTests(base({ tests: [{ id: path }], testFiles: { [path]: 'h', 'test/a.test.ts': 'h' }, results: [row] }));
    expect(selection.detections).toEqual([{ source: 'src/a.ts', scopeId: 'double', file: path, kills: 1, fullMatrixKills: 0 }]);
    expect(selection.killers).toEqual([]);
    expect(analyzeKillMatrix([row], [path])).toMatchObject({ mutants: { full: 0, incomplete: 1 }, observations: [{ test: path, kills: 0 }] });
    expect(sinceFocus(new Set(), [row], [{ id: path }]).get(row.key)).toBe('recheck');
  });

  test('matrix shards retain both kinds of detection and exclude the shard that could not load', async () => {
    const verdicts = [
      { status: 'Killed' as const, killedBy: [A1] },
      classifyRun({ selected: new Set([B1]), tests: [{ id: B1, fileOnly: 'test/b.test.ts', failed: true, messages: [] }], fileErrors: [], runErrors: [] }),
      { status: 'RuntimeError' as const, killedBy: ['test/c.test.ts'] },
    ];
    const results: MutantResult[] = [];
    await runSharded({
      jobs: [{ shards: [['0'], ['1'], ['2']] }], allShards: true, workers: 2,
      run: async (_w, _job, [i]) => ({ ...verdicts[Number(i)]!, durationMs: 1 }),
      onDone: (_, verdict) => results.push({ ...result('src/a.ts', 'double', 'Killed', [], [A1]), ...verdict, matrix: true }),
    });
    const selection = selectTests(base({ results }));
    expect(selection.detections.map(d => [d.file, d.fullMatrixKills])).toEqual([['test/a.test.ts', 0], ['test/b.test.ts', 0]]);
    expect(selection.killers.map(k => k.test)).toEqual([A1]);
  });

  test('a whole-file kill is a file detection, never an individual killer or a complete matrix', () => {
    const file = 'test/a.test.ts';
    const selection = selectTests(base({ results: [
      { ...result('src/a.ts', 'double', 'Killed', [file], [A1]), matrix: true },
      result('src/a.ts', 'double', 'RuntimeError', ['test/b.test.ts'], [B1]),
      result('src/a.ts', 'double', 'Killed', ['test/gone.test.ts'], []),
    ] }));
    expect(selection.detections).toEqual([{ source: 'src/a.ts', scopeId: 'double', file, kills: 1, fullMatrixKills: 0 }]);
    expect(selection.killers).toEqual([]);
    expect(selectionFiles(selection)).toEqual([file, 'test/b.test.ts']);
  });

  test('counts a mutation once per detecting file and scope, even across tests or projects', () => {
    const file = 'test/a#b.test.ts';
    const index = { [A1]: { module: file }, [A2]: { module: file } };
    const selection = selectTests(base({
      index, testFiles: { [file]: 'h', 'test/b.test.ts': 'h' },
      scopes: new Map([['/p/src/a.ts', new Set(['double', 'other'])]]),
      results: [
        { ...result('src/a.ts', 'double', 'Killed', [A1, A2, B1, A1], [A1, A2, B1]), matrix: true },
        result('src/a.ts', 'double', 'Killed', [A2], [A1, A2]),
        result('src/a.ts', 'other', 'Killed', [A1, file], [A1]),
        result('src/a.ts', 'other', 'RuntimeError', [file], [A1]),
        result('src/a.ts', 'other', 'Killed', ['removed#test'], [A1]),
        result('src/b.ts', 'other', 'Killed', [B1], [B1]),
      ],
    }));
    expect(selection.detections).toEqual([
      { source: 'src/a.ts', scopeId: 'double', file, kills: 2, fullMatrixKills: 1 },
      { source: 'src/a.ts', scopeId: 'double', file: 'test/b.test.ts', kills: 1, fullMatrixKills: 1 },
      { source: 'src/a.ts', scopeId: 'other', file, kills: 1, fullMatrixKills: 0 },
    ]);
    expect(selectionFiles(selection)).toEqual([file, 'test/b.test.ts']);
  });

  test('source coverage selects scopes without mutants and retains incomplete observations as conservative candidates', () => {
    const selection = selectTests(base({
      scopes: new Map([[`${root}/src/a.ts`, new Set(['identity'])]]),
      sourceCoverage: { 'src/a.ts#identity': [A1] },
      sourceCoverageIncomplete: [C1],
    }));
    expect(selection.covering).toEqual([
      { test: A1, file: 'test/a.test.ts', reason: 'executed src/a.ts#identity' },
      { file: 'test/c.test.ts', reason: 'incomplete source coverage for src/a.ts#identity' },
    ]);
  });

  test('ranks killers of mutants in the changed scopes by kills, then the other covering tests', () => {
    const selection = selectTests(base());
    expect(selection.killers).toEqual([
      { test: A1, file: 'test/a.test.ts', kills: 2, covers: 4, reason: 'killed 2 mutants in src/a.ts#double' },
      { test: A2, file: 'test/a.test.ts', kills: 1, covers: 4, reason: 'killed 1 mutant in src/a.ts#double' },
    ]);
    expect(selection.covering).toEqual([{ test: B1, file: 'test/b.test.ts', covers: 1, reason: 'covers 1 mutant in src/a.ts#double' }]);
    expect(selection.changedTests).toEqual([]);
    // Unchanged scopes (isPositive) bring nothing.
    expect(selectionFiles(selection)).toEqual(['test/a.test.ts', 'test/b.test.ts']);
  });

  test('matches scopes by file and id, not by hash (changed code has a new hash)', () => {
    const selection = selectTests(base());
    expect(selection.killers.map((p) => p.test)).toEqual([A1, A2]);
  });

  test('tests no longer collected are left out', () => {
    const selection = selectTests(base({ tests: [A2, B1, C1].map((id) => ({ id })) }));
    expect(selection.killers.map((p) => p.test)).toEqual([A2]);
  });

  test('changed test files come last; a changed helper brings the test files importing it', () => {
    const selection = selectTests(base({ changed: ['src/a.ts', 'test/c.test.ts', 'test/new.test.ts', 'test/helper.ts', 'README.md'] }));
    expect(selection.changedTests).toEqual([
      { file: 'test/c.test.ts', reason: 'changed' },
      { file: 'test/new.test.ts', reason: 'changed' },
      { file: 'test/a.test.ts', reason: 'imports test/helper.ts' },
    ]);
    expect(selectionFiles(selection)).toEqual(['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/new.test.ts']);
  });

  test('a changed scope without snapshot data falls back to the test files importing its file', () => {
    const selection = selectTests(
      base({
        scopes: new Map([[`${root}/src/b.ts`, new Set(['shout'])]]),
        changed: ['src/b.ts'],
      }),
    );
    expect(selection.killers).toEqual([]);
    expect(selection.covering).toEqual([{ file: 'test/b.test.ts', reason: 'imports src/b.ts (no snapshot data for shout)' }]);
  });

  test('a new source file nothing imported yet selects nothing', () => {
    const selection = selectTests(base({ scopes: new Map([[`${root}/src/new.ts`, new Set(['f'])]]), changed: ['src/new.ts'] }));
    expect(selectionFiles(selection)).toEqual([]);
  });

  test('source coverage cannot exclude E2Es for a new file with no historical dependencies', () => {
    const selection = selectTests(base({ scopes: new Map([[`${root}/src/new.ts`, new Set(['f'])]]), sourceCoverage: {}, changed: ['src/new.ts'] }));
    expect(selectionFiles(selection)).toEqual(['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts']);
  });

  test('a test file already selected for its tests is not repeated in the file list', () => {
    const selection = selectTests(base({ changed: ['src/a.ts', 'test/a.test.ts'] }));
    expect(selection.changedTests).toEqual([{ file: 'test/a.test.ts', reason: 'changed' }]);
    expect(selectionFiles(selection)).toEqual(['test/a.test.ts', 'test/b.test.ts']);
  });
});

describe('mutator select-tests', { timeout: 60_000 }, () => {
  const validate = (data: unknown) => {
    const schema = JSON.parse(readFileSync(join(import.meta.dirname, '../schema/selection.schema.json'), 'utf8'));
    const check = new Ajv().compile(schema);
    expect(check(data), JSON.stringify(check.errors)).toBe(true);
  };
  const cli = join(import.meta.dirname, '../src/cli.ts');
  const fixture = join(import.meta.dirname, 'fixtures/multi');
  // Inside the workspace so the fixture resolves `vitest` from the root node_modules.
  const tmpRoot = join(import.meta.dirname, '../../../.tmp');
  let dir: string;
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args, '--root', dir], { encoding: 'utf8' });
  const git = (...args: string[]) => fixtureGit(dir, ...args);
  const edit = (rel: string, from: string, to: string) => writeFileSync(join(dir, rel), readFileSync(join(dir, rel), 'utf8').replace(from, to));

  beforeEach(() => {
    mkdirSync(tmpRoot, { recursive: true });
    dir = join(tmpRoot, `select-${process.pid}-${Math.random().toString(36).slice(2)}`);
    cpSync(fixture, dir, { recursive: true });
    writeFileSync(join(dir, '.gitignore'), '.mutator/\n');
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('without a snapshot, selects dependents without executing tests', () => {
    edit('src/a.ts', 'return n * 2;', 'return n + n;');
    const { status, stdout, stderr } = run('select-tests', '--since', 'HEAD');
    expect(status, stderr).toBe(0);
    expect(stdout).toBe('test/a.test.ts\n');
    const report = JSON.parse(run('select-tests', '--since', 'HEAD', '--format', 'json').stdout);
    expect(report).toMatchObject({ schemaVersion: 1, since: 'HEAD', basis: 'static', detections: [], killers: [], files: ['test/a.test.ts'] });
    validate(report);
  });

  test('after a run, an edited function selects the tests that killed its mutants, without running anything', async () => {
    await runMutation({ root: dir, concurrency: 1 });
    edit('src/a.ts', 'return n * 2;', 'return n + n;');
    const snapshot = readFileSync(join(dir, '.mutator/snapshot.json'), 'utf8');

    const files = run('select-tests', '--since', 'HEAD');
    expect(files.status, files.stderr).toBe(0);
    expect(files.stdout).toBe('test/a.test.ts\n');

    const json = run('select-tests', '--since', 'HEAD', '--format', 'json');
    expect(json.status, json.stderr).toBe(0);
    const selection = JSON.parse(json.stdout);
    expect(selection).toMatchObject({ schemaVersion: 1, since: 'HEAD', basis: 'snapshot' });
    expect(selection.detections).toEqual([
      { source: 'src/a.ts', scopeId: 'double', file: 'test/a.test.ts', kills: selection.killers[0].kills, fullMatrixKills: 0 },
    ]);
    validate(selection);
    expect(await mutator.selectTestsSince({ root: dir, since: 'HEAD' })).toEqual(selection);
    expect(selection.files).toEqual(['test/a.test.ts']);
    // `double` runs first and stops each run: `combo` only covers (killedBy keeps the first killer).
    expect(selection.killers.map((p: Picked) => p.test)).toEqual(['test/a.test.ts#double']);
    expect(selection.covering.map((p: Picked) => p.test)).toEqual(['test/a.test.ts#combo']);
    expect(selection.killers[0].reason).toMatch(/^killed \d+ mutants? in src\/a\.ts#double$/);
    expect(selection.changedTests).toEqual([]);
    // Nothing ran: the snapshot is untouched.
    expect(readFileSync(join(dir, '.mutator/snapshot.json'), 'utf8')).toBe(snapshot);

    // A changed test file comes last.
    edit('test/b.test.ts', "expect(greet('a'))", "expect(greet('b')).toBe('hello b');\n  expect(greet('a'))");
    expect(run('select-tests', '--since', 'HEAD').stdout).toBe('test/a.test.ts\ntest/b.test.ts\n');
    rmSync(join(dir, 'test/a.test.ts'));
    expect(await mutator.selectTestsSince({ root: dir, since: 'HEAD' })).toMatchObject({
      files: ['test/b.test.ts'], killers: [], detections: [],
    });
  });

  test('a Vitest load error stays out of detections after snapshot reuse', async () => {
    writeFileSync(join(dir, 'test/load.test.ts'), [
      "import { test } from 'vitest';", "import { double } from '../src/a.ts';",
      "if (double(2) !== 4) throw new Error('cannot load');", "test('loaded', () => {});",
    ].join('\n'));
    git('add', '.');
    git('commit', '-qm', 'exercise a static mutation');
    const options = { root: dir, concurrency: 1, killMatrix: true, typecheck: false as const };
    const first = await runMutation(options);
    const mixed = first.entries.filter(e => e.status === 'Killed' && e.killedBy.includes('test/load.test.ts'));
    expect(mixed.length).toBeGreaterThan(0);
    const warm = await runMutation({ ...options, killMatrix: false });
    const retry = await runMutation(options);
    for (const entry of mixed) {
      const reused = warm.entries.find(e => e.mutant.key === entry.mutant.key)!;
      expect(reused.source).toBe('reuse');
      expect(reused.attribution?.loadErrors).toEqual(['test/load.test.ts']);
      expect(reused.attribution?.tests).toContain(A1);
      expect(retry.entries.find(e => e.mutant.key === entry.mutant.key)?.source).toBe('run');
      expect(entry.matrix).toBeUndefined();
    }
    edit('src/a.ts', 'return n * 2;', 'return n + n;');
    const report = await selectTestsSince({ ...options, since: 'HEAD' });
    expect(report.detections).toEqual([{ source: 'src/a.ts', scopeId: 'double', file: 'test/a.test.ts', kills: mixed.length, fullMatrixKills: 0 }]);
  });

  test('a full matrix counts a removed function once per mutant even when two projects detect it', async () => {
    cpSync(join(import.meta.dirname, '../../vitest/test/fixtures/multi-project'), dir, { recursive: true });
    git('add', '.');
    git('commit', '-qm', 'add two projects');
    const baseline = await runMutation({ root: dir, killMatrix: true, typecheck: false, concurrency: 1 });
    const mutants = baseline.entries.filter(e => e.mutant.scope.id === 'add');
    expect(mutants.length).toBeGreaterThan(1);
    for (const entry of mutants) {
      expect(entry.status).toBe('Killed');
      expect(entry.killedBy).toHaveLength(2);
    }
    writeFileSync(join(dir, 'src/math.ts'), 'export const LIMIT = 3 * 2;\n');
    const json = run('select-tests', '--no-typecheck', '--since', 'HEAD', '--format', 'json');
    expect(json.status, json.stderr).toBe(0);
    const report = await mutator.selectTestsSince({ root: dir, since: 'HEAD', typecheck: false });
    expect(JSON.parse(json.stdout)).toEqual(report);
    validate(report);
    expect(report.killers.map(k => k.test).sort()).toEqual(['test/math.test.ts#[integration] add', 'test/math.test.ts#[unit] add']);
    expect(report.killers.map(k => k.kills)).toEqual([mutants.length, mutants.length]);
    expect(report.detections).toEqual([
      { source: 'src/math.ts', scopeId: 'add', file: 'test/math.test.ts', kills: mutants.length, fullMatrixKills: mutants.length },
    ]);
  });

  test('a snapshot from another environment exits 1', async () => {
    await runMutation({ root: dir, concurrency: 1 });
    writeFileSync(join(dir, 'tsconfig.json'), '{}');
    const { status, stderr } = run('select-tests', '--since', 'HEAD');
    expect(status).toBe(1);
    expect(stderr).toContain('is from another environment');
    expect(stderr).toContain('run `mutator` once first');
    await expect(mutator.selectTestsSince({ root: dir, since: 'HEAD' })).rejects.toBeInstanceOf(mutator.SnapshotError);
  });

  test.each([
    ['delete a source', 'src/a.ts', undefined],
    ['rename a source', 'src/a.ts', 'src/moved.ts'],
    ['delete a test helper', 'test/helper.ts', undefined],
  ] as const)('%s alongside an edit selects the importers of the old path', async (_, oldPath, newPath) => {
    await runMutation({ root: dir, concurrency: 1 });
    if (newPath) git('mv', oldPath, newPath);
    else rmSync(join(dir, oldPath));
    expect(run('select-tests', '--since', 'HEAD').stdout).toBe('test/a.test.ts\n');
    edit('src/b.ts', 'name.length > 0', '0 < name.length');

    const files = run('select-tests', '--since', 'HEAD');
    expect(files.status, files.stderr).toBe(0);
    expect(files.stdout.trim().split('\n').sort()).toEqual(['test/a.test.ts', 'test/b.test.ts']);
    rmSync(join(dir, 'test/a.test.ts'));
    expect(run('select-tests', '--since', 'HEAD').stdout).toBe('test/b.test.ts\n');
  });

  test('ranks tests of a removed function alongside tests of an edited function in the same file', async () => {
    const positive = "import { expect, test } from 'vitest';\nimport { isPositive } from '../src/a.ts';\ntest('positive', () => expect(isPositive(-1)).toBe(false));\n";
    writeFileSync(join(dir, 'test/positive.test.ts'), positive);
    git('add', 'test/positive.test.ts');
    git('commit', '-qm', 'add positive test');
    await runMutation({ root: dir, concurrency: 1 });
    writeFileSync(join(dir, 'src/a.ts'), 'export function double(n: number): number {\n  return n + n;\n}\n');

    const json = run('select-tests', '--since', 'HEAD', '--format', 'json');
    expect(json.status, json.stderr).toBe(0);
    const selection = JSON.parse(json.stdout);
    expect(selection.files.sort()).toEqual(['test/a.test.ts', 'test/positive.test.ts']);
    expect([...selection.killers, ...selection.covering]).toContainEqual(expect.objectContaining({
      test: 'test/positive.test.ts#positive', reason: expect.stringContaining('src/a.ts#isPositive'),
    }));
  });

  test.each(['__tests__', 'a'])('selects importers of a removed helper under %s', async (directory) => {
    const helper = `${directory}/helper.ts`;
    mkdirSync(join(dir, directory));
    git('mv', 'test/helper.ts', helper);
    edit('test/a.test.ts', './helper.ts', `../${helper}`);
    git('commit', '-qam', 'move helper');
    await runMutation({ root: dir, concurrency: 1 });

    rmSync(join(dir, helper));
    edit('src/b.ts', 'name.length > 0', '0 < name.length');
    const files = run('select-tests', '--since', 'HEAD');
    expect(files.status, files.stderr).toBe(0);
    expect(files.stdout.trim().split('\n').sort()).toEqual(['test/a.test.ts', 'test/b.test.ts']);
  });

  test('removing an export also selects tests that checked the binding without calling it', async () => {
    const double = 'export function double(n: number) { return n * 2; }\n';
    const other = 'function other(n: number) { return n + 1; }\n';
    const api = join(dir, 'src/api.ts');
    writeFileSync(api, double + other);
    writeFileSync(join(dir, 'test/shape.test.ts'), "import { expect, test } from 'vitest';\nimport * as api from '../src/api.ts';\ntest('shape', () => expect(typeof api.double).toBe('function'));\n");
    writeFileSync(join(dir, 'test/call.test.ts'), "import { expect, test } from 'vitest';\nimport { double } from '../src/api.ts';\ntest('call', () => expect(double(2)).toBe(4));\n");
    git('add', '.');
    git('commit', '-qm', 'add API');
    await runMutation({ root: dir, concurrency: 1 });

    writeFileSync(api, 'export ' + other);
    const files = run('select-tests', '--since', 'HEAD');
    expect(files.status, files.stderr).toBe(0);
    const expected = ['test/call.test.ts', 'test/shape.test.ts'];
    expect(files.stdout.trim().split('\n').sort()).toEqual(expected);

    const legacy = JSON.parse(readFileSync(join(dir, '.mutator/snapshot.json'), 'utf8'));
    delete legacy.scopes;
    const snapshotPath = join(dir, '.mutator/legacy.json');
    writeFileSync(snapshotPath, JSON.stringify(legacy));
    expect(selectionFiles(await selectTestsSince({ root: dir, since: 'HEAD', snapshotPath })).sort()).toEqual(expected);
  });

  test('a directory at a deleted test path is never read or selected as a test file', async () => {
    await runMutation({ root: dir, concurrency: 1 });
    const oldTest = join(dir, 'test/a.test.ts');
    rmSync(oldTest);
    mkdirSync(oldTest);
    edit('src/b.ts', 'name.length > 0', '0 < name.length');
    const files = run('select-tests', '--since', 'HEAD');
    expect(files.status, files.stderr).toBe(0);
    expect(files.stdout).toBe('test/b.test.ts\n');
  });

  test('rejects an unknown format and a missing --since', () => {
    expect(run('select-tests', '--since', 'HEAD', '--format', 'vitest').stderr).toContain('--format must be one of files, json');
    expect(run('select-tests').stderr).toContain('--since <ref> is required');
  });
});
