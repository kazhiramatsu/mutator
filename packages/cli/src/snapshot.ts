import { relativePath as relative } from '@mizchi/mutator-core';
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import type { MutantResult, MutantStatus, ResultReason, RunSnapshot } from '@mizchi/mutator-core';

// On disk, results are stored as rows referring to tables: test ids, files and
// scope ids repeat across thousands of mutants (a 141k-mutant project wrote a
// 333 MB snapshot as plain objects). File paths are relative to the project root
// so a snapshot can be restored in another checkout (e.g. a CI cache).

type Attribution = [tests: number[], files: number[], loadErrors: number[]];
type Row = [key: string, file: number, scope: number, scopeHash: string, status: MutantStatus, killedBy: number[], coveredBy: number[], durationMs?: number | null, reason?: 0 | 1 | string, matrix?: 0 | 1, attribution?: Attribution | 0, notInfectedBy?: number[]];

interface Compact {
  format: 2;
  /** Test ids referenced by rows: current tests first, then ids of removed tests. */
  ids: string[];
  /** Files (relative) and scope ids referenced by rows. */
  strings: string[];
  rows: Row[];
}

export function readSnapshot(path: string, root: string): RunSnapshot | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const data = JSON.parse(readFileSync(path, 'utf8')) as RunSnapshot & Partial<Compact>;
    if (!Array.isArray(data.tests)) return undefined;
    const absolute = (file: string) => (isAbsolute(file) ? file : join(root, file));
    if (data.format === 2 && data.rows && data.ids && data.strings) {
      const { format: _format, rows, ids, strings, ...rest } = data;
      const name = (i: number) => ids[i]!;
      const results = rows.map(([key, file, scope, scopeHash, status, killedBy, coveredBy, durationMs, reason, matrix, attribution, notInfectedBy]): MutantResult => ({
        key,
        file: absolute(strings[file]!),
        scopeId: strings[scope]!,
        scopeHash,
        status,
        killedBy: killedBy.map(name),
        coveredBy: coveredBy.map(name),
        ...(attribution ? { attribution: { tests: attribution[0].map(name), files: attribution[1].map(name), loadErrors: attribution[2].map(name) } } : {}),
        ...(durationMs !== undefined && durationMs !== null ? { durationMs } : {}),
        // 1: `notInfected`, the common case; other reasons are stored as text (0: none, before `matrix`).
        ...(reason ? { reason: reason === 1 ? 'notInfected' : (reason as ResultReason) } : {}),
        ...(matrix ? { matrix: true as const } : {}),
        ...(notInfectedBy ? { notInfectedBy: notInfectedBy.map(name) } : {}),
      }));
      return { ...rest, results } as RunSnapshot;
    }
    if (!Array.isArray(data.results)) return undefined;
    return { ...data, results: data.results.map((r) => ({ ...r, file: absolute(r.file) })) };
  } catch {
    return undefined;
  }
}

export function writeSnapshot(path: string, snapshot: RunSnapshot, root: string): void {
  const { results, ...rest } = snapshot;
  const ids = new Map(snapshot.tests.map((t, i) => [t.id, i]));
  const strings = new Map<string, number>();
  const id = (test: string) => ids.get(test) ?? (ids.set(test, ids.size), ids.size - 1);
  const str = (s: string) => strings.get(s) ?? (strings.set(s, strings.size), strings.size - 1);
  const rows = results.map((r): Row => {
    const row: Row = [r.key, str(relative(root, r.file)), str(r.scopeId), r.scopeHash, r.status, r.killedBy.map(id), r.coveredBy.map(id)];
    if (r.durationMs !== undefined || r.reason || r.matrix || r.attribution || r.notInfectedBy) row[7] = r.durationMs !== undefined ? Math.round(r.durationMs * 10) / 10 : null;
    if (r.reason || r.matrix || r.attribution || r.notInfectedBy) row[8] = r.reason ? (r.reason === 'notInfected' ? 1 : r.reason) : 0;
    if (r.matrix || r.attribution || r.notInfectedBy) row[9] = r.matrix ? 1 : 0;
    if (r.attribution || r.notInfectedBy) row[10] = r.attribution ? [r.attribution.tests.map(id), r.attribution.files.map(id), r.attribution.loadErrors.map(id)] : 0;
    if (r.notInfectedBy) row[11] = r.notInfectedBy.map(id);
    return row;
  });
  const compact: Compact = { format: 2, ids: [...ids.keys()], strings: [...strings.keys()], rows };
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ ...rest, ...compact })}\n`, { flag: 'wx' });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

/** Keep the established snapshot.json path as the latest run, without serializing it twice. */
export function publishSnapshot(path: string, latest: string): void {
  if (path === latest) return;
  mkdirSync(dirname(latest), { recursive: true });
  const temporary = `${latest}.${randomUUID()}.tmp`;
  try {
    copyFileSync(path, temporary, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    renameSync(temporary, latest);
  } finally { rmSync(temporary, { force: true }); }
}
