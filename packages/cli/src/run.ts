import { existsSync, realpathSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import {
  type InstrumentOptions,
  type KillAttribution,
  type Mutant,
  type MutantStatus,
  type ResultReason,
  type SelectMode,
  type TestInfo,
  buildCallGraph,
  hash,
  plan,
  relatedScopes,
  selectPerLine,
  testFileOf,
  testFingerprint,
  toResult,
  relativePath as relative,
} from '@mizchi/mutator-core';
import { applyAcceptance, staleJudge } from './accepted.ts';
import { formatBaselineFailure } from './baseline.ts';
import { type Shard, keysHash, ownsMutant, validateShard } from './ci-shard.ts';
import { Checkpoint } from './checkpoint.ts';
import { ConfigError } from './config.ts';
import type { MutationProgress } from './progress.ts';
import type { RunEstimate } from './estimate.ts';
import { type SpawningTest, childProcessReach, isFile, possiblyInChildProcess } from './child-process.ts';
import { type CliSnapshot, type DryRunPlan, type MergedDryRun, mergeDryRun, planDryRun, testFileHashes } from './coverage-cache.ts';
import { executeJobs } from './execute.ts';
import { changedFiles, mergeBase, runGit } from './git.ts';
import { type KillMatrixAnalysis, analyzeKillMatrix } from './kill-matrix.ts';
import type { PluginSpec } from './plugins.ts';
import { SNAPSHOT_VERSION, buildSnapshot, environmentFiles, environmentHash, legacyComparison, mutationSettings } from './reuse.ts';
import { type Runner, createRunnerSession } from './runner.ts';
import { collectSources, importResolver, resolveSetup } from './setup.ts';
import { changesSince, diffTouched, sinceFocus, skippedInDiff, uncollectedTests } from './since.ts';
import { publishSnapshot, readSnapshot, writeSnapshot } from './snapshot.ts';
import { snapshotFiles } from './snapshot-store.ts';
import { score } from './status.ts';
import { type Job, applyTypecheck, classifyPlan, settleByTypecheck } from './tally.ts';
import type { TimeoutRetries } from './timeout-retry.ts';
import { type DetectionRegression, type SelectionReason, type TestChanges, changedTestIds, compareTests, priorDetectionsOf, reviewDetections, reviewTestChanges, testChangeSelection } from './test-impact.ts';
import { type EarlyTypecheck, type StreamedTypecheck, type TypecheckResult, TS_FILE, namedTsconfig, startTypecheck, streamTypecheck, typecheckJobs } from './typecheck.ts';

export interface RunOptions {
  root: string;
  /** Globs (relative to root) of sources to mutate. */
  include?: readonly string[];
  exclude?: readonly string[];
  /** Git ref: only mutants inside `git diff <since>` (plus mutants covered by changed tests) are executed. */
  since?: string;
  /** With --since, also select mutants reached or imported by added, edited or removed tests. */
  includeTestChanges?: boolean;
  scope?: SelectMode;
  snapshotPath?: string;
  /** Store validated snapshots in Git's common directory, shared by worktrees. */
  sharedCache?: boolean;
  /** Test runner (default 'auto': see `detectRunner`). */
  runner?: Runner | 'auto';
  /** Vitest config file. */
  configFile?: string;
  /** Jest config file. */
  jestConfigFile?: string;
  /** bunfig.toml for Bun's test runner. */
  bunConfigFile?: string;
  /** Playwright config file. */
  playwrightConfigFile?: string;
  /** Experimental Chromium V8 source coverage, dry runs only. */
  playwrightSourceCoverage?: boolean;
  timeoutFactor?: number;
  timeoutMs?: number;
  /**
   * Experimental: only invalidate survivors whose function is connected to a changed
   * function in the static call graph. Faster after edits, but unsound when values
   * flow between functions through test code.
   */
  callGraph?: boolean;
  /**
   * Type-check planned mutants with the project's TypeScript first; those that do not
   * compile become `CompileError` and are not run. `'auto'` (default): when the
   * project has `typescript` and a tsconfig.json.
   */
  typecheck?: boolean | 'auto';
  /** The tsconfig mutants are type-checked with, absolute or relative to the root (default: `tsconfig.json`). */
  typecheckTsconfig?: string;
  /** Plugin modules (paths relative to root, package names) or plugin / mutator objects. */
  plugins?: readonly PluginSpec[];
  /** Mutators to skip, built-in or custom, by name. */
  excludedMutators?: readonly string[];
  /**
   * Weak mutation (default true): the dry run records which tests reach a mutant with a
   * different value; covered mutants no test infects are decided Survived without running.
   */
  weakMutation?: boolean;
  /** Skip coarse mutants with a finer mutant inside (`solitary` skips). */
  skipSubsumed?: boolean;
  /** Skip mutants that likely hang a loop. */
  skipHangs?: boolean;
  /** Subsumption-minimal relational operator set. */
  minimalRelational?: boolean;
  /** Opt-in mutators to run. */
  enabledMutators?: readonly string[];
  /** Mutant key -> reason: undetected mutants judged equivalent; reported `Ignored` (the cache keeps the verdict). */
  accepted?: ReadonlyMap<string, string>;
  /**
   * Mutant key -> source file (relative to root) of the accepted mutants. An entry of a file this
   * run does not mutate (`include`) is not reported stale while the file exists.
   */
  acceptedFiles?: ReadonlyMap<string, string>;
  /** Run and report only these mutant keys (within --since, if given), e.g. to re-check survivors after adding a test. */
  only?: ReadonlySet<string>;
  /** Arid node suppression (logging-only code); `false` disables it. */
  arid?: InstrumentOptions['arid'];
  /** Collect coverage from every test file. Also refresh verdicts on Jest, which cannot track test helpers. */
  fullDryRun?: boolean;
  /** Stop before the first mutant run: the mutants to run stay Pending, for later runs or the shards, which start from this snapshot. */
  dryRunOnly?: boolean;
  /** Parallel runner sessions running mutants (default: half the CPUs). */
  concurrency?: number;
  /** Total active test workers across all sessions in this invocation. */
  maxWorkers?: number;
  /** CI partition of mutant keys; stable across machines, cache state and test timings. */
  shard?: Shard;
  /** Run at most this many mutants per source line (see `selectPerLine`); the rest are Pending. */
  mutantsPerLine?: number;
  /** Seconds from the start of the run after which no further mutant is type-checked and no new mutant run starts; the rest are Pending. */
  timeBudget?: number;
  /**
   * Measure the kill matrix: mutants run every covering test without early exit, so `killedBy`
   * lists every test that fails; the report then lists tests that detect nothing or are subsumed.
   */
  killMatrix?: boolean;
  /** Large runs emit progress until execution ends (undefined). */
  onProgress?: (state: MutationProgress | undefined) => void;
  log?: (message: string) => void;
}

export interface ReportEntry {
  mutant: Mutant;
  status: MutantStatus;
  /**
   * run: executed now, reuse: taken from the snapshot, skipped: needed a run but was not
   * run (outside --since, sampled out by mutantsPerLine, or over the time budget).
   */
  source: 'run' | 'reuse' | 'static' | 'skipped';
  killedBy: string[];
  /** Splits a Killed verdict with file-level observations into tests, files and load errors. */
  attribution?: KillAttribution;
  /** Tests that executed the mutant in the (merged) coverage run. */
  coveredBy: string[];
  /**
   * With --since: `diff` for a mutant inside the diff, `recheck` for one outside it that was
   * killed before but whose killing tests are all gone. Other entries are context, not reported.
   */
  focus?: 'diff' | 'recheck';
  /**
   * Decided without running. `notInfected`: Survived, no covering test reaches it with a value
   * it changes. `equivalent: ...`: Ignored, proven equivalent by types.
   */
  reason?: ResultReason;
  /** Undetected but accepted (mutator.accepted.json), with the recorded reason; the status is then `Ignored`. */
  accepted?: string;
  /** With `accepted`: the verdict that `Ignored` replaces. */
  acceptedFrom?: MutantStatus;
  /** Killed without early exit (--kill-matrix): `killedBy` lists every covering test that fails. */
  matrix?: true;
}

export interface Report {
  shard?: Shard;
  /** Hash of the sources, tests, settings, selection and accepted mutants: the same in all shards of a run. */
  fingerprint?: string;
  /** Hash of every mutant's key, before sharding. */
  allMutants?: string;
  /** Content hashes of the test files and of the helpers they are known to import: a cache can know more of these than another shard's. */
  testInputs?: Record<string, string>;
  /** Estimate made after baseline and type checking, before mutant execution. */
  estimate?: RunEstimate;
  entries: ReportEntry[];
  executed: number;
  /** Test files (relative) whose coverage was collected in this run; the rest came from the snapshot. */
  dryRunFiles: string[];
  /** detected / (detected + undetected), ignoring Ignored and Pending */
  score: number;
  /** `diff`: with --since the score covers only mutants inside the diff (`focus: 'diff'`). */
  scope: 'all' | 'diff';
  durationMs: number;
  /**
   * Runs (or shards) that ran out of time and were re-run once with a longer budget;
   * `confirmed`: those that timed out again. Absent when none was re-run.
   */
  timeoutRetries?: TimeoutRetries;
  /** RuntimeErrors re-run to confirm them; `confirmed`: failed the same way again. */
  runtimeErrorRetries?: TimeoutRetries;
  /** Mutants that needed a run but were left Pending: sampled out (mutantsPerLine) or over the time budget. */
  notRun: { sampled: number; budget: number };
  /** With --since: changed test files (relative) the runner does not collect. */
  uncollectedTests?: string[];
  /** Tests ran, yet no mutant was reached: the instrumentation or `include` is likely wrong, not the tests. */
  noCoverage?: true;
  /** With --since: skipped or todo tests on the changed lines of test files (they check nothing). */
  skippedTests?: { file: string; line: number; text: string }[];
  /**
   * With accepted mutants: those detected now (their entry can go), those that no longer
   * type-check, and entries whose mutant no longer exists. Entries of files outside the run are
   * in neither list.
   */
  acceptance?: { killed: string[]; stale: string[]; compileError: string[] };
  /** `only`: the reported mutants were selected with `only` (`scope` is then `diff`). */
  selection?: 'only';
  /** `only` keys that match no mutant (a typo, or code that changed). */
  unknownKeys?: string[];
  /** Tests whose child process runs a project file (spawned in the dry run), with the command. */
  childProcessTests?: SpawningTest[];
  /** Undetected mutants in files those child processes may load: possibly reached there, not counted by --fail-on-survived. */
  childProcessMutants?: string[];
  /** Mutants in critical regions (config globs or `// mutator-critical`): each must be killed or accepted. Set by the CLI. */
  criticalMutants?: string[];
  /** With --kill-matrix: tests that kill nothing or are subsumed, over the mutants with a full matrix. */
  killMatrix?: KillMatrixAnalysis;
  selectionReasons?: SelectionReason[];
  /** Previously Killed mutants in unchanged code that are undetected now. */
  regressions?: DetectionRegression[];
  testChanges?: TestChanges;
  comparison?: 'available' | 'unavailable';
}

export class BaselineError extends Error {}


/**
 * Vitest reports a worker that dies after its run was abandoned (e.g. a timed-out
 * mutant that keeps allocating until the worker runs out of memory) as an
 * unhandled 'error' event. That run already has a verdict, so it must not abort
 * the whole mutation run; any other uncaught exception stays fatal.
 */
function guardWorkerExits(log: (message: string) => void): () => void {
  const onUncaught = (error: Error) => {
    if (error instanceof Error && error.message.startsWith('Worker exited unexpectedly')) {
      log(`ignored a crashed test worker (likely a mutant exhausting memory): ${error.message}`);
      return;
    }
    process.off('uncaughtException', onUncaught);
    throw error;
  };
  process.on('uncaughtException', onUncaught);
  return () => process.off('uncaughtException', onUncaught);
}

/**
 * Tests may spawn the project's CLIs by name (as `npm run` / `npx` allow); make
 * `<root>/node_modules/.bin` visible like those launchers do. Returns a restore function.
 */
export function exposeProjectBin(root: string, env: NodeJS.ProcessEnv = process.env): () => void {
  const bin = join(root, 'node_modules', '.bin');
  const original = env.PATH;
  const entries = (original ?? '').split(delimiter);
  if (!existsSync(bin) || entries.includes(bin)) return () => {};
  env.PATH = [bin, ...entries.filter(Boolean)].join(delimiter);
  return () => {
    if (original === undefined) delete env.PATH;
    else env.PATH = original;
  };
}

export async function runMutation(options: RunOptions): Promise<Report> {
  const started = performance.now();
  const shard = options.shard && validateShard(options.shard);
  const owns = (key: string) => !shard || ownsMutant(key, shard);
  // Vite resolves junctions and Windows 8.3 names before transforming modules.
  // Scan and instrument from that same root so include filters and mutant keys agree.
  const root = realpathSync.native(resolve(options.root));
  const log = options.log ?? (() => {});
  // From the real root, as mutationSettings resolves it: the checker and the cache key read the same file.
  const named = namedTsconfig({ ...options, root });
  const tsconfig = named === undefined ? undefined : resolve(root, named);
  // A missing tsconfig.json turns the type check off (`auto`): a named file that is missing is a mistake, also when it names the default.
  if (tsconfig !== undefined && !isFile(tsconfig)) throw new ConfigError(`typecheck tsconfig not found: ${tsconfig}`);
  const { files, plugins, arid, instrumentOptions, runner, sessionOptions } = await resolveSetup(root, options, log);
  const session = await createRunnerSession(runner, sessionOptions);
  // In a Bun project, Bun's checker may find the type errors (see createTypeChecker).
  const preferBun = runner === 'bun';
  const sessions = [session];
  const unguard = guardWorkerExits(log);
  const restorePath = exposeProjectBin(root);
  let early: EarlyTypecheck | undefined;
  let stream: StreamedTypecheck | undefined;
  let checkpoint: Checkpoint | undefined;
  try {
    const testFileList = (await session.testFiles()).map((f) => relative(root, f));
    const { mutants, sources, graphSources, sourceHashes } = collectSources(root, files, instrumentOptions);
    const mutated = new Set(files.map((f) => relative(root, f)));
    const envFiles = environmentFiles(root, session.configFiles().map((f) => relative(root, f)));
    const envHash = environmentHash(root, mutationSettings({ ...options, root }, { runner, arid, plugins }), envFiles);
    const paths = snapshotFiles(root, options, envHash);
    const snapshotPath = paths[0]!;
    const readFirst = (candidates: readonly string[]): CliSnapshot | undefined => {
      for (const path of candidates) {
        const snapshot = readSnapshot(path, root) as CliSnapshot | undefined;
        if (snapshot) return snapshot;
      }
      return undefined;
    };
    // Only the current version may supply execution, coverage or type-check caches.
    const ifValid = (snapshot: CliSnapshot | undefined) =>
      snapshot?.toolVersion === SNAPSHOT_VERSION && snapshot.envHash === envHash && snapshot.index !== undefined ? snapshot : undefined;
    const previous = readFirst(paths);
    const own = ifValid(previous);
    // A shard also starts from the unsharded snapshot, which it only reads: one job can collect the coverage for all of them.
    const { shard: _shard, ...unsharded } = options;
    const previousWhole = shard && !options.snapshotPath ? readFirst(snapshotFiles(root, unsharded, envHash)) : undefined;
    const whole = ifValid(previousWhole);
    // The previous snapshot when it can be reused; every consumer of its verdicts below goes through this.
    const reusable = own ?? whole;
    const known = [own, whole, legacyComparison(previous, envHash), legacyComparison(previousWhole, envHash)].filter((snapshot) => snapshot !== undefined);
    const comparison = known[0];
    // Jest cannot tell whether an untracked helper changed the outcome of a test that
    // still covers the same mutants. An explicit refresh must execute those mutants again.
    const refreshVerdicts = runner === 'jest' && options.fullDryRun;
    const previousVerdicts = refreshVerdicts ? undefined : reusable;
    if (!previous && !whole && !options.snapshotPath && (options.include !== undefined || options.exclude !== undefined)) {
      const { include: _include, exclude: _exclude, ...unscoped } = options;
      const defaults = snapshotFiles(root, unscoped, envHash);
      if (paths[0] !== defaults[0] && defaults.some((path) => existsSync(path))) {
        log('no cached results for this --include/--exclude selection: each selection keeps its own snapshot (.mutator/scopes/), so this run starts cold');
      }
    }
    const planFrom = (snapshot: CliSnapshot | undefined) => {
      // Hash each test file with the helpers it imported last time: editing a helper re-collects the file.
      const testFiles = testFileHashes(root, testFileList, snapshot?.deps ?? {}, mutated, { reads: snapshot?.reads ?? {}, env: snapshot?.env ?? {} });
      return { snapshot, testFiles, dryPlan: planDryRun({ root, previous: snapshot, valid: snapshot !== undefined, testFiles, sources, resolve: importResolver(files), owns }) };
    };
    // Verdicts are judged by what changed since they were cached; coverage may come from a newer snapshot.
    const fromVerdicts = planFrom(reusable);
    const start = own && whole ? fewerFiles(fromVerdicts, planFrom(whole)) : fromVerdicts;
    const { snapshot: collected, testFiles } = start;
    let { dryPlan } = start;
    const { dryPlan: affected } = fromVerdicts;
    const typecheckCache = own?.typecheck ?? whole?.typecheck;
    // A dry run for all shards leaves the type check to them: each checks only the mutants it runs.
    const typechecking = options.dryRunOnly ? false : options.typecheck ?? 'auto';
    if (dryPlan.all && !options.fullDryRun && options.include?.length && session.relatedTestFiles) {
      const related = await session.relatedTestFiles(files);
      if (related) {
        const selected = related.map((file) => relative(root, file));
        dryPlan = { all: false, files: selected, stale: selected, impacted: [] };
      }
    }
    const collectFiles = dryPlan.all || options.fullDryRun ? undefined : dryPlan.files;
    const dryFiles = new Set(collectFiles ?? Object.keys(testFiles));
    log(`dry run: ${dryFiles.size}/${Object.keys(testFiles).length} test files, ${files.length} source files`);
    // Mutants inside the diff need a type check whatever the dry run finds: start it now,
    // off this thread, so it overlaps the dry run.
    const lines = options.since ? changesSince(root, options.since).lines : undefined;
    const touched = lines && diffTouched(root, lines, mutants, options.scope ?? 'node');
    const uncollected = lines && uncollectedTests([...lines.keys()], new Set(testFileList), (f) => session.excludesTestFile?.(join(root, f)) ?? false);
    const skipped = lines && skippedInDiff(root, lines);
    // Sampled over every mutant, not only those needing a run: the choice must not depend on the cache.
    const sampled = options.mutantsPerLine !== undefined ? selectPerLine(mutants, options.mutantsPerLine) : undefined;
    early = touched && typechecking !== false ? startTypecheck(root, mutants.filter((m) => owns(m.key) && m.ignored === undefined && TS_FILE.test(m.file) && touched.has(m.key) && (!sampled || sampled.has(m.key))), { cache: typecheckCache, preferBun, tsconfig }) : undefined;
    const dryStarted = performance.now();
    const dry = await session.dryRun(collectFiles?.map((f) => join(root, f)));
    const dryRunMs = performance.now() - dryStarted;
    if (dryFiles.size > 0) log(`dry run finished in ${(dryRunMs / 1000).toFixed(1)}s`);
    if (dry.failed.length > 0) throw new BaselineError(formatBaselineFailure(dry, root));
    const merged = mergeDryRun({ root, previous: collected, dry, dryFiles, testFiles, mutants });
    // Re-hash with the dependencies just observed, and derive test fingerprints from the file hashes.
    const finalTestFiles = testFileHashes(root, testFileList, Object.fromEntries(merged.deps), mutated, { reads: Object.fromEntries(merged.reads), env: Object.fromEntries(merged.env) });
    for (const test of merged.tests) {
      const file = testFileOf(test.id);
      if (dryFiles.has(file)) test.fingerprint = testFingerprint(finalTestFiles[file]!, test.id);
    }
    session.useTestIndex(merged.index);

    const entries = plan({
      mutants,
      tests: merged.tests,
      coverage: merged.coverage,
      staticKeys: merged.staticKeys,
      staticTests: staticTestsOf(merged),
      infection: { infected: infectingTests(merged), observed: new Set(merged.tests.map((t) => t.id)) },
      previous: previousVerdicts,
      toolVersion: SNAPSHOT_VERSION,
      envHash,
      ...(options.callGraph ? { related: relatedScopes(buildCallGraph(graphSources, importResolver(files))) } : {}),
      ...(affected.all ? {} : { affected: { tests: new Set([...testsOf(merged.tests, new Set(affected.stale)), ...(affected.affectedTests ?? [])]), scopes: new Set(affected.impacted) } }),
      options: { ...(options.timeoutFactor ? { timeoutFactor: options.timeoutFactor } : {}), ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) },
      ...(options.killMatrix ? { killMatrix: true } : {}),
    });

    const diffFiles = options.includeTestChanges && options.since ? new Set(changedFiles(root, options.since, { untracked: true })) : undefined;
    const priorDetections = priorDetectionsOf(known, mutants);
    const priorSelection: SelectionReason[] = [
      ...(comparison?.testReview?.selection ?? []),
      ...priorDetections.map((r) => ({ key: r.key, reason: 'changedTest' as const, tests: r.previousKillers })),
    ];
    const changedTests = comparison ? changedTestIds(comparison.tests, merged.tests) : new Set<string>();
    if (diffFiles) {
      const helpers = new Set([...diffFiles].filter((file) => !mutated.has(file)));
      const ids = [...merged.tests.map((t) => t.id), ...(comparison?.tests.map((t) => t.id) ?? []), ...priorSelection.flatMap((s) => s.tests)];
      for (const id of ids) {
        const file = testFileOf(id);
        if (diffFiles.has(file) || (merged.deps.get(file) ?? []).some((dep) => helpers.has(dep))) changedTests.add(id);
      }
    }
    const selectionReasons = diffFiles ? testChangeSelection({
      root, mutants, coverage: merged.coverage, previous: comparison?.results ?? [], deps: merged.deps,
      changed: changedTests,
      prior: priorSelection,
    }) : [];
    const testChanges = diffFiles && comparison ? reviewTestChanges(comparison.tests, merged.tests, diffFiles, comparison.testReview?.tests)
      : comparison ? compareTests(comparison.tests, merged.tests) : undefined;
    const selected = touched && new Set([...touched, ...selectionReasons.map((r) => r.key)]);
    const since = selected ? sinceFocus(selected, comparison?.results ?? [], merged.tests, priorDetections) : undefined;
    const unknownKeys = options.only ? [...options.only].filter((k) => !mutants.some((m) => m.key === k)) : [];
    const inScope = options.only ? selectOnly(options.only, since, mutants) : since;
    const assigned = shard ? entries.filter((e) => owns(e.mutant.key)) : entries;
    if (shard) log(`shard ${shard.index}/${shard.total}: ${assigned.length}/${mutants.length} mutants`);
    const { tally, jobs, notInfected, noCoverage: unreached } = classifyPlan(assigned, merged.coverage, inScope, sampled);
    const { report, results, notRun } = tally;
    const undecided = [...notInfected, ...unreached].map((i) => report[i]!.mutant);
    // Only mutants still to decide reach the type checker (sampled-out ones are already Pending),
    // within the time budget: those it does not reach stay Pending.
    const deadline = options.timeBudget !== undefined ? started + options.timeBudget * 1000 : undefined;
    // Without a deadline, an early check or Bun's batch checker, type checking runs alongside mutant
    // execution: jobs are checked in the order they start, and each waits only for its own batch.
    const alongside = jobs.length > 0 && typechecking === 'auto' && !early && deadline === undefined && !preferBun;
    let typecheck: TypecheckResult = { errors: new Map(), equivalent: new Map(), unchecked: new Set(), timedOut: new Set() };
    if (!alongside) {
      typecheck = await typecheckJobs(root, typechecking, [...jobs.map((j) => j.entry.mutant), ...undecided], log, { early, cache: typecheckCache, deadline, preferBun, tsconfig });
      applyTypecheck(tally, jobs, options.dryRunOnly ? [] : notInfected, typecheck, unreached);
    }
    const decided = [...(typecheck.errors.size ? [`${typecheck.errors.size} do not type-check`] : []), ...(typecheck.equivalent.size ? [`${typecheck.equivalent.size} equivalent by types`] : [])];
    const fileOverheadMs = Math.max(100, (dryRunMs - dry.tests.reduce((sum, t) => sum + t.durationMs, 0)) / Math.max(1, dryFiles.size));
    const previousDurations = new Map((reusable?.results ?? []).flatMap((r) => r.durationMs === undefined ? [] : [[r.key, r.durationMs] as const]));
    const killMatrix = options.killMatrix ?? false;
    let remaining = jobs;
    if (jobs.length) {
      const inputs = hash(JSON.stringify([
        SNAPSHOT_VERSION, root, envHash, options.weakMutation ?? true, killMatrix, options.timeoutMs, options.timeoutFactor,
        Object.entries(sourceHashes).sort(), Object.entries(finalTestFiles).sort(),
      ]));
      checkpoint = new Checkpoint(snapshotPath + '.resume.sqlite', inputs);
      if (!refreshVerdicts) remaining = checkpoint.restore(jobs, tally, killMatrix);
    }
    const resumed = jobs.length - remaining.length;
    // Mutants restored from the checkpoint go last: only their cache entry needs them.
    const pendingJobs = new Set(remaining);
    const checking = alongside ? streamTypecheck(root, [...remaining, ...jobs.filter((j) => !pendingJobs.has(j))].map((j) => j.entry.mutant).concat(undecided), log, { cache: typecheckCache, tsconfig }) : undefined;
    stream = checking;
    // Verdicts the type-check cache already holds settle now: those mutants are not "to run".
    let cachedVerdicts = 0;
    if (checking) {
      remaining = remaining.filter((job) => {
        const verdict = checking.cached(job.entry.mutant.key);
        if (!verdict) return true;
        settleByTypecheck(tally, job, verdict);
        cachedVerdicts++;
        return false;
      });
    }
    const cachedNote = cachedVerdicts ? `${cachedVerdicts} decided by the cached type check` : undefined;
    const notes = [...decided, ...(cachedNote ? [cachedNote] : [])];
    log(`${assigned.length} mutants, ${remaining.length} to run${notes.length ? ` (${notes.join(', ')})` : ''}${alongside && remaining.length ? ', type-checked alongside' : ''}${options.dryRunOnly ? ', left to later runs (--dry-run-only)' : ''}`);
    if (resumed) log(`resumed ${resumed}/${jobs.length} mutants from checkpoint, ${remaining.length} left to run`);
    if (options.dryRunOnly) {
      // What weak mutation decides is left open too: whether it compiles is not known yet.
      for (const index of [...notInfected, ...remaining.map((job) => job.index)]) tally.skip(index, report[index]!.mutant, report[index]!.coveredBy);
      remaining = [];
    }
    const precheck = checking && (async (job: Job) => {
      const verdict = await checking.verdict(job.entry.mutant.key);
      if (verdict) settleByTypecheck(tally, job, verdict);
      return verdict?.status;
    });
    const { executed, timeoutRetries, runtimeErrorRetries, estimate } = await executeJobs(remaining, tally, {
      root, log, runner, sessionOptions, session, sessions, merged, started, timeBudget: options.timeBudget,
      concurrency: options.concurrency, killMatrix, fileOverheadMs, previousDurations, resumed,
      ...(checkpoint ? { checkpoint, typecheckTimedOut: checking?.timedOut ?? typecheck.timedOut } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      ...(precheck ? { precheck } : {}),
    });
    if (stream) {
      typecheck = await stream.done;
      // Mutants weak mutation decided without a run take the type checker's verdict too.
      applyTypecheck(tally, [], notInfected, typecheck, unreached);
    }

    // The other shards decide the rest of the mutants, but which tests reach those is kept: a change to
    // their code can alter the verdicts here through these tests.
    for (const { mutant } of shard ? entries : []) {
      if (!owns(mutant.key) && mutant.ignored === undefined) results.push(toResult(mutant, 'Pending', [], [...(merged.coverage.get(mutant.key) ?? [])]));
    }
    // A test file not re-collected keeps the key it was planned with: its verdicts predate
    // whatever the re-collected tests wrote during this dry run.
    const savedTestFiles = Object.fromEntries(Object.entries(finalTestFiles).map(([file, key]) => [file, dryFiles.has(file) ? key : testFiles[file] ?? key]));
    const snapshot = buildSnapshot(root, previousVerdicts, { envHash, envFiles, results, mutants, merged, testFiles: savedTestFiles, sources, typecheckTimedOut: typecheck.timedOut });
    if (inScope) {
      for (const e of report) {
        const focus = inScope.get(e.mutant.key);
        if (focus) e.focus = focus;
      }
    }
    const { regressions, history } = reviewDetections(comparison?.results ?? [], report, priorDetections, options.dryRunOnly || comparison !== reusable);
    if (diffFiles || regressions.length || history.pendingRechecks || comparison?.testReview) {
      snapshot.testReview = {
        selection: diffFiles ? selectionReasons : comparison?.testReview?.selection ?? [],
        tests: (diffFiles ? testChanges : comparison?.testReview?.tests) ?? { added: [], changed: [], removed: testChanges?.removed ?? [] },
        ...history,
      };
    }
    const typeVerdicts = typecheck.cache ?? (options.dryRunOnly ? typecheckCache : undefined);
    if (typeVerdicts) snapshot.typecheck = typeVerdicts;
    writeSnapshot(snapshotPath, snapshot, root);
    if (!options.snapshotPath && !shard) publishSnapshot(snapshotPath, join(root, '.mutator/snapshot.json'));
    checkpoint?.finish();
    const accepted = options.accepted && new Map([...options.accepted].filter(([key]) => owns(key)));
    const judged = staleJudge({ fileOf: options.acceptedFiles ?? new Map(), mutated, exists: (file) => existsSync(join(root, file)) });
    const acceptance = accepted?.size ? applyAcceptance(report, accepted, judged) : undefined;
    const final = acceptance?.entries ?? report;
    const inScoreScope = (entries: ReportEntry[]) => inScope ? entries.filter((e) => e.focus === 'diff') : entries;
    const spawned = childProcessReach({ root, spawns: merged.spawns, resolve: importResolver(files, true) });
    // Coverage, not verdicts: a reached mutant may still be pending (time budget). The merged
    // coverage holds only mutants some test reached.
    const reached = merged.staticKeys.size > 0 || merged.coverage.size > 0;
    const noCoverage = merged.tests.length > 0 && assigned.length > 0 && !reached;
    return {
      ...(shard ? { shard } : {}),
      fingerprint: hash(JSON.stringify([
        SNAPSHOT_VERSION, envHash, options.weakMutation ?? true, killMatrix, options.typecheck ?? 'auto', options.mutantsPerLine,
        diffFiles && runGit(root, ['rev-parse', `${mergeBase(root, options.since!)}^{tree}`]), touched && [...touched].sort(), [...(options.only ?? [])].sort(), [...(options.accepted ?? [])].sort(),
        committedTree(root), Object.entries(sourceHashes).sort(), [...testFileList].sort(),
      ])),
      allMutants: keysHash(mutants),
      // Without the environment variables that tests read: some differ between the jobs of one run.
      testInputs: testFileHashes(root, [...new Set([...testFileList, ...[...merged.deps.values()].flat()])].filter((file) => !mutated.has(file)).sort(), {}, mutated),
      estimate,
      entries: final,
      executed,
      dryRunFiles: [...dryFiles].sort(),
      score: score(inScoreScope(final)),
      scope: inScope ? 'diff' : 'all',
      durationMs: performance.now() - started,
      notRun,
      comparison: comparison ? 'available' : 'unavailable',
      ...(testChanges ? { testChanges } : {}),
      ...(selectionReasons.length ? { selectionReasons } : {}),
      ...(comparison ? { regressions: inScope ? regressions.filter((r) => inScope.has(r.key)) : regressions } : {}),
      ...(timeoutRetries.retried ? { timeoutRetries } : {}),
      ...(runtimeErrorRetries.retried ? { runtimeErrorRetries } : {}),
      ...(options.only ? { selection: 'only' as const } : {}),
      ...(unknownKeys.length ? { unknownKeys } : {}),
      ...(uncollected ? { uncollectedTests: uncollected } : {}),
      ...(noCoverage ? { noCoverage: true as const } : {}),
      ...(skipped?.length ? { skippedTests: skipped } : {}),
      ...(acceptance ? { acceptance: { killed: acceptance.killed, stale: acceptance.stale, compileError: acceptance.compileError } } : {}),
      ...(spawned.tests.length ? { childProcessTests: spawned.tests, childProcessMutants: possiblyInChildProcess(final, spawned.files, root) } : {}),
      // Before acceptance: an accepted survivor still shows which tests kill nothing.
      ...(options.killMatrix ? { killMatrix: analyzeKillMatrix(inScoreScope(report).map((e) => ({ ...e, key: e.mutant.key })), merged.tests.map((t) => t.id)) } : {}),
    };
  } finally {
    checkpoint?.close();
    early?.cancel();
    // A failed run leaves the streamed check running: stop it so the process can exit.
    stream?.cancel();
    await Promise.all(sessions.map((s) => s.close()));
    unguard();
    restorePath();
  }
}

/** The `only` keys as a focus map, kept within the --since focus when there is one. */
function selectOnly(only: ReadonlySet<string>, since: ReadonlyMap<string, 'diff' | 'recheck'> | undefined, mutants: readonly Mutant[]): Map<string, 'diff' | 'recheck'> {
  const known = new Set(mutants.map((m) => m.key));
  const out = new Map<string, 'diff' | 'recheck'>();
  for (const key of only) {
    if (!known.has(key)) continue;
    if (!since) out.set(key, 'diff');
    else if (since.has(key)) out.set(key, since.get(key)!);
  }
  return out;
}

/** Of two starting points, the one that leaves fewer test files to collect (the first when equal). */
function fewerFiles<T extends { dryPlan: DryRunPlan }>(a: T, b: T): T {
  const size = ({ dryPlan }: T) => (dryPlan.all ? Infinity : dryPlan.files.length);
  return size(b) < size(a) ? b : a;
}

const testsOf = (tests: readonly TestInfo[], files: ReadonlySet<string>) => new Set(tests.map((t) => t.id).filter((id) => files.has(testFileOf(id))));

/** Mutant key -> covering tests that infect it, as far as is known: all but those seen not to. */
function infectingTests({ coverage, notInfectedBy }: MergedDryRun): Map<string, string[]> {
  const out = new Map(coverage);
  for (const [key, tests] of notInfectedBy) {
    const not = new Set(tests);
    out.set(key, coverage.get(key)!.filter((t) => !not.has(t)));
  }
  return out;
}

/** Static mutant key -> tests of the test files whose module loading executed it. */
function staticTestsOf(merged: MergedDryRun): Map<string, string[]> {
  const testsByFile = new Map<string, string[]>();
  for (const t of merged.tests) {
    const file = testFileOf(t.id);
    testsByFile.set(file, [...(testsByFile.get(file) ?? []), t.id]);
  }
  const out = new Map<string, string[]>();
  for (const [file, keys] of merged.staticByFile) {
    for (const key of keys) out.set(key, [...(out.get(key) ?? []), ...(testsByFile.get(file) ?? [])]);
  }
  return out;
}

/** Every mutant of the target files, without running anything (e.g. to check keys given to `mutator accept`). */
export async function listMutants(options: RunOptions): Promise<Mutant[]> {
  const root = realpathSync.native(resolve(options.root));
  const { files, instrumentOptions } = await resolveSetup(root, options, options.log ?? (() => {}));
  return collectSources(root, files, instrumentOptions).mutants;
}

/** The files of the commit that is checked out; undefined outside a Git repository. */
function committedTree(root: string): string | undefined {
  try {
    return runGit(root, ['rev-parse', 'HEAD^{tree}']).trim();
  } catch {
    return undefined;
  }
}
