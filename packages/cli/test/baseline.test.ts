import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { formatBaselineFailure, portablePaths } from '../src/baseline.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const tmpRoot = fileURLToPath(new URL('../../../.tmp', import.meta.url));
const roots: string[] = [];

function project(files: Record<string, string>): string {
  const root = join(tmpRoot, `baseline-${process.pid}-${Math.random().toString(36).slice(2)}`);
  roots.push(root);
  const config = `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['test/**/*.test.ts'] } });\n`;
  for (const [file, content] of Object.entries({ 'vitest.config.ts': config, ...files })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

describe('formatBaselineFailure', () => {
  test('lists each failure with its first error message and a hint', () => {
    const text = formatBaselineFailure({
      failed: ['test/a.test.ts#adds', 'test/b.test.ts'],
      failures: new Map([
        ['test/a.test.ts#adds', 'AssertionError: expected 3 to be 4\n    at test/a.test.ts:3:20'],
        ['test/b.test.ts', 'Error: boom on import'],
      ]),
    });
    expect(text).toContain('tests fail without mutants (2):');
    expect(text).toContain('  test/a.test.ts#adds\n    AssertionError: expected 3 to be 4\n    at test/a.test.ts:3:20');
    expect(text).toContain('  test/b.test.ts\n    Error: boom on import');
    expect(text).toMatch(/hint: .*testTimeout/s);
  });

  test('keeps ids without a message and does not repeat a message equal to its id', () => {
    const text = formatBaselineFailure({ failed: ['x', 'Error: unhandled'], failures: new Map([['Error: unhandled', 'Error: unhandled']]) });
    expect(text).toContain('  x\n');
    expect(text.match(/Error: unhandled/g)).toHaveLength(1);
  });

  test('shows the worker startup error once, followed by its cause', () => {
    const id = 'Failed to start cloudflare-pool worker for /app/test/worker.test.ts';
    const text = formatBaselineFailure({
      failed: [id],
      failures: new Map([[id, `Error: ${id}\nCaused by: TypeError: invalid /app/wrangler.jsonc`]]),
    }, '/app');
    expect(text).toContain('worker for test/worker.test.ts\n    Caused by: TypeError: invalid wrangler.jsonc');
    expect(text.match(/Failed to start/g)).toHaveLength(1);
    expect(text).not.toContain('/app/');
  });

  test('leaves a root name inside a longer path alone in both the heading and the cause', () => {
    const id = 'failed /backup/work/app/config.json';
    const text = formatBaselineFailure({
      failed: [id],
      failures: new Map([[id, `Error: ${id}\nCaused by: invalid /backup/work/app/other.json`]]),
    }, '/work/app');
    expect(text).toContain('failed /backup/work/app/config.json\n    Caused by: invalid /backup/work/app/other.json');
  });

  test('bounds the number of failures and the size of each message', () => {
    const failed = Array.from({ length: 30 }, (_, i) => `t#${i}`);
    const long = `Error: ${'x'.repeat(2000)}\n${Array.from({ length: 20 }, (_, i) => `    at frame${i}`).join('\n')}`;
    const text = formatBaselineFailure({ failed, failures: new Map(failed.map((id) => [id, long])) });
    expect(text).toContain('... and 20 more');
    expect(text).not.toContain('t#10\n');
    expect(text).not.toContain('frame5');
    expect(text.length).toBeLessThan(10_000);
  });

  test('strips ANSI colors from runner messages', () => {
    const text = formatBaselineFailure({ failed: ['a'], failures: new Map([['a', '\u001b[31mError: red\u001b[39m']]) });
    expect(text).toContain('    Error: red');
    expect(text).not.toContain('\u001b');
  });
});

describe('portablePaths', () => {
  const root = 'C:\\work\\app';

  test('writes a Windows path under the root relative to it, with /', () => {
    expect(portablePaths('test\\a.test.ts: boot failed in C:\\work\\app\\src\\boot.ts', root, '\\')).toBe('test\\a.test.ts: boot failed in src/boot.ts');
  });

  test('stops at the line number, a bracket or a quote, and leaves other backslashes alone', () => {
    const message = "at f (C:\\work\\app\\src\\a.ts:3:7) read 'C:\\work\\app\\data\\x.json' not D:\\other\\y.ts or \\n";
    expect(portablePaths(message, root, '\\')).toBe("at f (src/a.ts:3:7) read 'data/x.json' not D:\\other\\y.ts or \\n");
  });

  test('takes the root with / as Vite writes it on Windows', () => {
    expect(portablePaths('boot failed in C:/work/app/src/boot.ts', root, '\\')).toBe('boot failed in src/boot.ts');
  });

  test('a quoted path runs to its closing quote, spaces included', () => {
    expect(portablePaths('boot failed in "C:\\work\\app\\src\\my folder\\boot.ts" at x\\y', root, '\\')).toBe('boot failed in "src/my folder/boot.ts" at x\\y');
  });

  test('leaves the root alone inside a longer path', () => {
    expect(portablePaths('boot failed in /backup/work/app/src/boot.ts, not /work/app/src/boot.ts', '/work/app', '/')).toBe('boot failed in /backup/work/app/src/boot.ts, not src/boot.ts');
  });

  test('on POSIX only drops the root', () => {
    expect(portablePaths('boot failed in /work/app/src/boot.ts and /work/application/x.ts', '/work/app', '/')).toBe('boot failed in src/boot.ts and /work/application/x.ts');
  });
});

describe('the CLI explains a failing baseline', { timeout: 120_000 }, () => {
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  test('prints the failing tests, module errors and their messages (Vitest)', () => {
    const root = project({
      'src/a.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
      'test/a.test.ts': "import { expect, test } from 'vitest';\nimport { add } from '../src/a.ts';\ntest('adds', () => { expect(add(1, 2)).toBe(4); });\n",
      'test/b.test.ts': "import { test } from 'vitest';\nimport { add } from '../src/a.ts';\nthrow new Error('boom while importing b', { cause: new TypeError('invalid worker config') });\ntest('never', () => { add(1, 1); });\n",
    });
    const { status, stderr } = spawnSync(process.execPath, [cli, '--root', root, '--concurrency', '1', '--no-typecheck'], { encoding: 'utf8' });
    expect(status, stderr).toBe(4);
    expect(stderr).toContain('tests fail without mutants (2):');
    expect(stderr).toContain('test/a.test.ts#adds');
    expect(stderr).toMatch(/expected 3 to be 4/);
    expect(stderr).toContain('test/b.test.ts');
    expect(stderr).toContain('boom while importing b');
    expect(stderr).toContain('Caused by: TypeError: invalid worker config');
    expect(stderr).toContain('hint:');
    // Stack frames under the project are shown relative to it.
    expect(stderr).not.toContain(root);
  });
});
