import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

// Exercise the composite action's actual Bash step with a simulated runner.
const action = readFileSync(new URL('../../../action.yml', import.meta.url), 'utf8');
const resolve = action.split('    - name: Resolve inputs')[1]!.split('      run: |')[1]!.split('\n    - name:')[0]!;

function keys(dir: string, ref: string, branch: string, run = '51384130187', attempt = '1', shard = '1/4') {
  const tmp = mkdtempSync(join(tmpdir(), 'mutator-action-'));
  const output = join(tmp, 'outputs');
  try {
    execFileSync('bash', ['-e', '-c', resolve], {
      env: {
        PATH: process.env.PATH, GITHUB_OUTPUT: output, RUNNER_OS: 'Linux', DIR: dir, SHARD: shard,
        GITHUB_SHA: 'a'.repeat(40), GITHUB_REF: ref, BRANCH: branch, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt,
      },
    });
    return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('='))) as Record<'key' | 'restore-ref' | 'restore-base', string>;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

test.skipIf(process.platform === 'win32')('action separates runs, attempts and shards while preserving restore prefixes', () => {
  const args = ['.', 'refs/heads/main', 'main'] as const;
  const first = keys(...args);
  expect(first['restore-ref']).toBe('mutator-Linux-.-shard-1-4-refs/heads/main-');
  const second = keys(...args, '51741300072');
  expect(second.key.startsWith(first['restore-ref'])).toBe(true);
  expect(new Set([first.key, second.key, keys(...args, '51741300072', '2').key, keys(...args, '51741300072', '2', '2/4').key]).size).toBe(4);
});

test.skipIf(process.platform === 'win32')('long cache keys fit GitHub limits and restore the correct branch', () => {
  const dir = 'a'.repeat(210) + '/' + 'b'.repeat(217);
  const branch = 'release/' + 'x'.repeat(210);
  const base = keys(dir, 'refs/heads/' + branch, branch);
  const pr = keys(dir, 'refs/pull/123/merge', branch);
  for (const entry of [base, pr]) {
    expect(entry.key.length).toBeLessThanOrEqual(512);
    expect(entry.key.startsWith(entry['restore-ref'])).toBe(true);
  }
  expect(base.key.startsWith(pr['restore-base'])).toBe(true);
  expect(keys(dir + 'c', 'refs/pull/123/merge', branch).key).not.toBe(pr.key);
});
