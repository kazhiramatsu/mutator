// The verdict of a mutant run, from what the runner reported: each adapter normalises its
// runner's report into a RunReport, so every runner decides Killed / Timeout / ... the same way.
import type { MutantRunResult } from './runner.ts';
import type { KillAttribution, MutantStatus } from './types.ts';
import { HIT_LIMIT_MESSAGE } from './runtime.ts';

/** Only named failures identify a test for ranking, reuse or per-test reports. */
export function killingTests(r: { status: MutantStatus; killedBy: readonly string[]; attribution?: KillAttribution }): readonly string[] {
  return r.status === 'Killed' ? r.attribution?.tests ?? r.killedBy : [];
}

/** A mutant run as the runner reported it. */
export interface RunReport {
  /** A test may appear per retry. fileOnly limits credit to a module without changing the ID used for selection. */
  tests: readonly { id: string; fileOnly?: string; failed: boolean; messages: readonly string[] }[];
  /** Errors of a test file outside its tests (it failed to load); `file` is relative to the root. */
  fileErrors: readonly { file: string; message: string }[];
  /** Errors outside any test file (a global setup, an unhandled rejection, a broken config). */
  runErrors: readonly string[];
  /** Ids of the tests the run was for: only their failures count. */
  selected: ReadonlySet<string>;
}

export function classifyRun(report: RunReport): Omit<MutantRunResult, 'durationMs'> {
  const failed = report.tests.filter((t) => t.failed && report.selected.has(t.id));
  const loadErrors = [...new Set(report.fileErrors.map((e) => e.file))];
  if (failed.length === 0 && loadErrors.length === 0) {
    const [error] = report.runErrors;
    return error === undefined ? { status: 'Survived', killedBy: [] } : { status: 'RuntimeError', killedBy: [], reason: `error: ${firstLine(error)}` };
  }
  // The hit limit guards against endless loops: a run stopped only by it (in tests, or while
  // loading a test file) is a timeout. Errors outside test files do not decide it.
  const hitLimit = (messages: readonly string[]) => messages.length > 0 && messages.every((m) => m.includes(HIT_LIMIT_MESSAGE));
  if (failed.every((t) => hitLimit(t.messages)) && report.fileErrors.every((e) => hitLimit([e.message]))) {
    return { status: 'Timeout', timeoutCause: 'hitLimit', killedBy: [] };
  }
  // Test files that broke with no test failing: the mutant broke the run, not a test.
  if (failed.length === 0) {
    const [error] = report.fileErrors;
    return { status: 'RuntimeError', killedBy: loadErrors, reason: `error: ${error!.file}: ${firstLine(error!.message)}` };
  }
  const killedBy = [...new Set([...failed.map(t => t.fileOnly ?? t.id), ...loadErrors])];
  if (!loadErrors.length && failed.every(t => t.fileOnly === undefined)) return { status: 'Killed', killedBy };
  const tests = [...new Set(failed.filter(t => t.fileOnly === undefined).map(t => t.id))];
  const files = [...new Set(failed.flatMap(t => t.fileOnly ?? []))];
  return { status: 'Killed', killedBy, attribution: { tests, files, loadErrors } };
}

function firstLine(message: string): string {
  return message.split('\n', 1)[0]!.trim();
}
