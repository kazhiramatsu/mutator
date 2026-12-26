import { type Mutant, relativePath as relative } from '@mizchi/mutator-core';
import { DEFAULT_THRESHOLDS, type Thresholds } from './config.ts';
import { reported, scoreLevel, scorePopulation } from './gate.ts';
import { hasScore } from './status.ts';
import { ACCEPTED_FILE } from './accepted.ts';
import { criticalSummary } from './critical.ts';
import { CHILD_PROCESS_WARNING, POSSIBLY_IN_CHILD_PROCESS, spawningSummary } from './child-process.ts';
import type { KillMatrixAnalysis } from './kill-matrix.ts';
import type { Report, ReportEntry } from './run.ts';

const ORDER = ['Killed', 'Timeout', 'RuntimeError', 'Survived', 'NoCoverage', 'CompileError', 'Ignored', 'Pending'] as const;

const MAX_LISTED = 20;

/**
 * Where the tests stopped short of an undetected mutant, in the order a fault must pass
 * (reach, infect, reveal); each calls for a different fix.
 */
export type Gap = 'notDetected' | 'notInfected' | 'notReached';

const GAPS: readonly { gap: Gap; heading: string; title: string; criticalTitle: string }[] = [
  // Its value changes (or could not be checked) and no assertion notices: strengthen an assertion.
  { gap: 'notDetected', heading: 'not detected - tests run it, but none fails:', title: 'Mutant not detected', criticalTitle: 'Critical mutant not detected' },
  // Reached only with inputs it does not change: add an input (a boundary value, another case).
  { gap: 'notInfected', heading: 'not infected - tests run it, but never with a value it changes:', title: 'Mutant not infected', criticalTitle: 'Critical mutant not infected' },
  // No test runs it: add a test case.
  { gap: 'notReached', heading: 'not reached - no test runs it:', title: 'Mutant not reached', criticalTitle: 'Critical mutant not reached' },
];

/** Why a changed test file that the runner does not collect matters. */
export function uncollectedMessage(file: string): string {
  return `${file} changed, but the test runner does not collect it: it kills nothing, so mutants only it would kill are reported as undetected (check the runner's include patterns, projects or env-based filters)`;
}

/** Why tests that reach no mutant point at the setup rather than at missing tests. */
export const NO_COVERAGE_MESSAGE =
  'the tests ran but reached no mutant: check that `include` matches the code they run (with Playwright: the Vite plugin and the fixture import), rather than writing tests';

/** Why a skipped test in the change matters. */
export function skippedMessage(s: { file: string; line: number; text: string }): string {
  return `${s.file}:${s.line} skips a test in the change, so it checks nothing: ${oneLine(s.text)}`;
}

export function gapOf(e: ReportEntry): Gap | undefined {
  if (e.status === 'NoCoverage') return 'notReached';
  if (e.status === 'Survived') return e.reason === 'notInfected' ? 'notInfected' : 'notDetected';
  return undefined;
}

export function formatSummary(report: Report, root: string, thresholds: Thresholds = DEFAULT_THRESHOLDS): string {
  const diff = report.scope === 'diff';
  const main = diff ? report.entries.filter((e) => e.focus === 'diff') : report.entries;
  const rechecked = report.entries.filter((e) => e.focus === 'recheck');
  const counts = new Map<string, number>();
  for (const e of main) counts.set(e.status, (counts.get(e.status) ?? 0) + 1);
  const notInfected = main.filter((e) => gapOf(e) === 'notInfected').length;
  const reused = report.entries.filter((e) => e.source === 'reuse').length;
  const total = `executed ${report.executed}, reused ${reused}`;
  const lines = [
    ...(report.shard ? [`shard: ${report.shard.index}/${report.shard.total} (score covers this shard)`] : []),
    diff
      ? `mutants: ${main.length} ${report.selection === 'only' ? 'selected with --only' : 'in the diff'}${rechecked.length ? `, ${rechecked.length} rechecked` : ''} (${report.entries.length} in total; ${total})`
      : `mutants: ${report.entries.length} (${total})`,
    ORDER.filter((s) => counts.has(s))
      .map((s) => `${s} ${counts.get(s)}${s === 'Survived' && notInfected ? ` (${notInfected} not infected)` : ''}`)
      .join(' · '),
    `score${report.selection === 'only' ? ' (selected)' : report.scope === 'diff' ? ' (changed code)' : ''}: ${hasScore(scorePopulation(report)) ? `${(report.score * 100).toFixed(1)}% [${scoreLevel(report.score, thresholds)}]` : 'n/a (no mutants to score)'}${report.scope !== 'diff' && counts.get('Pending') ? ` (excluding ${counts.get('Pending')} pending)` : ''}  (${(report.durationMs / 1000).toFixed(1)}s)`,
  ];
  const notRun = [
    ...(report.notRun.sampled ? [`${report.notRun.sampled} sampled out (--mutants-per-line)`] : []),
    ...(report.notRun.budget ? [`${report.notRun.budget} over the time budget (--time-budget)`] : []),
  ];
  if (notRun.length > 0) lines.push(`not run: ${notRun.join(', ')}`);
  if (report.runtimeErrorRetries) lines.push(`runtime errors re-run to confirm them: ${report.runtimeErrorRetries.retried} (${report.runtimeErrorRetries.confirmed} failed again)`);
  if (report.timeoutRetries) lines.push(`timeouts re-run with a longer budget: ${report.timeoutRetries.retried} (${report.timeoutRetries.confirmed} timed out again)`);
  if (report.noCoverage) lines.push(`warning: ${NO_COVERAGE_MESSAGE}`);
  for (const file of report.uncollectedTests ?? []) lines.push(`warning: ${uncollectedMessage(file)}`);
  for (const s of report.skippedTests ?? []) lines.push(`warning: ${skippedMessage(s)}`);
  const spawning = report.childProcessTests ?? [];
  if (spawning.length > 0) lines.push(`warning: ${CHILD_PROCESS_WARNING}:`, ...spawningSummary(spawning).map((line) => `  ${line}`));
  const equivalent = main.filter((e) => e.reason?.startsWith('equivalent:')).length;
  if (equivalent > 0) lines.push(`equivalent by types: ${equivalent}`);
  const accepted = main.filter((e) => e.accepted !== undefined).length;
  if (accepted > 0) lines.push(`accepted: ${accepted} undetected mutant${accepted === 1 ? '' : 's'} (${ACCEPTED_FILE})`);
  const critical = criticalSummary(report);
  if (critical) {
    const { detected, undetected, accepted, notRun } = critical;
    const run = detected.length + undetected.length;
    const score = run === 0 ? '-' : `${((detected.length / run) * 100).toFixed(1)}%`;
    lines.push(`critical regions: ${score} (${detected.length} detected, ${undetected.length} undetected, ${accepted.length} accepted${notRun.length ? `, ${notRun.length} not run` : ''})`);
  }
  // Undetected critical mutants fail the gate on their own: listed first, and only there.
  const listedCritical = new Set(critical?.undetected.map((e) => e.mutant.key));
  const rest = (entries: readonly ReportEntry[]) => entries.filter((e) => !listedCritical.has(e.mutant.key));
  const childProcess = new Set(report.childProcessMutants);
  list(lines, 'undetected in critical regions - kill or accept each:', critical?.undetected ?? [], root);
  const spawned = critical?.undetected.filter((e) => childProcess.has(e.mutant.key)).length ?? 0;
  if (spawned > 0) lines.push(`  (${spawned} ${POSSIBLY_IN_CHILD_PROCESS}: they still count, critical code must be tested in process)`);
  for (const { gap, heading } of GAPS) list(lines, heading, rest(main).filter((e) => gapOf(e) === gap && !childProcess.has(e.mutant.key)), root);
  list(lines, `${POSSIBLY_IN_CHILD_PROCESS} - no in-process test detects it:`, rest(main).filter((e) => gapOf(e) && childProcess.has(e.mutant.key)), root);
  list(lines, 'killed before, undetected now (their killing test is gone):', rest(rechecked).filter((e) => gapOf(e)), root);
  if (critical?.accepted.length) {
    lines.push('', 'accepted in critical regions:');
    for (const e of critical.accepted) lines.push(`  ${location(e, root)}  ${changeLine(e.mutant)}  (${e.accepted})`);
  }
  const { killed = [], stale = [], compileError = [] } = report.acceptance ?? {};
  const detected = new Set(killed);
  list(lines, `accepted, but detected now - remove from ${ACCEPTED_FILE}:`, report.entries.filter((e) => detected.has(e.mutant.key)), root, 'acceptance.killed in --reporter agent');
  const noLongerTypes = new Set(compileError);
  list(lines, `accepted, but it no longer type-checks - remove from ${ACCEPTED_FILE} or update its type:`, report.entries.filter((e) => noLongerTypes.has(e.mutant.key)), root, 'acceptance.compileError in --reporter agent');
  if (stale.length > 0) lines.push('', `accepted, but the mutant no longer exists - remove from ${ACCEPTED_FILE}:`, ...stale.map((key) => `  ${key}`));
  if (report.killMatrix) killMatrixSection(lines, report.killMatrix);
  if (report.regressions?.length) lines.push('', 'detection regressed - unchanged code was detected before, review the tests:', ...report.regressions.slice(0, MAX_LISTED).map((r) => {
    const detectors = [...r.previousKillers, ...(r.previousFiles ?? [])];
    return `  ${r.key}  ${r.status}, previously killed${detectors.length ? ' by ' + detectors.join(', ') : ' (detector unknown)'}`;
  }));
  return lines.join('\n');
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function killMatrixSection(lines: string[], k: KillMatrixAnalysis): void {
  const { full, timeout, incomplete } = k.mutants;
  const excluded = [...(timeout ? [`${timeout} timed out`] : []), ...(incomplete ? [`${incomplete} without one (not run, killed with early exit, or a test file failing to load)`] : [])];
  lines.push('', `kill matrix: ${plural(full, 'mutant')} with a full matrix, ${plural(k.tests, k.observations ? 'collected test' : 'covering test')}${excluded.length ? `; excluded: ${excluded.join(', ')}` : ''}`);
  const section = (heading: string, items: readonly string[]) => {
    if (items.length === 0) return;
    lines.push('', heading, ...items.slice(0, MAX_LISTED).map((item) => `  ${item}`));
    if (items.length > MAX_LISTED) lines.push(`  … ${items.length - MAX_LISTED} more (see --reporter json or agent)`);
  };
  section('detects nothing - covers mutants, but kills none of them:', k.noKills);
  section('no viable mutant reached - detection power is not measured:', (k.observations ?? []).filter((o) => o.status === 'notReached').map((o) => o.test));
  section('measurement incomplete - no conclusion about detection power:', (k.observations ?? []).filter((o) => o.status === 'incomplete').map((o) => o.test));
  section(
    'subsumed - another test kills every mutant it kills, and more:',
    k.subsumed.map(({ test, kills, by }) => `${test}  subsumed by ${by[0]}${by.length > 1 ? ` (+${by.length - 1} more)` : ''}  (${plural(kills, 'kill')})`),
  );
  section('duplicates - the same kill set:', k.duplicates.map(({ tests, kills }) => `${tests.join(' = ')}  (${plural(kills, 'kill')})`));
}

/** Each entry ends with its key, for `mutator accept` and `--only`. `more`: where the entries past MAX_LISTED can be read. */
function list(lines: string[], heading: string, entries: readonly ReportEntry[], root: string, more = '--reporter json or html'): void {
  if (entries.length === 0) return;
  lines.push('', heading);
  for (const e of entries.slice(0, MAX_LISTED)) {
    lines.push(`  ${location(e, root)}  ${e.status.padEnd(10)} ${changeLine(e.mutant)}  ${e.mutant.key}`);
  }
  if (entries.length > MAX_LISTED) lines.push(`  … ${entries.length - MAX_LISTED} more (see ${more})`);
}

/**
 * GitHub Actions workflow commands for undetected mutants, titled by gap (errors in critical regions). Unreached code is
 * annotated only with --since (critical ones always): over a whole project it would bury the rest.
 */
export function formatAnnotations(report: Report, root: string): string {
  const titles = new Map(GAPS.map((g) => [g.gap, g]));
  const childProcess = new Set(report.childProcessMutants);
  // Undetected critical mutants fail the run: errors, so the PR shows which ones.
  const critical = new Set(report.criticalMutants);
  const uncollected = (report.uncollectedTests ?? []).map((file) => `::warning file=${file},title=Test file not collected::${uncollectedMessage(file)}`);
  const skipped = (report.skippedTests ?? []).map((s) => `::warning file=${s.file},line=${s.line},title=Skipped test::${skippedMessage(s)}`);
  const mutants = reported(report)
    .flatMap((e) => {
      const gap = gapOf(e);
      if (!gap || (gap === 'notReached' && report.scope !== 'diff' && !critical.has(e.mutant.key))) return [];
      const { start, end } = e.mutant.location;
      const message = `${e.mutant.mutator}: ${changeLine(e.mutant)} (${childProcess.has(e.mutant.key) ? `${POSSIBLY_IN_CHILD_PROCESS}; ` : ''}if equivalent: mutator accept ${e.mutant.key} --reason ...)`;
      const level = critical.has(e.mutant.key) ? 'error' : 'warning';
      const title = critical.has(e.mutant.key) ? titles.get(gap)!.criticalTitle : titles.get(gap)!.title;
      return [`::${level} file=${relative(root, e.mutant.file)},line=${start.line},col=${start.column + 1},endLine=${end.line},endColumn=${end.column + 1},title=${title}::${message}`];
    });
  return [...uncollected, ...skipped, ...mutants].join('\n');
}

function location(e: ReportEntry, root: string): string {
  return `${relative(root, e.mutant.file)}:${e.mutant.location.start.line}:${e.mutant.location.start.column + 1}`;
}

/** Characters of a long side shown before its difference. */
const CONTEXT = 20;

/** `original -> replacement` on one line. A side over 60 characters is cut around the first difference, which would not show otherwise. */
export function changeLine({ original, replacement }: Pick<Mutant, 'original' | 'replacement'>): string {
  const max = 60;
  const before = flat(original);
  const after = flat(replacement);
  // LogicalOperator wraps its replacement and the operands in parentheses: compare behind the added ones.
  const added = Math.max(0, leadingParens(after) - leadingParens(before));
  let same = 0;
  while (same < before.length && before[same] === after[same + added]) same++;
  const around = (text: string, difference: number) =>
    text.length > max && difference > max - CONTEXT ? `…${oneLine(text.slice(boundary(text, difference - CONTEXT)), max - 1)}` : oneLine(text, max);
  return `${around(before, same)} -> ${around(after, same + added)}`;
}

const flat = (text: string) => text.replace(/\s+/g, ' ');
const leadingParens = (text: string) => text.length - text.replace(/^\(+/, '').length;

export function oneLine(text: string, max = 60): string {
  const line = flat(text);
  return line.length > max ? `${line.slice(0, boundary(line, max - 1))}…` : line;
}

/** `index`, or the one before it when it would split a surrogate pair (an emoji). */
const boundary = (text: string, index: number) => (index > 0 && text.codePointAt(index - 1)! > 0xffff ? index - 1 : index);
