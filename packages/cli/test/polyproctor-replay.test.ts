import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

// The real two-checkout integration runs in bench/polyproctor.ts. This stand-in can
// replace the report between invocations and simulate partially reported suites.
const replay = join(import.meta.dirname, '../../../bench/polyproctor-replay.ts');
let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'mutator-replay-'));
  mkdirSync(join(cwd, '.proctor'));
  writeFileSync(join(cwd, 'proctor.config.json'), '{}');
  writeFileSync(join(cwd, 'input.json'), '{"basis":"snapshot","schemaVersion":1,"detections":[]}');
  writeFileSync(join(cwd, 'ppr.mjs'), `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const affected = args.includes('--affected');
    const hint = args.indexOf('--mutator-selection');
    const mutation = hint < 0 ? undefined : { matchedUnits: 0, mixedTies: 0 };
    writeFileSync('input.json', '{"basis":"static","schemaVersion":1,"detections":[]}');
    if (hint >= 0) {
      const arg = args[hint + 1];
      if (!arg.startsWith('js=')) throw Error(arg);
      appendFileSync('observed', JSON.parse(readFileSync(arg.slice(3))).basis + '\\n');
    }
    if (args[0] === 'plan') {
      const batch = { workers: 1, units: [{ suite: 'js', path: 'a.ts' }, { suite: 'other', path: 'b.ts' }] };
      const group = (...paths) => ({ workers: 2, units: paths.map(path => ({ suite: 'js', path })) });
      const split = [group('a.ts', 'b.ts'), group('c.ts', 'd.ts')];
      const batches = process.env.MODE === 'regroup' ? (mutation ? [group('a.ts', 'c.ts'), group('b.ts', 'd.ts')] : split)
        : process.env.MODE === 'swap' ? (mutation ? split.reverse() : split) : [batch];
      const plan = { batches, schedule: batches.map(batch => ({ batch, startMs: 0 })), mutation };
      console.log(JSON.stringify(affected && process.env.MODE === 'empty' ? null : plan));
    } else {
      const tag = process.env.PPR_KPI_TAG;
      const silent = tag.endsWith(':' + process.env.MODE) || process.env.MODE === 'legacy';
      const units = ['regroup', 'swap'].includes(process.env.MODE) ? 4 : 2;
      const kpi = { tag, affected, mutation, units, tests: 1, failed: ['js:a.ts > test'], startupMs: 1, verdictMs: 2,
        silentSuites: process.env.MODE === 'legacy' ? undefined : silent ? ['other'] : [] };
      appendFileSync('.proctor/kpi.jsonl', JSON.stringify(kpi) + '\\n');
      if (silent) console.log('no tests: suite other ran 1 units and they reported no test (--pass-with-no-tests allows it)');
      process.exitCode = 1;
    }
  `);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function trial(mode: string, ...args: string[]) {
  return spawnSync(process.execPath, [replay, 'ppr.mjs', 'js=input.json', '--config', 'proctor.config.json', '--run', '--selection-ms', '42', ...args],
    { cwd, encoding: 'utf8', env: { ...process.env, MODE: mode } });
}

test('the two plans and the hinted run use the initial report even if its path is replaced', () => {
  const r = trial('replace');
  expect(r.status, r.stderr).toBe(0);
  expect(JSON.parse(r.stdout).basis).toBe('snapshot');
  expect(readFileSync(join(cwd, 'observed'), 'utf8').trim().split('\n')).toEqual(['snapshot', 'snapshot', 'snapshot']);
});

test('empty selections still include the cost of producing the hints and every missed failure', () => {
  const r = trial('empty');
  expect(r.status, r.stderr).toBe(0);
  const empty = { tests: 0, missed: ['js:a.ts > test'], extra: [] };
  expect(JSON.parse(r.stdout)).toMatchObject({ plain: { ...empty, totalMs: 0 }, hint: { ...empty, totalMs: 42 } });
});

test('reports different retry batches even when all files start together', () => {
  const r = trial('regroup');
  expect(r.status, r.stderr).toBe(0);
  const batch = (...paths: string[]) => ({ workers: 2, units: paths.map(path => ['js', path]) });
  expect(JSON.parse(r.stdout).optimized).toMatchObject({
    planChanged: false,
    batchChange: {
      plain: [batch('a.ts', 'b.ts'), batch('c.ts', 'd.ts')],
      hint: [batch('a.ts', 'c.ts'), batch('b.ts', 'd.ts')],
    },
  });
});

test('swapping concurrent batches preserves their membership', () => {
  const r = trial('swap');
  expect(r.status, r.stderr).toBe(0);
  const plan = JSON.parse(r.stdout).optimized;
  expect(plan.planChanged).toBe(false);
  expect(plan.batchChange).toBeUndefined();
});

test.each(['full', 'plain', 'hint', 'legacy'])('rejects a silent suite during %s even when another test failed', mode => {
  const r = trial(mode);
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/no tests:.*other/);
  expect(r.stdout).toBe('');
});

test('a tagged control with a silent suite cannot validate the comparison', () => {
  writeFileSync(join(cwd, '.proctor/kpi.jsonl'), JSON.stringify({ tag: 'control', units: 2, tests: 1, failed: [], silentSuites: ['other'] }) + '\n');
  const r = trial('replace', '--reference-tag', 'control');
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/no tests:.*other/);
});

test('a cached control needs evidence that all suites reported', () => {
  const control = { tag: 'control', units: 2, tests: 1, failed: [] };
  const log = join(cwd, '.proctor/kpi.jsonl');
  writeFileSync(log, JSON.stringify(control) + '\n');
  const old = trial('empty', '--reference-tag', 'control');
  expect(old.status).toBe(1);
  expect(old.stderr).toContain('missing silentSuites');
  writeFileSync(log, JSON.stringify({ ...control, silentSuites: [] }) + '\n');
  const current = trial('empty', '--reference-tag', 'control');
  expect(current.status, current.stderr).toBe(0);
  expect(JSON.parse(current.stdout).full).toEqual({ tests: 1, failures: 0 });
});
