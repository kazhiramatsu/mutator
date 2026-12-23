// The report of a shard on disk (--reporter blob), and the report of the whole run made from
// the blobs of all its shards (mutator merge-reports).
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { hash, relativePath as relative } from '@mizchi/mutator-core';
import { keysHash, ownsMutant } from './ci-shard.ts';
import { ConfigError } from './config.ts';
import { scorePopulation } from './gate.ts';
import { analyzeKillMatrix } from './kill-matrix.ts';
import type { Report, ReportEntry } from './run.ts';
import { score } from './status.ts';
import { VERSION } from './version.ts';

export const BLOB_FILE = 'blob.json';

interface Blob {
  version: string;
  /** Hash of each mutated file's content: reporters print the source, so it must be what the shards mutated. */
  sources: Record<string, string>;
  /** Test ids, which entries refer to by index. */
  tests: string[];
  /** With files relative to the root. */
  report: Omit<Report, 'entries'> & { entries: BlobEntry[] };
}
type BlobEntry = Omit<ReportEntry, 'killedBy' | 'coveredBy'> & Record<'killedBy' | 'coveredBy', number[]>;

export function writeBlob(dir: string, report: Report, root: string): void {
  const tests = new Map<string, number>();
  const indices = (ids: readonly string[]) => ids.map((id) => {
    if (!tests.has(id)) tests.set(id, tests.size);
    return tests.get(id)!;
  });
  const sources: Blob['sources'] = {};
  const entries = report.entries.map((e): BlobEntry => {
    const file = relative(root, e.mutant.file);
    sources[file] ??= contentHash(e.mutant.file);
    return { ...e, mutant: { ...e.mutant, file }, killedBy: indices(e.killedBy), coveredBy: indices(e.coveredBy) };
  });
  const blob: Blob = { version: VERSION, sources, tests: [...tests.keys()], report: { ...report, entries } };
  writeFileSync(join(dir, BLOB_FILE), JSON.stringify(blob));
}

/** The report of a whole run, from the blobs below `dir`: those of all its shards. */
export function mergeReports(dir: string, root: string): Report {
  const paths = existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((path) => basename(path) === BLOB_FILE).sort() : [];
  if (paths.length === 0) throw new ConfigError(`merge-reports: no ${BLOB_FILE} below ${dir} (run every shard with --reporter blob)`);
  const parts = paths.map((path) => ({ path, report: readBlob(join(dir, path), root) }));
  checkShards(parts);
  return joinShards(parts.map(({ report }) => report));
}

function readBlob(path: string, root: string): Report {
  let blob: Blob;
  try {
    blob = JSON.parse(readFileSync(path, 'utf8')) as Blob;
  } catch (error) {
    throw new ConfigError(`merge-reports: cannot read ${path}: ${(error as Error).message}`);
  }
  if (blob.version !== VERSION) throw new ConfigError(`merge-reports: ${path} was written by mutator ${blob.version}, this is ${VERSION}`);
  for (const [file, expected] of Object.entries(blob.sources)) {
    const current = join(root, file);
    if (!existsSync(current) || contentHash(current) !== expected) throw new ConfigError(`merge-reports: ${file} is not the version the shards mutated: check out the same commit`);
  }
  const ids = (indices: readonly number[]) => indices.map((i) => blob.tests[i]!);
  if (blob.report.entries.some((e) => !Object.hasOwn(blob.sources, e.mutant.file))) throw new ConfigError(`merge-reports: ${path} has mutants of a file it does not list`);
  return {
    ...blob.report,
    entries: blob.report.entries.map((e) => ({ ...e, mutant: { ...e.mutant, file: join(root, e.mutant.file) }, killedBy: ids(e.killedBy), coveredBy: ids(e.coveredBy) })),
  };
}

const contentHash = (path: string) => hash(readFileSync(path, 'utf8'));

/** Every shard of one run, each once: a missing one would leave its mutants out of the score unnoticed. */
function checkShards(parts: readonly { path: string; report: Report }[]): void {
  const [first] = parts;
  const other = parts.find(({ report }) => report.fingerprint !== first!.report.fingerprint || report.shard?.total !== first!.report.shard?.total);
  if (other) throw new ConfigError(`merge-reports: ${first!.path} and ${other.path} are not from the same run (commit, sources, test files, --since base, options, accepted mutants, environment or shard count differ)`);
  const inputs = new Map<string, { path: string; content: string }>();
  for (const { path, report } of parts) {
    for (const [file, content] of Object.entries(report.testInputs ?? {})) {
      const known = inputs.get(file);
      if (known && known.content !== content) throw new ConfigError(`merge-reports: ${known.path} and ${path} are not from the same run (${file} differs)`);
      inputs.set(file, { path, content });
    }
  }
  const total = first!.report.shard?.total ?? 1;
  const byIndex = new Map<number, string>();
  for (const { path, report } of parts) {
    const index = report.shard?.index ?? 1;
    const twice = byIndex.get(index);
    if (twice) throw new ConfigError(`merge-reports: ${twice} and ${path} are both shard ${index}/${total}`);
    byIndex.set(index, path);
  }
  const missing = Array.from({ length: total }, (_, i) => i + 1).filter((index) => !byIndex.has(index));
  if (missing.length > 0) throw new ConfigError(`merge-reports: no report of shard ${missing.map((index) => `${index}/${total}`).join(', ')}`);
  for (const { path, report: { shard, entries } } of parts) {
    if (shard && entries.some((e) => !ownsMutant(e.mutant.key, shard))) throw new ConfigError(`merge-reports: ${path} has mutants of another shard`);
  }
  const reported = keysHash(parts.flatMap(({ report }) => report.entries.map((e) => e.mutant)));
  if (parts.some(({ report }) => report.allMutants !== reported)) throw new ConfigError('merge-reports: the shards do not report every mutant once');
}

function joinShards(reports: readonly Report[]): Report {
  const [first] = reports as [Report, ...Report[]];
  // Critical regions are judged anew, like the thresholds, by the options of the merge.
  const { shard: _shard, estimate: _estimate, criticalMutants: _critical, killMatrix, ...common } = first;
  const sum = (of: (report: Report) => number) => reports.reduce((total, report) => total + of(report), 0);
  const all = <T>(of: (report: Report) => readonly T[] | undefined): T[] => reports.flatMap((report) => of(report) ?? []);
  /** What every shard reports about the whole project. */
  const distinct = <T>(of: (report: Report) => readonly T[] | undefined): T[] => [...new Map(all(of).map((item) => [JSON.stringify(item), item])).values()];
  const retries = (of: 'timeoutRetries' | 'runtimeErrorRetries') =>
    reports.some((r) => r[of]) ? { [of]: { retried: sum((r) => r[of]?.retried ?? 0), confirmed: sum((r) => r[of]?.confirmed ?? 0) } } : {};
  const optional = <K extends keyof Report>(key: K, items: unknown[]) => (reports.some((r) => r[key] !== undefined) ? { [key]: items } : {});
  const report: Report = {
    ...common,
    entries: all((r) => r.entries).sort(byPosition),
    testInputs: Object.assign({}, ...reports.map((r) => r.testInputs)),
    executed: sum((r) => r.executed),
    dryRunFiles: distinct((r) => r.dryRunFiles).sort(),
    // The shards ran side by side.
    durationMs: Math.max(...reports.map((r) => r.durationMs)),
    notRun: { sampled: sum((r) => r.notRun.sampled), budget: sum((r) => r.notRun.budget) },
    comparison: reports.every((r) => r.comparison === 'available') ? 'available' : 'unavailable',
    // A shard without mutants cannot tell.
    ...(reports.some((r) => r.noCoverage) ? { noCoverage: true as const } : {}),
    ...retries('timeoutRetries'),
    ...retries('runtimeErrorRetries'),
    // A shard compares with the last run it has cached: these can differ.
    ...(reports.some((r) => r.testChanges)
      ? { testChanges: { added: distinct((r) => r.testChanges?.added).sort(), changed: distinct((r) => r.testChanges?.changed).sort(), removed: distinct((r) => r.testChanges?.removed).sort() } }
      : {}),
    ...optional('regressions', all((r) => r.regressions)),
    ...optional('selectionReasons', distinct((r) => r.selectionReasons)),
    ...optional('childProcessTests', distinct((r) => r.childProcessTests)),
    ...optional('childProcessMutants', all((r) => r.childProcessMutants)),
    ...(reports.some((r) => r.acceptance)
      ? { acceptance: { killed: all((r) => r.acceptance?.killed), stale: all((r) => r.acceptance?.stale), compileError: all((r) => r.acceptance?.compileError) } }
      : {}),
  };
  report.score = score(scorePopulation(report));
  if (killMatrix) {
    // As in a run: accepted survivors still show which tests kill nothing.
    const rows = scorePopulation(report).map((e) => ({ ...e, key: e.mutant.key, status: e.acceptedFrom ?? e.status }));
    report.killMatrix = analyzeKillMatrix(rows, killMatrix.observations?.map((o) => o.test));
  }
  return report;
}

/** Source order, whatever the shard count: the enclosing one first of two that start at the same place. */
export function byPosition({ mutant: a }: ReportEntry, { mutant: b }: ReportEntry): number {
  return compare(a.file, b.file) || a.range.start - b.range.start || b.range.end - a.range.end || compare(a.key, b.key);
}
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
