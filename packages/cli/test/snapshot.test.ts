import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { MutantResult, RunSnapshot } from '@mizchi/mutator-core';
import { describe, expect, test } from 'vitest';
import { readSnapshot, writeSnapshot } from '../src/snapshot.ts';

const root = resolve('/project');
const tests = Array.from({ length: 200 }, (_, i) => ({ id: `test/some/long/path/file-${i % 20}.test.ts#describe block > case number ${i}`, fingerprint: `fp${i}`, durationMs: i }));
const results: MutantResult[] = Array.from({ length: 2000 }, (_, i) => ({
  key: `k${i}`,
  file: join(root, 'src', `module-${i % 30}.ts`),
  scopeId: `Scope${i % 50}.method`,
  scopeHash: `h${i % 50}`,
  status: i % 3 === 0 ? 'Killed' : i % 3 === 1 ? 'Survived' : 'NoCoverage',
  killedBy: i % 3 === 0 ? [tests[i % 200]!.id] : [],
  coveredBy: i % 3 === 2 ? [] : tests.slice(i % 150, (i % 150) + 40).map((t) => t.id),
  ...(i % 2 ? { durationMs: i } : {}),
  ...(i % 3 === 1 && i % 4 < 2 ? { reason: 'notInfected' as const } : {}),
  // Killed by a --kill-matrix run, with or without a duration.
  ...(i % 3 === 0 && i % 5 < 2 ? { matrix: true as const } : {}),
  // Weak mutants, with or without a duration, a reason and a matrix.
  ...(i % 3 < 2 && i % 7 < 3 ? { notInfectedBy: tests.slice(i % 150, (i % 150) + 40).filter((_, n) => n % 4 === 0).map((t) => t.id) } : {}),
}));
const snapshot: RunSnapshot & { extra: { nested: string[] } } = { toolVersion: 'v', envHash: 'e', tests, results, extra: { nested: ['kept as is'] } };

describe('snapshot format', () => {
  test('keeps named, whole-file and load failures distinct even when all have the same spelling', ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'snap-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'snapshot.json');
    const id = tests[0]!.id;
    const attribution = { tests: [id], files: [id], loadErrors: [id] };
    const mixed = { ...snapshot, results: [results[0]!, results[3]!].map(r => ({ ...r, killedBy: [id], attribution })) };
    writeSnapshot(path, mixed, root);
    expect(readSnapshot(path, root)).toEqual(mixed);
  });

  test('round-trips exactly (paths relative on disk, absolute in memory)', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'snap-')), 'snapshot.json');
    writeSnapshot(path, snapshot, root);
    expect(readSnapshot(path, root)).toEqual(snapshot);
  });

  test('keeps the reason of mutants proven equivalent by types', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'snap-')), 'snapshot.json');
    const equivalent: MutantResult = { ...results[2]!, status: 'Ignored', reason: 'equivalent: a.b is never nullish' };
    const withEquivalent = { ...snapshot, results: [...results, equivalent] };
    writeSnapshot(path, withEquivalent, root);
    expect(readSnapshot(path, root)).toEqual(withEquivalent);
  });

  test('stores repeated test ids, files and scopes once', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'snap-')), 'snapshot.json');
    writeSnapshot(path, snapshot, root);
    const naive = JSON.stringify(snapshot).length;
    expect(statSync(path).size).toBeLessThan(naive / 5);
  });

  test('reads the previous (uncompacted) format', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'snap-')), 'snapshot.json');
    const legacy = { ...snapshot, results: snapshot.results.map((r) => ({ ...r, file: r.file.slice(root.length + 1) })) };
    writeFileSync(path, JSON.stringify(legacy));
    expect(readSnapshot(path, root)).toEqual(snapshot);
  });
});
