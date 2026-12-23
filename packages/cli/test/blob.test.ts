import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { BLOB_FILE, byPosition, mergeReports, writeBlob } from '../src/blob.ts';
import { formatAgentReport } from '../src/agent-report.ts';
import { formatSummary } from '../src/report.ts';
import { type Report, runMutation } from '../src/run.ts';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

/** A copy of a fixture inside the workspace, where it resolves `vitest`. */
function project(fixture: string): string {
  const tmp = join(import.meta.dirname, '../../../.tmp');
  mkdirSync(tmp, { recursive: true });
  const root = mkdtempSync(join(tmp, 'blob-'));
  roots.push(root);
  cpSync(join(import.meta.dirname, fixture), root, { recursive: true });
  return root;
}

test('the blobs of all shards merge into the report of an unsharded run', { timeout: 120_000 }, async () => {
  const root = project('fixtures/multi');
  const base = { root, concurrency: 1, killMatrix: true } as const;
  const survivor = (await runMutation(base)).entries.find((e) => e.status === 'Survived')!.mutant.key;
  const accepted = new Map([[survivor, 'equivalent'], ['gone', 'of a mutant that no longer exists']]);
  const run = (options: Partial<Parameters<typeof runMutation>[0]>) => runMutation({ ...base, accepted, ...options, snapshotPath: join(root, '.mutator/cold.json') });

  for (const options of [{}, { only: new Set([survivor, 'nosuchkey']) }]) {
    rmSync(join(root, '.mutator'), { recursive: true, force: true });
    const full = await run(options);
    full.entries.sort(byPosition);
    const dir = join(root, '.mutator/report');
    for (const index of [1, 2, 3]) {
      rmSync(join(root, '.mutator/cold.json'), { force: true });
      const shard = join(dir, `artifact-${index}`);
      mkdirSync(shard, { recursive: true });
      writeBlob(shard, await run({ ...options, shard: { index, total: 3 } }), root);
    }
    const merged = mergeReports(dir, root);
    const comparable = ({ estimate: _estimate, durationMs: _duration, ...report }: Report) => report;
    expect(comparable(merged)).toEqual(comparable(full));
    expect(formatAgentReport(merged, root)).toEqual({ ...formatAgentReport(full, root), estimate: undefined });
    expect(formatSummary({ ...merged, durationMs: 0 }, root)).toBe(formatSummary({ ...full, durationMs: 0 }, root));
  }
});

test('merge-reports applies the gate to the whole run, and refuses an incomplete or mixed one', { timeout: 120_000 }, () => {
  const root = project('../../vitest/test/fixtures/basic');
  const mutator = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), ...args, '--root', root], { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: 'true' } });
  for (const shard of ['1/2', '2/2']) {
    const { status, stderr } = mutator('--shard', shard, '--reporter', 'blob', '--no-typecheck');
    expect(status, stderr).toBe(0);
  }
  const reports = join(root, '.mutator/report');
  const blob = (index: number) => join(reports, `shard-${index}-of-2`, BLOB_FILE);
  const total = [1, 2].reduce((n, index) => n + JSON.parse(readFileSync(blob(index), 'utf8')).report.entries.length, 0);

  const merged = mutator('merge-reports', '--reporter', 'text', '--reporter', 'json', '--threshold-break', '100');
  expect(merged.status, merged.stderr).toBe(2);
  expect(merged.stderr).toMatch(/quality gate failed: mutation score [\d.]+% is below the break threshold 100%/);
  expect(merged.stdout).toContain(`mutants: ${total} (`);
  // The shards printed the annotations of their mutants.
  expect(merged.stdout).not.toContain('::warning');
  const json = JSON.parse(readFileSync(join(reports, 'mutation.json'), 'utf8'));
  expect(Object.values(json.files as Record<string, { mutants: unknown[] }>).flatMap((file) => file.mutants)).toHaveLength(total);
  expect(mutator('merge-reports', reports).status).toBe(0);

  const refused = (message: string) => {
    const { status, stderr } = mutator('merge-reports');
    expect(stderr).toContain(message);
    expect(status).toBe(1);
  };
  const [one, two] = [1, 2].map((index) => readFileSync(blob(index), 'utf8')) as [string, string];
  const second = (change: (blob: { version: string; report: { fingerprint: string; entries: { mutant: { key: string; file: string } }[] } }) => void) => {
    const changed = JSON.parse(two);
    change(changed);
    writeFileSync(blob(2), JSON.stringify(changed));
  };
  second((b) => { b.report.fingerprint = 'other'; });
  refused('are not from the same run');
  second((b) => { b.version = '0.0.1'; });
  refused('was written by mutator 0.0.1');
  second((b) => { b.report.entries.pop(); });
  refused('the shards do not report every mutant once');
  second((b) => { b.report.entries.push(b.report.entries[0]!); });
  refused('the shards do not report every mutant once');
  second((b) => { b.report.entries[0]!.mutant.key = JSON.parse(one).report.entries[0].mutant.key; });
  refused('has mutants of another shard');
  second((b) => { b.report.entries[0]!.mutant.file = '../secret.ts'; });
  refused('has mutants of a file it does not list');
  writeFileSync(blob(2), one);
  refused('are both shard 1/2');
  // The merge covers all shards, also when the config file names one.
  writeFileSync(blob(2), two);
  writeFileSync(join(root, 'mutator.config.json'), JSON.stringify({ shard: '1/2' }));
  expect(mutator('merge-reports').status).toBe(0);
  rmSync(join(root, 'mutator.config.json'));
  // Other tests: another run, although the mutated sources are the same.
  appendFileSync(join(root, 'test/math.test.ts'), '\n');
  expect(mutator('--shard', '2/2', '--reporter', 'blob', '--no-typecheck').status).toBe(0);
  refused('are not from the same run');
  // A failing run leaves no blob of the run before, whatever it fails on.
  writeFileSync(join(root, 'mutator.accepted.json'), '[]');
  expect(mutator('--shard', '2/2', '--reporter', 'blob', '--no-typecheck').status).toBe(1);
  refused('no report of shard 2/2');
  rmSync(join(root, 'mutator.accepted.json'));
  appendFileSync(join(root, 'test/math.test.ts'), "\ntest('broken', () => { throw new Error('broken'); });\n");
  expect(mutator('--shard', '2/2', '--reporter', 'blob', '--no-typecheck').status).toBe(4);
  refused('no report of shard 2/2');
  appendFileSync(join(root, 'src/math.ts'), '\n');
  refused('src/math.ts is not the version the shards mutated');
  rmSync(reports, { recursive: true });
  refused('no blob.json below');
  expect(existsSync(reports)).toBe(false);
});

test('merge-reports compares what the shards ran, not what their caches know', { timeout: 120_000 }, async () => {
  const root = project('fixtures/multi');
  const git = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' });
    expect(status, stderr).toBe(0);
    return stdout.trim();
  };
  const base = { root, concurrency: 1, typecheck: false, include: ['src/a.ts'] } as const;
  const dir = join(root, '.mutator/report');
  const shard = async (index: number, options: Partial<Parameters<typeof runMutation>[0]> = {}) => {
    mkdirSync(join(dir, `${index}`), { recursive: true });
    const report = await runMutation({ ...base, ...options, shard: { index, total: 2 } });
    writeBlob(join(dir, `${index}`), report, root);
    return report;
  };
  // The first shard's cache also knows what the tests of other files import.
  await shard(1, { fullDryRun: true });
  const [warm, cold] = [await shard(1), await shard(2)];
  expect(Object.keys(warm.testInputs!)).toEqual(expect.arrayContaining(Object.keys(cold.testInputs!)));
  expect(mergeReports(dir, root).entries).toHaveLength(warm.entries.length + cold.entries.length);

  // The same files, but another base: the test changes select other mutants.
  writeFileSync(join(root, '.gitignore'), '.mutator\nnode_modules\n');
  git('init', '-q');
  git('add', '.');
  git('rm', '-q', '--cached', 'test/a.test.ts');
  git('commit', '-qm', 'without a test');
  git('add', '.');
  git('commit', '-qm', 'with it');
  await shard(1, { since: 'HEAD', includeTestChanges: true });
  await shard(2, { since: 'HEAD~1', includeTestChanges: true });
  expect(() => mergeReports(dir, root)).toThrow('are not from the same run');
  await shard(1, { since: 'HEAD~1', includeTestChanges: true });
  expect(mergeReports(dir, root).entries.some((e) => e.focus === 'diff')).toBe(true);

  // Another commit, even where neither shard knows that it matters.
  await shard(1);
  writeFileSync(join(root, 'other.txt'), '');
  git('add', '.');
  git('commit', '-qm', 'another');
  await shard(2);
  expect(() => mergeReports(dir, root)).toThrow('are not from the same run');
});
