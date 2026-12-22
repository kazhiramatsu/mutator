// Run from a checkout with frozen ppr coverage and an edit applied. See docs/polyproctor.md.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

type Unit = { suite: string; path: string; tests?: string[][]; risk?: number; touched?: boolean };
type Batch = { workers: number; units: Unit[] };
type Plan = {
  batches: Batch[];
  schedule: { batch: Batch; startMs: number }[];
  mutation?: { matchedUnits: number; mixedTies: number };
};
type Kpi = {
  tag?: string; affected: boolean; tests: number; units: number; failed: string[]; firstFailRank?: number;
  scoped?: boolean; bailed: boolean; budget?: object; carried?: number; silentSuites?: string[];
  startupMs: number; verdictMs?: number; wallMs: number; mutation?: Plan['mutation'];
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string', default: 'proctor.self.json' },
    cores: { type: 'string', default: '4' },
    run: { type: 'boolean' },
    'hint-first': { type: 'boolean' },
    'reference-tag': { type: 'string' },
    'baseline-tag': { type: 'string' },
    'selection-ms': { type: 'string', default: '0' },
  },
});
const [cli, input] = positionals;
assert(cli && input && positionals.length === 2 && /^[^=]+=.+/.test(input), 'expected path/to/bin/ppr.mjs SUITE=FILE');
const executable = resolve(cli);
const selectionMs = Number(values['selection-ms']);
assert(Number.isFinite(selectionMs) && selectionMs >= 0);
const config = values.config;
const split = input.indexOf('=');
const selection = readFileSync(input.slice(split + 1), 'utf8');
const report = JSON.parse(selection);
const project = JSON.parse(readFileSync(config, 'utf8')) as { root?: string };
const root = resolve(dirname(config), project.root ?? '.');
const state = join(root, '.proctor', basename(config) === 'proctor.config.json' ? '' : basename(config, '.json'));
const trial = randomUUID();

function invoke(command: 'run' | 'plan', args: string[], tag: string) {
  const result = spawnSync(process.execPath, [executable, command, '--config', config, ...args], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PPR_KPI_TAG: tag },
  });
  if (result.error) throw result.error;
  assert(result.status === 0 || (command === 'run' && result.status === 1), result.stderr || result.stdout);
  return result;
}

function selected(plan: Plan) {
  return plan.batches.flatMap(b => b.units.map(u => JSON.stringify([u.suite, u.path, u.tests, u.risk, u.touched]))).sort();
}

// Compare ordered groups, ignoring permutations of units that ppr starts together.
function starts(plan: Plan) {
  const rows = plan.schedule.flatMap(({ batch, startMs }) => batch.units.map((u, i) => ({
    startMs, wave: Math.floor(i / batch.workers), unit: [u.suite, u.path],
  }))).sort((a, b) => a.startMs - b.startMs || a.wave - b.wave);
  const groups = Map.groupBy(rows, r => JSON.stringify([r.startMs, r.wave]));
  return [...groups.values()].map(group => group.map(r => JSON.stringify(r.unit)).sort());
}

// Retries wait for their batch to finish. Simultaneous starts can hide a different retry boundary.
function batches(plan: Plan) {
  const byJson = (a: unknown, b: unknown) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);
    return left < right ? -1 : left > right ? 1 : 0;
  };
  return plan.batches.map(b => ({
    workers: b.workers, units: b.units.map(u => [u.suite, u.path]).sort(byJson),
  })).sort(byJson);
}

function recorded(tag: string, live?: ReturnType<typeof invoke>): Kpi {
  const rows = readFileSync(join(state, 'kpi.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as Kpi).filter(k => k.tag === tag);
  assert.equal(rows.length, 1, `expected exactly one KPI record for ${tag}`);
  const kpi = rows[0]!;
  if (kpi.silentSuites !== undefined) {
    assert(!kpi.silentSuites.length, `no tests: ${kpi.silentSuites.join(', ')} in ${tag}`);
  } else {
    // Older ppr only printed this diagnostic. A cached KPI alone cannot rule it out.
    assert(live, `missing silentSuites in ${tag}: record a new control with the current ppr`);
    const warning = (live.stdout + '\n' + live.stderr).match(/^no tests: suite .* reported no test.*$/m);
    if (warning) throw new Error(warning[0]);
  }
  assert(live?.status !== 1 || kpi.failed.length, `exit 1 without a test failure in ${tag}`);
  return kpi;
}

function run(name: string, args: string[]): Kpi {
  const tag = `mutator:${trial}:${name}`;
  return recorded(tag, invoke('run', [...args, '--no-record', '--no-learn'], tag));
}

const parallel = ['--cores', values.cores, '--strategy', 'optimized'];
function compare(args: string[], hints: string[]) {
  const plan = (extra: string[]) => JSON.parse(invoke('plan', [...args, '--affected', '--json', ...extra], trial).stdout) as Plan | null;
  const plain = plan([]);
  const hinted = plan(hints);
  if (!plain || !hinted) {
    assert.equal(plain, hinted, 'only one plan is empty');
    return { units: 0, matchedUnits: 0, mixedTies: 0, planChanged: false };
  }
  assert.deepEqual(selected(plain), selected(hinted), 'the evidence changed the selection, filter or risk');
  assert(hinted.mutation, 'expected mutation diagnostics from ppr');
  const batchChange = { plain: batches(plain), hint: batches(hinted) };
  return {
    units: selected(plain).length,
    ...hinted.mutation,
    planChanged: JSON.stringify(starts(plain)) !== JSON.stringify(starts(hinted)),
    ...(JSON.stringify(batchChange.plain) === JSON.stringify(batchChange.hint) ? {} : { batchChange }),
  };
}

function replay(hints: string[]) {
  const sequential = compare(['--cores', '1', '--strategy', 'sequential'], hints);
  const optimized = compare(parallel, hints);
  const summary = { trial, reference: values['reference-tag'], basis: report.basis ?? 'legacy', selectionMs, sequential, optimized };
  if (!values.run) return summary;
  const fullPlan = JSON.parse(invoke('plan', [...parallel, '--json'], trial).stdout) as Plan;
  const full = values['reference-tag'] ? recorded(values['reference-tag']) : run('full', parallel);
  const baseline = values['baseline-tag'] ? recorded(values['baseline-tag']) : undefined;
  for (const k of [full, baseline]) {
    if (k) assert(!k.affected && !k.scoped && !k.bailed && !k.budget && !k.carried &&
      k.tests > 0 && k.units === selected(fullPlan).length, 'the reference must be a full run');
  }
  const preexisting = baseline && full.failed.filter(t => baseline.failed.includes(t));
  const measure = (hint: boolean) => {
    const cost = hint ? selectionMs : 0;
    if (!optimized.units) return { tests: 0, totalMs: cost, missed: full.failed, extra: [] };
    const k = run(hint ? 'hint' : 'plain', [...parallel, '--affected', ...(hint ? hints : [])]);
    assert.equal(k.units, optimized.units);
    assert.equal(k.affected, true);
    assert.deepEqual(k.mutation, hint ? { matchedUnits: optimized.matchedUnits, mixedTies: optimized.mixedTies } : undefined);
    const elapsed = k.failed.length ? k.verdictMs : k.wallMs;
    assert(elapsed !== undefined);
    return {
      tests: k.tests, firstFailRank: k.firstFailRank, startupMs: k.startupMs, verdictMs: k.verdictMs, wallMs: k.wallMs,
      totalMs: cost + k.startupMs + elapsed, missed: full.failed.filter(t => !k.failed.includes(t)),
      extra: k.failed.filter(t => !full.failed.includes(t)),
    };
  };
  const arms = values['hint-first'] ? { hint: measure(true), plain: measure(false) } : { plain: measure(false), hint: measure(true) };
  return { ...summary, full: { tests: full.tests, failures: full.failed.length, preexisting }, ...arms };
}

// Each child opens the file independently. Pin the same bytes that supplied the trial's basis.
const dir = mkdtempSync(join(tmpdir(), 'mutator-replay-'));
try {
  const pinned = join(dir, 'selection.json');
  writeFileSync(pinned, selection);
  console.log(JSON.stringify(replay(['--mutator-selection', input.slice(0, split + 1) + pinned])));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
