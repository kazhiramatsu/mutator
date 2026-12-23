// Replay both directions of polyproctor §97 with the six test files used to collect mutation evidence.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { SelectionReport } from '../packages/cli/src/index.ts';

// The test revisions include the follow-up tests used by the original study.
const revisions = [
  ['5b207be', '2dedea0'], ['2ef2ea3', 'c0af4e4'], ['18ce0a8', '7bbed96'], ['d37628b', '06cb7d4'],
  ['6ccf8d7', '411ba96'], ['3a18199', '411ba96'], ['6a9e755', '411ba96'], ['63c00a8', '6f7b3f8'],
  ['9d80bc3', 'eb3508b'], ['c1b7540', 'c1b7540'], ['0cedf10', '0cedf10'], ['4695bce', '4695bce'],
] as const;
const panel = ['affected', 'blocks', 'comments', 'coverage', 'results', 'scope'].map(n => `test/${n}.test.ts`);
const { positionals: [path, ...fixes], values } = parseArgs({
  allowPositionals: true,
  options: {
    cores: { type: 'string', default: '1' }, rounds: { type: 'string', default: '1' },
    history: { type: 'string', default: 'all' }, direction: { type: 'string', default: 'both' },
    compare: { type: 'string' },
  },
});
assert(path && fixes.every(id => revisions.some(([fix]) => fix === id)), 'expected path/to/polyproctor [fix ...]');
const repo = realpathSync(path);
const rounds = Number(values.rounds);
assert(Number.isSafeInteger(rounds) && rounds > 0 && /^[1-9]\d*$/.test(values.cores));
const histories = { all: ['empty', 'coverage', 'learned'], empty: ['empty'], recorded: ['coverage', 'learned'], coverage: ['coverage'] } as const;
assert(Object.hasOwn(histories, values.history), '--history must be all, empty, coverage or recorded');
assert(['both', 'forward', 'revert'].includes(values.direction), '--direction must be both, forward or revert');
const modes = histories[values.history as keyof typeof histories];
const planners = [repo, ...(values.compare ? [realpathSync(values.compare)] : [])].map(root => ({
  cli: join(root, 'bin/ppr.mjs'),
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
}));
const ppr = planners[0]!.cli;
const mutator = join(repo, 'node_modules/@mizchi/mutator/dist/cli.js');
const replay = join(import.meta.dirname, 'polyproctor-replay.ts');
const source = (...args: string[]) => execFileSync('git', args, { cwd: repo, maxBuffer: 32 * 1024 * 1024 });
const version = execFileSync(process.execPath, [mutator, '--version'], { encoding: 'utf8' }).trim();
const host = { mutator: version, node: process.version, cores: Number(values.cores) };

type Plan = { schedule: { startMs: number; batch: { workers: number; units: { path: string }[] } }[] };
type Kpi = { tag?: string; failed: string[]; failedUnits: string[]; firstFailureMs?: number; startedAt: number; startupMs: number };
type Run = {
  epochMs: number;
  batches: { batch: { units: { path: string }[] }; endMs: number; retries?: { startMs: number }[] }[];
};

// A diagnostic only. Could giving *all* detectors precedence improve the first failing file's rank?
function ranks(plan: Plan | null, failed: string[], report: SelectionReport) {
  const detectors = new Set(report.detections.filter(d => d.kills > 0).map(d => d.file));
  const starts = (plan?.schedule ?? []).flatMap(({ startMs, batch }) => batch.units.map(({ path }, i) =>
    ({ path, startMs, wave: Math.floor(i / batch.workers) }))).sort((a, b) => a.startMs - b.startMs || a.wave - b.wave);
  const order = starts.map(x => x.path);
  const hits = order.filter(path => detectors.has(path));
  const hypothetical = [...hits, ...order.filter(path => !detectors.has(path))];
  const rank = (paths: string[]) => paths.findIndex(path => failed.includes('self:' + path)) + 1 || undefined;
  const serial = starts.every((s, i) => !i || s.startMs !== starts[i - 1]!.startMs || s.wave !== starts[i - 1]!.wave);
  return { order, hits, failed, ...(serial ? { plainRank: rank(order), detectorFirstRank: rank(hypothetical) } : {}) };
}

function experiment(dir: string, fix: string, revision: string, forward: boolean, index: number) {
  const direction = forward ? 'forward' : 'revert';
  const base = forward ? fix + '^' : revision;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  // V8 records real paths. Old polyproctor versions compared those directly with TMPDIR.
  const env = { ...process.env, TMPDIR: realpathSync(tmpdir()) };
  const node = (...args: string[]) => execFileSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: 'pipe' });
  const file = (name: string) => join(dir, name);
  const read = (name: string) => readFileSync(file(name), 'utf8');
  const write = (name: string, data: string) => writeFileSync(file(name), data);
  const files = source('ls-tree', '-r', '--name-only', base, 'test').toString().split('\n');
  const tests = panel.filter(f => files.includes(f));
  const archive = source('archive', base, 'src', 'bin', 'scripts/build.mjs', 'package.json', 'package-lock.json', 'tsconfig.json',
    'proctor.self.json', 'fixtures/shop', 'test/data', ...tests);
  execFileSync('tar', ['-xf', '-'], { cwd: dir, input: archive });
  for (const name of ['mutation', 'mutator.config.json', 'test/tmp.ts']) cpSync(join(repo, name), file(name), { recursive: true });
  // §102: prevent Vitest from interpreting a string literal as a jsdom directive.
  write('test/comments.test.ts', read('test/comments.test.ts').replace('@vitest-environment jsdom', "@vitest' + '-environment jsdom"));
  symlinkSync(join(repo, 'node_modules'), file('node_modules'), 'junction');
  write('.gitignore', 'node_modules\ndist/\n.mutator/\n.proctor/\n');

  // Commit the edited sources first so --since HEAD^ samples the baseline side of exactly this patch.
  const apply = (edit: boolean) => git('apply', ...(edit === forward ? [] : ['-R']), '.git/edit.patch');
  const commit = (name: string) => {
    git('add', '-A');
    git('-c', 'user.name=Replay', '-c', 'user.email=replay@example.invalid', 'commit', '--no-gpg-sign', '-qm', name);
  };
  git('init', '-q');
  // Keep the patch out of the working tree and avoid piping a large diff to each invocation.
  writeFileSync(file('.git/edit.patch'), source('diff', '--no-ext-diff', '--binary', fix + '^', fix, '--', 'src', 'bin'));
  apply(true);
  commit('edited');
  apply(false);
  commit('baseline');
  const changed = git('diff', '--name-only', 'HEAD^', 'HEAD', '--', 'src').toString().split('\n').filter(f => f.endsWith('.ts'));
  const flags = ['--no-typecheck', ...changed.flatMap(f => ['--include', f])];
  let mutation: string[] = [];
  if (changed.length) {
    const out = node(mutator, ...flags, '--since', 'HEAD^', '--mutants-per-line', '1', '--time-budget', '25', '-j', '1');
    mutation = out.split('\n').filter(l => /^(mutants:|Killed |score )/.test(l));
  }
  const state = '.proctor/proctor.self/';
  const frozen = () => ['coverage-map.json', 'history.json'].map(name => existsSync(file(state + name)) ? read(state + name) : null);
  const select = () => node(mutator, 'select-tests', ...flags, '--since', 'HEAD', '--format', 'json');
  let initial: string | undefined;
  for (const history of modes) {
    node('scripts/build.mjs');
    const baselineArgs = history === 'empty' ? ['--no-record', '--no-learn'] : history === 'coverage' ? ['--no-learn'] : [];
    node(ppr, 'run', '--config', 'proctor.self.json', '--cores', values.cores, ...baselineArgs);
    const before = frozen();
    assert.equal(Boolean(before[0]), history !== 'empty', 'unexpected coverage map');
    assert.equal(Boolean(before[1]), history === 'learned', 'unexpected timing history');
    apply(true);
    node('scripts/build.mjs');
    initial ??= select();
    const report: SelectionReport = JSON.parse(initial);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.basis, changed.length ? 'snapshot' : 'static');
    write('.proctor/selection.json', initial);
    const variants = planners.map(({ cli, revision }) => ({
      cli, revision, reference: undefined as string | undefined,
      plainPlan: JSON.parse(node(cli, 'plan', '--config', 'proctor.self.json', '--cores', values.cores,
        '--strategy', 'optimized', '--affected', '--json')) as Plan | null,
      coldPlan: history === 'empty' && values.cores === '1'
        ? JSON.parse(node(replay, cli, 'self=.proctor/selection.json', '--cores', '4')).optimized : undefined,
    }));
    // Each version has its own control. Counterbalance version order independently of hint order.
    let controlFailures: string[] | undefined;
    for (let round = 0; round < rounds; round++) {
      const reverse = round % 4 === 1 || round % 4 === 2;
      for (const variant of reverse ? variants.toReversed() : variants) {
        const { cli, plainPlan, coldPlan, reference } = variant;
        const hintFirst = (index + round + Number(history === 'learned')) % 2 === 1;
        const started = performance.now();
        const json = select();
        const selectionMs = Math.round(performance.now() - started);
        assert.equal(json, initial, 'selection changed across trials');
        const r = JSON.parse(node(replay, cli, 'self=.proctor/selection.json', '--run', '--cores', values.cores,
          '--selection-ms', String(selectionMs), ...(hintFirst ? ['--hint-first'] : []), ...(reference ? ['--reference-tag', reference] : [])));
        variant.reference ??= `mutator:${r.trial}:full`;
        assert.deepEqual(frozen(), before, 'coverage or timing history changed during replay');
        const records: Kpi[] = read(state + 'kpi.jsonl').trim().split('\n').map(line => JSON.parse(line));
        const control = records.find(k => k.tag === variant.reference)!;
        controlFailures ??= control.failed.toSorted();
        assert.deepEqual(control.failed.toSorted(), controlFailures, 'planners disagree on the control failures');
        // In this isolated checkout the two arms always run last. Cross-check their clocks against the tags.
        const runs: Run[] = r.optimized.units ? readdirSync(file(state + 'runs')).sort().slice(-2)
          .map(id => JSON.parse(read(state + 'runs/' + id + '/result.json'))) : [];
        for (const arm of ['plain', 'hint']) {
          const k = records.find(k => k.tag === `mutator:${r.trial}:${arm}`);
          if (k?.firstFailureMs !== undefined) r[arm].firstFailureMs = k.firstFailureMs;
          if (r.optimized.units) {
            assert(k);
            const run = runs.find(run => Math.abs(run.epochMs - k.startedAt - k.startupMs) <= 1);
            assert(run, 'missing actual batch measurements for ' + arm);
            r[arm].retries = run.batches.flatMap(b => (b.retries ?? []).map(retry => ({
              batch: b.batch.units.map(u => u.path), endMs: Math.round(b.endMs), retryStartMs: Math.round(retry.startMs),
            })));
          }
        }
        const diagnostic = ranks(plainPlan, control.failedUnits, report);
        assert.equal(diagnostic.hits.length, r.optimized.matchedUnits);
        if ('plainRank' in diagnostic && !r.plain.missed.length && !r.plain.extra.length) assert.equal(diagnostic.plainRank, r.plain.firstFailRank);
        console.log(JSON.stringify({ ppr: variant.revision, ...host, fix, direction, history, round, hintFirst, base, files: tests.length, mutation, diagnostic, coldPlan, ...r }));
      }
    }
    apply(false);
  }
}

for (const [index, [fix, revision]] of revisions.entries()) {
  if (fixes.length && !fixes.includes(fix)) continue;
  for (const forward of [false, true]) {
    if (values.direction !== 'both' && values.direction !== (forward ? 'forward' : 'revert')) continue;
    const dir = realpathSync(mkdtempSync(resolve(tmpdir(), 'mutator-history-')));
    try {
      console.error(fix, forward ? 'forward' : 'revert');
      experiment(dir, fix, revision, forward, index + Number(forward));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
