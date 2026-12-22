// --since: which mutants the diff touches, and which outside it must be rechecked.
import { TEST_FILE } from '@mizchi/test-impact';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { type Mutant, type MutantResult, type Range, type SelectMode, changedLines, killingTests, lineRanges, parseUnifiedDiff, selectMutants } from '@mizchi/mutator-core';
import { changedFiles, gitDiff } from './git.ts';

/** New-side lines (`null` for an untracked file) and old paths removed by a deletion or rename. */
export function changesSince(root: string, since: string) {
  const lines = new Map<string, number[] | null>();
  const removed: string[] = [];
  const isFile = (rel: string) => statSync(join(root, rel), { throwIfNoEntry: false })?.isFile();
  for (const fd of parseUnifiedDiff(gitDiff(root, since))) {
    if (fd.oldPath && fd.oldPath !== fd.newPath) removed.push(fd.oldPath);
    if (fd.newPath && isFile(fd.newPath)) lines.set(fd.newPath, changedLines(fd));
  }
  for (const rel of changedFiles(root, since, { untracked: true })) {
    if (!lines.has(rel) && isFile(rel)) lines.set(rel, null);
  }
  return { lines, removed };
}

/** Keys of the mutants touched by the diff. */
export function diffTouched(root: string, lines: ReadonlyMap<string, number[] | null>, mutants: readonly Mutant[], mode: SelectMode): Set<string> {
  const changed = new Map<string, readonly Range[]>();
  for (const [rel, numbers] of lines) {
    const source = readFileSync(join(root, rel), 'utf8');
    changed.set(join(root, rel), numbers ? lineRanges(source, numbers) : [{ start: 0, end: source.length }]);
  }
  return new Set(selectMutants(mutants, changed, mode).map((m) => m.key));
}

/**
 * The mutants a --since run reports: those in the diff, and those outside it that were killed
 * before by tests that are all gone now (removed or renamed), so a deleted test cannot hide.
 * Code a changed test merely covers is left out: its survivors predate the change.
 */
export function sinceFocus(touched: ReadonlySet<string>, previous: readonly MutantResult[], tests: readonly { id: string }[], history: readonly { key: string; previousKillers: readonly string[]; previousFiles?: readonly string[] }[] = []): Map<string, 'diff' | 'recheck'> {
  const focus = new Map<string, 'diff' | 'recheck'>([...touched].map((k) => [k, 'diff']));
  const present = new Set(tests.map((t) => t.id));
  for (const r of previous) {
    if (focus.has(r.key) || r.status !== 'Killed' || r.killedBy.length === 0) continue;
    if (killingTests(r).every((t) => !present.has(t))) focus.set(r.key, 'recheck');
  }
  for (const r of history) {
    if (!focus.has(r.key) && (r.previousKillers.length || r.previousFiles?.length) && r.previousKillers.every((t) => !present.has(t))) focus.set(r.key, 'recheck');
  }
  return focus;
}

export { TEST_FILE };

/**
 * Changed files that look like tests (`*.test.*`, `*.spec.*`, `__tests__/`) but are not among
 * the runner's test files: they kill nothing, so the mutants only they would kill look undetected.
 */
export function uncollectedTests(changed: readonly string[], collected: ReadonlySet<string>, excluded: (file: string) => boolean = () => false): string[] {
  return changed.filter((f) => TEST_FILE.test(f) && !collected.has(f) && !excluded(f)).sort();
}

const SKIP = /\b(?:it|test|describe|suite)\.(?:skip|todo)\b|\bx(?:it|test|describe)\s*\(/;

/** Skipped or todo tests on the given lines (1-based) of a test file: a test added that way checks nothing. */
export function skippedTests(file: string, source: string, lines: readonly number[]): { file: string; line: number; text: string }[] {
  if (!TEST_FILE.test(file)) return [];
  const all = source.split('\n');
  return lines.flatMap((line) => {
    const text = all[line - 1]?.trim() ?? '';
    return SKIP.test(text) && !text.startsWith('//') && !text.startsWith('*') ? [{ file, line, text }] : [];
  });
}

/** Skipped or todo tests among the changed lines of the changed test files. */
export function skippedInDiff(root: string, lines: ReadonlyMap<string, number[] | null>): { file: string; line: number; text: string }[] {
  return [...lines].flatMap(([rel, numbers]) => {
    if (!TEST_FILE.test(rel)) return [];
    const source = readFileSync(join(root, rel), 'utf8');
    return skippedTests(rel, source, numbers ?? source.split('\n').map((_, i) => i + 1));
  });
}
