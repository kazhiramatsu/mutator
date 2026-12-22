// node bench/polyproctor.ts [path/to/polyproctor/bin/ppr.mjs]
// Exercise both CLIs with the same assertions. A detector can win or lose the race to the first failure.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { SelectionReport } from '../packages/cli/src/index.ts';
import { readSnapshot } from '../packages/cli/src/snapshot.ts';
import { applyMutant, instrument } from '../packages/core/src/index.ts';

const root = resolve(import.meta.dirname, '..');
const mutator = join(root, 'packages/cli/src/cli.ts');
const ppr = resolve(process.argv[2] ?? join(root, '../polyproctor/bin/ppr.mjs'));
const cwd = mkdtempSync(join(tmpdir(), 'mutator-ppr-'));
const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
const git = (...args: string[]) => execFileSync('git', args, { cwd });
function run(cli: string, args: string[], expected = 0, dir = cwd): string {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, expected, `${cli} ${args.join(' ')}\n${r.stderr}\n${r.stdout}`);
  return r.stdout;
}

function rank(mode: 'full' | 'plain' | 'hint', failure: string): number {
  // Freeze both histories so every comparison uses the same baseline.
  run(ppr, ['run', '--no-learn', '--no-record', '--strategy', 'sequential',
    ...(mode === 'full' ? [] : ['--affected']),
    ...(mode === 'hint' ? ['--mutator-selection', 'js=.proctor/mutator.json'] : [])], 1);
  const row = readFileSync(join(cwd, '.proctor/kpi.jsonl'), 'utf8').trim().split('\n').at(-1)!;
  const kpi = JSON.parse(row);
  assert.equal(kpi.units, mode === 'full' ? 3 : 2);
  assert.equal(kpi.tests, mode === 'full' ? 3 : 2);
  assert.deepEqual(kpi.predicted.units.toSorted(), ['js:test/a.test.js', 'js:test/b.test.js']);
  assert.deepEqual(kpi.failed, [failure]);
  assert.deepEqual(kpi.escaped, []);
  return kpi.firstFailRank;
}

try {
  for (const dir of ['src', 'test', 'node_modules']) mkdirSync(join(cwd, dir));
  symlinkSync(join(root, 'node_modules/vitest'), join(cwd, 'node_modules/vitest'), 'junction');
  write('package.json', '{"type":"module","private":true}');
  write('proctor.config.json', JSON.stringify({
    cores: 1,
    suites: [{
      name: 'js', adapter: 'command', cwd: '.', defaultWorkers: 1,
      command: {
        run: ['node', '{ppr}/src/node-each.mjs', '--concurrency={workers}', '--coverage={out}/coverage', '--grep={grep}', '--', '{units}'],
        discover: { glob: 'test/*.test.js' }, format: 'tap',
      },
      coverage: { format: 'v8', path: 'coverage', include: ['src/**'], inputs: ['src/**', 'test/**'] },
    }],
  }));
  write('test/harness.js', `export const { test } = process.env.VITEST ? await import('vitest') : await import('node:test')
export { default as assert } from 'node:assert/strict'
`);
  const harness = "import { test, assert } from './harness.js'\n";
  const imports = harness + "import { plus } from '../src/math.js'\n";
  write('test/a.test.js', imports + "test('smoke', () => assert.doesNotThrow(() => plus(3, 0)))\n");
  write('test/b.test.js', imports + "test('exact', () => assert.equal(plus(3, 2), 5))\n");
  write('test/c.test.js', harness + "test('unrelated', () => assert.equal(1, 1))\n");
  const body = (code: string) => write('src/math.js', `export function plus(a, b) {\n  ${code}\n}\n`);
  body('return a + b');
  git('init', '-q');
  git('add', 'src', 'test', 'package.json', 'proctor.config.json');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'baseline');
  run(mutator, ['--no-typecheck', '--kill-matrix', '-j', '1']);

  // Producer-side experiment only. Reconstruct the baseline edits and join to observed kills.
  // The single detector in this fixture caught both mutants, so gating the flag is sufficient.
  const source = 'src/math.js';
  const base = git('show', 'HEAD:' + source).toString();
  const snapshot = readSnapshot(join(cwd, '.mutator/snapshot.json'), cwd)!;
  const edits = instrument(join(cwd, source), base, { identity: source }).mutants.flatMap(m => {
    const row = snapshot.results.find(r => r.key === m.key && r.scopeId === m.scope.id && r.scopeHash === m.scope.hash);
    if (row?.status !== 'Killed') return [];
    assert.deepEqual(row.killedBy, ['test/b.test.js#exact']);
    return [applyMutant(base, m)];
  });
  assert.equal(edits.length, 2);
  const cases = [
    ['return a - b', 'js:test/b.test.js > exact', true, [2, 1, 1]],
    ["if (b === 0) throw Error('zero')\n  return a + b", 'js:test/a.test.js > smoke', false, [1, 2, 1]],
    ['return a * b', 'js:test/b.test.js > exact', false, [2, 1, 2]],
  ] as const;
  for (const history of ['coverage only', 'learned'] as const) {
    write(source, base);
    run(ppr, history === 'learned' ? ['run'] : ['run', '--no-learn']);
    for (const [code, failure, match, expected] of cases) {
      body(code);
      const start = performance.now();
      const json = run(mutator, ['select-tests', '--no-typecheck', '--since', 'HEAD', '--format', 'json']);
      const selectionMs = Math.round(performance.now() - start);
      const selection: SelectionReport = JSON.parse(json);
      assert.equal(selection.schemaVersion, 1);
      assert.equal(selection.basis, 'snapshot');
      assert.deepEqual(selection.detections, [
        { source: 'src/math.js', scopeId: 'plus', file: 'test/b.test.js', kills: 2, fullMatrixKills: 2 },
      ]);
      assert.deepEqual(selection.killers.map(k => k.file), ['test/b.test.js']);
      write('.proctor/mutator.json', json);
      const matched = edits.includes(readFileSync(join(cwd, source), 'utf8'));
      assert.equal(matched, match);
      if (history === 'coverage only' && matched) {
        const replay = JSON.parse(run(join(import.meta.dirname, 'polyproctor-replay.ts'), [
          ppr, 'js=.proctor/mutator.json', '--config', 'proctor.config.json', '--cores', '1',
          '--run', '--selection-ms', String(selectionMs),
        ]));
        assert.deepEqual(replay.sequential, { units: 2, matchedUnits: 1, mixedTies: 1, planChanged: true });
        assert.deepEqual(replay.full, { tests: 3, failures: 1 });
        for (const arm of [replay.plain, replay.hint]) {
          assert.equal(arm.tests, 2);
          assert.deepEqual(arm.missed, []);
          assert.deepEqual(arm.extra, []);
        }
        assert.equal(replay.hint.totalMs, selectionMs + replay.hint.startupMs + replay.hint.verdictMs);
      }
      // A filtered run alone cannot reveal a failure in a file it left out.
      rank('full', failure);
      const ranks = [rank('plain', failure), rank('hint', failure), rank(matched ? 'hint' : 'plain', failure)];
      // Learned durations can break a tie either way. Only the first pass has fixed ranks.
      if (history === 'coverage only') assert.deepEqual(ranks, expected);
      assert.equal(ranks[2], matched ? ranks[1] : ranks[0]);
      console.log(`${history} | ${code.split('\n')[0]} | ${failure} | firstFailRank (plain / scope / exact edit) ${ranks.join(' / ')} | selection ${selectionMs} ms`);
    }
  }
  // A passing edit uses the entire run, including when the caller is outside the config directory.
  body('return b + a');
  const started = performance.now();
  write('.proctor/mutator.json', run(mutator, ['select-tests', '--no-typecheck', '--since', 'HEAD', '--format', 'json']));
  const cost = Math.round(performance.now() - started);
  const passing = JSON.parse(run(join(import.meta.dirname, 'polyproctor-replay.ts'), [
    ppr, 'js=../.proctor/mutator.json', '--config', '../proctor.config.json', '--cores', '1',
    '--run', '--hint-first', '--selection-ms', String(cost),
  ], 0, join(cwd, 'test')));
  assert.deepEqual(passing.full, { tests: 3, failures: 0 });
  assert.equal(passing.plain.tests, 2);
  assert.equal(passing.hint.tests, 2);
  assert.equal(passing.plain.totalMs, passing.plain.startupMs + passing.plain.wallMs);
  assert.equal(passing.hint.totalMs, cost + passing.hint.startupMs + passing.hint.wallMs);
  console.log(`passing | plain ${passing.plain.totalMs} ms | hinted ${passing.hint.totalMs} ms including selection ${cost} ms`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
