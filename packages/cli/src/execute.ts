// Running the mutants that need a run, over parallel runner sessions and within the time budget.
import { availableParallelism } from 'node:os';
import { type MutantStatus, type Session, estimatedCost, orderByCost, relativePath as relative } from '@mizchi/mutator-core';
import type { Checkpoint } from './checkpoint.ts';
import type { MutationProgress } from './progress.ts';
import type { MergedDryRun } from './coverage-cache.ts';
import { portablePaths } from './baseline.ts';
import { oneLine } from './report.ts';
import type { ReportEntry } from './run.ts';
import { type Runner, type RunnerSessionOptions, createRunnerSession } from './runner.ts';
import { runSharded, splitByFile } from './shard.ts';
import { type Job, type Tally, failuresOf, resultOf } from './tally.ts';
import { RETRY_FACTOR, RetryCounts, type TimeoutRetries, runWithTimeoutRetry } from './timeout-retry.ts';
import { type RunEstimate, estimateWork, formatDuration, remainingMs } from './estimate.ts';

/** Runs longer than this (estimated from the dry run) are split by test file. */
const SHARD_TARGET_MS = 10_000;

export interface ExecuteContext {
  root: string;
  log: (message: string) => void;
  runner: Runner;
  sessionOptions: RunnerSessionOptions;
  /** The dry run's session; parallel sessions created here are added to `sessions` for closing. */
  session: Session;
  sessions: Session[];
  merged: MergedDryRun;
  /** Start of the run, for the time budget. */
  started: number;
  timeBudget: number | undefined;
  concurrency: number | undefined;
  /** No early exit: every covering test runs, kills are recorded as a full matrix. */
  killMatrix: boolean;
  fileOverheadMs: number;
  resumed?: number;
  checkpoint?: Pick<Checkpoint, 'save'>;
  /** Test verdicts after a type-check timeout must be checked again before reuse. */
  typecheckTimedOut?: ReadonlySet<string>;
  onProgress?: (state: MutationProgress | undefined) => void;
  previousDurations: ReadonlyMap<string, number>;
  /**
   * Called before a job's first run; a status settles the job without running it (type checking
   * alongside execution). The job is settled by the callee.
   */
  precheck?: (job: Job) => Promise<MutantStatus | undefined>;
}

/**
 * Run the jobs over parallel sessions; those over the time budget are skipped. Returns how many
 * ran, and how many runs timed out and were re-run with a longer budget (`confirmed`: timed out again).
 */
export async function executeJobs(jobs: Job[], tally: Tally, ctx: ExecuteContext): Promise<{ executed: number; timeoutRetries: TimeoutRetries; runtimeErrorRetries: TimeoutRetries; estimate: RunEstimate }> {
  const { root, log, merged, timeBudget } = ctx;
  const { report, notRun } = tally;
  const testDurations = new Map(merged.tests.map((t) => [t.id, t.durationMs]));
  // Under a budget, cheapest first: the budget then settles as many mutants as possible.
  if (timeBudget !== undefined) jobs.splice(0, jobs.length, ...orderByCost(jobs, (j) => estimatedCost(j.entry.tests, testDurations), (j) => j.entry.mutant.key));
  // Long runs (typically static mutants, which run every test file that loaded them) are
  // split by test file so idle sessions can take part of them.
  const sharded = jobs.map((job) => ({ ...job, shards: splitByFile(job.entry.tests, testDurations, SHARD_TARGET_MS) }));
  const shardCount = sharded.reduce((n, j) => n + j.shards.length, 0);
  const budget = ctx.sessionOptions.maxWorkers;
  const concurrency = Math.max(1, Math.min(ctx.concurrency ?? defaultConcurrency(), budget ?? Infinity, shardCount));
  const prediction = estimateWork(jobs.map(({ entry }) => ({ key: entry.mutant.key, tests: entry.tests })), {
    durations: testDurations, workers: concurrency, fileOverheadMs: ctx.fileOverheadMs, previous: ctx.previousDurations,
  });
  const { estimate } = prediction;
  if (jobs.length > 0) log(`estimated mutant execution: ~${formatDuration(estimate.durationMs)} (${concurrency} sessions; ${estimate.historySamples}/${jobs.length} historical timings, remaining costs from dry run)`);
  const deadline = timeBudget !== undefined ? ctx.started + timeBudget * 1000 : Infinity;
  // Once the deadline has passed, no new session needs to start.
  const parallel = concurrency > 1 && performance.now() < deadline;
  // Distribute the worker budget across the sessions, including any remainder.
  const workers = !parallel ? [ctx.session] : await Promise.all(Array.from({ length: concurrency }, (_, index) => {
    const maxWorkers = budget === undefined ? 1 : Math.floor(budget / concurrency) + Number(index < budget % concurrency);
    return createRunnerSession(ctx.runner, { ...ctx.sessionOptions, maxWorkers });
  }));
  if (parallel) ctx.sessions.push(...workers);
  for (const s of workers) s.useTestIndex(merged.index);
  let executed = 0;
  // Settled by `precheck`, without a run.
  let decided = 0;
  let observedWorkMs = 0;
  let completedCostMs = 0;
  let skippedCostMs = 0;
  const resumed = ctx.resumed ?? 0;
  const total = jobs.length + resumed;
  const large = jobs.length > 0 && (total >= 100 || estimate.durationMs >= 10_000);
  if (large && ctx.checkpoint) log('Saving each completed mutant. After interruption, rerun the same command to resume.');
  const interactive = large ? ctx.onProgress : undefined;
  const eta = () => `ETA ~${formatDuration(remainingMs(prediction, completedCostMs, observedWorkMs, skippedCostMs))}`;
  const update = () => interactive?.({
    completed: resumed + executed + decided,
    total,
    elapsedMs: performance.now() - ctx.started,
    remainingMs: remainingMs(prediction, completedCostMs, observedWorkMs, skippedCostMs),
  });
  const retries = new RetryCounts();
  update();
  const heartbeatLog = () => log(`progress: ${resumed + executed + decided}/${total}, elapsed ${formatDuration(performance.now() - ctx.started)}, ${eta()}`);
  const heartbeat = large ? setInterval(interactive ? update : heartbeatLog, interactive ? 1000 : 15_000) : undefined;
  heartbeat?.unref();
  const unsettled = await runSharded({
    workers: workers.length,
    jobs: sharded,
    shouldStop: () => performance.now() >= deadline,
    allShards: ctx.killMatrix,
    ...(ctx.precheck ? {
      precheck: async (job: (typeof sharded)[number]) => {
        const status = await ctx.precheck!(job);
        if (status === undefined) return false;
        decided++;
        const { mutant } = job.entry;
        skippedCostMs += prediction.costs.get(mutant.key) ?? 0;
        if (interactive) update();
        else log(`[${resumed + executed + decided}/${total}] ${status.padEnd(8)} ${relative(root, mutant.file)}:${mutant.location.start.line} ${oneLine(mutant.original)} -> ${oneLine(mutant.replacement)}`);
        return true;
      },
    } : {}),
    // A shard keeps its job's timeout: test durations leave out module loading, so a
    // proportional share is too tight for shards of many files. Loops are caught by the stall timer.
    run: async (worker, { entry }, tests) => {
      const options = {
        timeoutMs: entry.timeoutMs,
        stallMs: stallBudget(tests, testDurations),
        extension: { idleMs: Math.min(entry.timeoutMs, idleBudget(tests, testDurations, ctx.fileOverheadMs)), maxMs: entry.timeoutMs * RETRY_FACTOR },
        isStatic: entry.isStatic,
        hitLimit: Math.max(10_000, (merged.hits.get(entry.mutant.key) ?? 0) * 100),
        ...(ctx.killMatrix ? { earlyExit: false } : {}),
      };
      const { outcome, retried } = await runWithTimeoutRetry((o) => workers[worker]!.runMutant(entry.mutant.key, [...tests], o), options);
      const message = retries.count(retried, outcome.status);
      if (message) log(`${message}: ${outcome.status} ${relative(root, entry.mutant.file)}:${entry.mutant.location.start.line}`);
      // Relative before anything keeps it: the checkpoint, the shard merge, the report and the snapshot.
      return outcome.reason ? { ...outcome, reason: `error: ${portablePaths(outcome.reason.slice('error: '.length), root)}` } : outcome;
    },
    onDone: (job, outcome) => {
      const { index, entry } = job;
      const { mutant } = entry;
      if (!ctx.typecheckTimedOut?.has(mutant.key)) ctx.checkpoint?.save(job, outcome);
      executed++;
      completedCostMs += prediction.costs.get(mutant.key) ?? 0;
      observedWorkMs += outcome.durationMs;

      const settled: ReportEntry = { mutant, status: outcome.status, source: 'run', ...failuresOf(outcome, ctx.killMatrix), coveredBy: report[index]!.coveredBy, ...(outcome.reason ? { reason: outcome.reason } : {}) };
      tally.settle(index, settled, resultOf(settled, { durationMs: outcome.durationMs }));
      if (interactive) update();
      else log(`[${resumed + executed + decided}/${total}] ${outcome.status.padEnd(8)} ${relative(root, mutant.file)}:${mutant.location.start.line} ${oneLine(mutant.original)} -> ${oneLine(mutant.replacement)}${large && executed < jobs.length ? ` (${eta()})` : ''}`);
    },
  }).finally(() => {
    clearInterval(heartbeat);
    interactive?.(undefined);
  });
  // Over the time budget: the jobs never started, or stopped between shards.
  for (const { index, entry } of unsettled) {
    notRun.budget++;
    tally.skip(index, entry.mutant, report[index]!.coveredBy);
  }
  if (notRun.budget > 0) log(`time budget of ${timeBudget}s exhausted: ${notRun.budget} mutants not run`);
  return { executed, timeoutRetries: retries.timeout, runtimeErrorRetries: retries.runtimeError, estimate };
}

function defaultConcurrency(): number {
  return Math.max(1, Math.floor(availableParallelism() / 2));
}

/**
 * A run must make progress (a test starting or finishing) at least this often: the
 * slowest selected test, 3x, plus room for loading the test file's modules. A
 * mutant stuck in a loop is cut here instead of after the sum of all its tests.
 */
function stallBudget(tests: readonly string[], durations: ReadonlyMap<string, number>): number {
  return Math.round(slowestOf(tests, durations) * 3) + 10_000;
}

/**
 * A run past its total budget goes on while tests start or finish at least this often: 3x the
 * slowest selected test and the average loading time of a test file, plus 3 s. Most loops have
 * been stuck for longer by then and are stopped at the budget, as without an extension.
 */
function idleBudget(tests: readonly string[], durations: ReadonlyMap<string, number>, fileOverheadMs: number): number {
  return Math.round((slowestOf(tests, durations) + fileOverheadMs) * 3) + 3_000;
}

function slowestOf(tests: readonly string[], durations: ReadonlyMap<string, number>): number {
  let slowest = 0;
  for (const t of tests) slowest = Math.max(slowest, durations.get(t) ?? 0);
  return slowest;
}
