import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type Session, createSession } from '../src/session.ts';

const root = fileURLToPath(new URL('./fixtures/basic', import.meta.url));

describe('vitest session', () => {
  let session: Session;
  beforeAll(async () => {
    session = await createSession({ root, include: (file) => file.includes('/src/') });
  });
  afterAll(async () => {
    await session?.close();
  });

  const find = (original: string, replacement: string) => {
    const m = session.mutants().find((m) => m.original === original && m.replacement === replacement);
    if (!m) throw new Error(`mutant ${original} -> ${replacement} not found`);
    return m;
  };

  test('dry run collects tests, per-test coverage and static coverage', async () => {
    const dry = await session.dryRun();
    expect(dry.failed).toEqual([]);
    expect(dry.tests.map((t) => t.id)).toEqual([
      'test/math.test.ts#add',
      'test/math.test.ts#isAdult > adult',
      'test/math.test.ts#isAdult > child',
      'test/math.test.ts#limit',
    ]);
    expect(dry.tests.every((t) => t.fingerprint.length > 0 && t.durationMs >= 0)).toBe(true);
    expect(dry.coverage.get(find('a + b', 'a - b').key)).toEqual(['test/math.test.ts#add']);
    expect(dry.coverage.get(find('age >= 18', 'age > 18').key)).toEqual([
      'test/math.test.ts#isAdult > adult',
      'test/math.test.ts#isAdult > child',
    ]);
    expect(dry.coverage.get(find('x * 3', 'x / 3').key) ?? []).toEqual([]);
    expect(dry.staticKeys.has(find('10 * 2', '10 / 2').key)).toBe(true);
  });

  test('a covered mutant is killed by the covering test', async () => {
    const result = await session.runMutant(find('a + b', 'a - b').key, ['test/math.test.ts#add'], { timeoutMs: 10_000 });
    expect(result.status).toBe('Killed');
    expect(result.killedBy).toEqual(['test/math.test.ts#add']);
  });

  test('a boundary mutant survives', async () => {
    const tests = ['test/math.test.ts#isAdult > adult', 'test/math.test.ts#isAdult > child'];
    const result = await session.runMutant(find('age >= 18', 'age > 18').key, tests, { timeoutMs: 10_000 });
    expect(result.status).toBe('Survived');
    expect(result.killedBy).toEqual([]);
  });

  test('static mutants are activated before module evaluation', async () => {
    const result = await session.runMutant(find('10 * 2', '10 / 2').key, ['test/math.test.ts#limit'], { timeoutMs: 10_000, isStatic: true });
    expect(result.status).toBe('Killed');
  });

  test('only the selected tests run', async () => {
    // `a - b` is killed by `add`, but `add` is not selected.
    const result = await session.runMutant(find('a + b', 'a - b').key, ['test/math.test.ts#limit'], { timeoutMs: 10_000 });
    expect(result.status).toBe('Survived');
  });
});

describe('parallel sessions', () => {
  test('a second session reuses the dry-run index and gives the same verdicts', async () => {
    const include = (file: string) => file.includes('/src/');
    const [a, b] = await Promise.all([createSession({ root, include }), createSession({ root, include, maxWorkers: 1 })]);
    try {
      const dry = await a.dryRun();
      b.useTestIndex(dry.index);
      const key = a.mutants().find((m) => m.original === 'a + b' && m.replacement === 'a - b')!.key;
      const boundary = a.mutants().find((m) => m.original === 'age >= 18' && m.replacement === 'age > 18')!.key;
      const [killed, survived] = await Promise.all([
        b.runMutant(key, ['test/math.test.ts#add'], { timeoutMs: 10_000 }),
        a.runMutant(boundary, dry.coverage.get(boundary)!, { timeoutMs: 10_000 }),
      ]);
      expect(killed.status).toBe('Killed');
      expect(survived.status).toBe('Survived');
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});

describe('determinism', () => {
  test('a mutant killed in many files is killed on every repetition', { timeout: 120_000 }, async () => {
    const manyRoot = fileURLToPath(new URL('./fixtures/many', import.meta.url));
    const session = await createSession({ root: manyRoot, include: (file) => file.includes('/src/') });
    try {
      const dry = await session.dryRun();
      const mutant = session.mutants().find((m) => m.original === 'a + b' && m.replacement === 'a - b')!;
      const tests = dry.coverage.get(mutant.key)!;
      expect(tests).toHaveLength(6);
      const verdicts: string[] = [];
      for (let i = 0; i < 10; i++) {
        verdicts.push((await session.runMutant(mutant.key, tests, { timeoutMs: 30_000 })).status);
      }
      expect(verdicts).toEqual(Array(10).fill('Killed'));

      // A cancelled (early-exited) run must not leak into the next one.
      const survivor = session.mutants().find((m) => m.original === 'x >= 0' && m.replacement === 'x > 0')!;
      const alternating: string[] = [];
      for (let i = 0; i < 5; i++) {
        alternating.push((await session.runMutant(mutant.key, tests, { timeoutMs: 30_000 })).status);
        alternating.push((await session.runMutant(survivor.key, dry.coverage.get(survivor.key)!, { timeoutMs: 30_000 })).status);
      }
      expect(alternating).toEqual(Array(5).fill(['Killed', 'Survived']).flat());
    } finally {
      await session.close();
    }
  });
});

describe('early exit inside a test file', () => {
  test('stops at the first failing test of the file', async () => {
    const earlyRoot = fileURLToPath(new URL('./fixtures/early', import.meta.url));
    const session = await createSession({ root: earlyRoot, include: (file) => file.includes('/src/') });
    try {
      const dry = await session.dryRun();
      const mutant = session.mutants().find((m) => m.original === 'a + b' && m.replacement === 'a - b')!;
      const tests = dry.coverage.get(mutant.key)!;
      expect(tests).toHaveLength(30);
      const result = await session.runMutant(mutant.key, tests, { timeoutMs: 30_000 });
      expect(result.status).toBe('Killed');
      expect(result.killedBy).toEqual(['test/m.test.ts#add 1']);
      // Without early exit every failing test is recorded (the kill matrix), and the next
      // early-exit run is not affected.
      const all = await session.runMutant(mutant.key, tests, { timeoutMs: 30_000, earlyExit: false });
      expect(all.status).toBe('Killed');
      expect(all.killedBy).toHaveLength(30);
      expect((await session.runMutant(mutant.key, tests, { timeoutMs: 30_000 })).killedBy).toEqual(['test/m.test.ts#add 1']);
    } finally {
      await session.close();
    }
  });
});

describe('edge cases', () => {
  const edgeRoot = fileURLToPath(new URL('./fixtures/edge', import.meta.url));
  let session: Session;
  let dry: Awaited<ReturnType<Session['dryRun']>>;
  beforeAll(async () => {
    session = await createSession({ root: edgeRoot, include: (file) => file.includes('/edge/src/') });
    dry = await session.dryRun();
  });
  afterAll(async () => {
    await session?.close();
  });

  const find = (file: string, original: string, replacement: string) => {
    const m = session.mutants().find((m) => m.file.endsWith(file) && m.original === original && m.replacement === replacement);
    if (!m) throw new Error(`mutant ${original} -> ${replacement} not found`);
    return m;
  };
  const isPosFalse = () => find('sign.ts', 'x > 0', 'false').key;

  test('concurrent tests are all credited with coverage', async () => {
    expect(dry.failed).toEqual([]);
    const covering = dry.coverage.get(isPosFalse())!;
    const concurrent = covering.filter((id) => id.startsWith('test/concurrent.test.ts')).sort();
    expect(concurrent).toEqual(['test/concurrent.test.ts#neg', 'test/concurrent.test.ts#pos']);
    const result = await session.runMutant(isPosFalse(), concurrent, { timeoutMs: 10_000 });
    expect(result.status).toBe('Killed');
    expect(result.killedBy).toEqual(['test/concurrent.test.ts#pos']);
  });

  test('a duplicate test name is reported with its own id', async () => {
    const result = await session.runMutant(isPosFalse(), ['test/dupes.test.ts#case', 'test/dupes.test.ts#case#2'], { timeoutMs: 10_000 });
    expect(result.status).toBe('Killed');
    expect(result.killedBy).toEqual(['test/dupes.test.ts#case#2']);
  });

  test('hitting the hit limit is a timeout', async () => {
    const result = await session.runMutant(find('spin.ts', 'i--', 'i++').key, ['test/spin.test.ts#countdown'], { timeoutMs: 10_000, hitLimit: 1000 });
    // No test failed on its own: a timeout names no killing test.
    expect(result).toMatchObject({ status: 'Timeout', timeoutCause: 'hitLimit', killedBy: [] });
  });

  test('verdicts after a timeout are not affected by the stuck run', async () => {
    const spin = find('spin.ts', 'i--', 'i++').key;
    const timedOut = await session.runMutant(spin, ['test/spin.test.ts#countdown'], { timeoutMs: 500, hitLimit: Number.MAX_SAFE_INTEGER });
    expect(timedOut).toMatchObject({ status: 'Timeout', timeoutCause: 'time', killedBy: [] });
    const boundary = find('sign.ts', 'x > 0', 'x >= 0').key;
    const survived = await session.runMutant(boundary, dry.coverage.get(boundary)!, { timeoutMs: 10_000 });
    expect(survived.status).toBe('Survived');
    const killed = await session.runMutant(isPosFalse(), ['test/dupes.test.ts#case#2'], { timeoutMs: 10_000 });
    expect(killed).toMatchObject({ status: 'Killed', killedBy: ['test/dupes.test.ts#case#2'] });
  });
});

describe('a run that outlasts its budget', { timeout: 60_000 }, () => {
  let session: Session;
  let dry: Awaited<ReturnType<Session['dryRun']>>;
  beforeAll(async () => {
    session = await createSession({ root: fileURLToPath(new URL('./fixtures/slow', import.meta.url)), include: (file) => file.includes('/slow/src/') });
    dry = await session.dryRun();
    expect(dry.failed).toEqual([]);
  });
  afterAll(async () => {
    await session?.close();
  });

  const find = (original: string, replacement: string) => session.mutants().find((m) => m.original === original && m.replacement === replacement)!;
  // Survives: no test reaches the last step. All eight steps take 3.2 s.
  const survivor = () => find('step >= 8', 'step > 8').key;
  const steps = Array.from({ length: 8 }, (_, i) => `test/steps.test.ts#step ${i + 1}`);

  test('goes on while its tests still finish', async () => {
    const stopped = await session.runMutant(survivor(), steps, { timeoutMs: 2000, stallMs: 10_000 });
    expect(stopped).toMatchObject({ status: 'Timeout', timeoutCause: 'time' });
    const extended = await session.runMutant(survivor(), steps, { timeoutMs: 2000, stallMs: 10_000, extension: { idleMs: 2000, maxMs: 30_000 } });
    expect(extended).toMatchObject({ status: 'Survived', killedBy: [] });
    expect(extended.durationMs).toBeGreaterThan(2000);
  });

  test('is stopped at the end of its extension, with a cause that needs no longer run', async () => {
    const result = await session.runMutant(survivor(), steps, { timeoutMs: 1500, extension: { idleMs: 2000, maxMs: 2500 } });
    expect(result).toMatchObject({ status: 'Timeout', timeoutCause: 'extensionTime' });
    expect(result.durationMs).toBeGreaterThanOrEqual(2400);
  });

  test('is stopped at its budget when no test finished lately', async () => {
    const spin = find('i--', 'i++').key;
    const result = await session.runMutant(spin, ['test/steps.test.ts#countdown'], { timeoutMs: 4000, hitLimit: Number.MAX_SAFE_INTEGER, extension: { idleMs: 500, maxMs: 30_000 } });
    expect(result).toMatchObject({ status: 'Timeout', timeoutCause: 'time' });
    expect(result.durationMs).toBeLessThan(10_000);
  });
});

describe('test files that fail to load under a mutant', () => {
  const loadRoot = fileURLToPath(new URL('./fixtures/load', import.meta.url));
  let session: Session;
  beforeAll(async () => {
    session = await createSession({ root: loadRoot, include: (file) => file.includes('/load/src/') });
    expect((await session.dryRun()).failed).toEqual([]);
  });
  afterAll(async () => {
    await session?.close();
  });

  const find = (original: string, replacement: string) => {
    const m = session.mutants().find((m) => m.original === original && m.replacement === replacement);
    if (!m) throw new Error(`mutant ${original} -> ${replacement} not found`);
    return m;
  };

  test('a file that throws while loading is a runtime error naming the file', async () => {
    const result = await session.runMutant(find('i === 0', 'false').key, ['test/boot.test.ts#boots'], { timeoutMs: 10_000, isStatic: true });
    expect(result).toMatchObject({ status: 'RuntimeError', killedBy: ['test/boot.test.ts'], reason: 'error: test/boot.test.ts: boot failed' });
  });

  test('a file stopped by the hit limit while loading is a timeout', async () => {
    const result = await session.runMutant(find('i--', 'i++').key, ['test/boot.test.ts#boots'], { timeoutMs: 10_000, isStatic: true, hitLimit: 1000 });
    expect(result).toMatchObject({ status: 'Timeout', timeoutCause: 'hitLimit', killedBy: [] });
  });

  test('a file that failed to load under one mutant does not decide the next mutant', async () => {
    const broken = await session.runMutant(find('i === 0', 'false').key, ['test/boot.test.ts#boots'], { timeoutMs: 10_000, isStatic: true });
    expect(broken.status).toBe('RuntimeError');
    // The next run does not run boot.test.ts; Vitest still lists it, with its error, among the run's modules.
    const result = await session.runMutant(find('x > 0', 'x >= 0').key, ['test/positive.test.ts#positive'], { timeoutMs: 10_000 });
    expect(result).toMatchObject({ status: 'Survived', killedBy: [] });
  });
});

describe('a file a cancelled run never started', () => {
  test.each(['vitest.config.ts', 'vitest.no-queue.config.ts'])('keeps no result from an earlier mutant with %s', async (config) => {
    const cancelRoot = fileURLToPath(new URL('./fixtures/cancel', import.meta.url));
    // One worker and files in name order: a.test.ts fails first, and the cancel stops b.test.ts before it starts.
    const session = await createSession({ root: cancelRoot, configFile: join(cancelRoot, config), include: (file) => file.includes('/cancel/src/'), maxWorkers: 1 });
    try {
      expect((await session.dryRun()).failed).toEqual([]);
      const find = (original: string, replacement: string) => session.mutants().find((m) => m.original === original && m.replacement === replacement)!;
      const tests = ['test/a.test.ts#adds', 'test/b.test.ts#boots'];
      const broken = await session.runMutant(find('true', 'false').key, tests, { timeoutMs: 10_000, isStatic: true });
      expect(broken).toMatchObject({ status: 'RuntimeError', killedBy: ['test/a.test.ts', 'test/b.test.ts'] });
      const killed = await session.runMutant(find('a + b', 'a - b').key, tests, { timeoutMs: 10_000 });
      expect(killed).toMatchObject({ status: 'Killed', killedBy: ['test/a.test.ts#adds'] });
    } finally {
      await session.close();
    }
  });
});

// @cloudflare/vitest-plugin throws on messages outside its socket's lifetime (#126). A stray
// error fails this file as unhandled.
describe('a Workers pool', () => {
  const socketRoot = fileURLToPath(new URL('./fixtures/socket-pool', import.meta.url));
  const open = async (maxWorkers: number) => {
    const session = await createSession({ root: socketRoot, include: (file) => file.includes('/socket-pool/src/'), maxWorkers });
    expect((await session.dryRun()).failed).toEqual([]);
    const find = (original: string) => session.mutants().find((m) => m.original === original)!.key;
    return { session, find };
  };

  test('survives a message that arrives after a timed-out worker stopped', { timeout: 60_000 }, async () => {
    const { session, find } = await open(1);
    try {
      expect((await session.runMutant(find('false'), ['test/a.test.ts#finishes'], { timeoutMs: 4000 })).status).toBe('Timeout');
      expect((await session.runMutant(find('true'), ['test/a.test.ts#works'], { timeoutMs: 20_000 })).status).toBe('Killed');
    } finally {
      await session.close();
    }
  });

  test('does not charge a slow worker start to a mutant that only runs inside tests', { timeout: 60_000 }, async () => {
    const { session, find } = await open(2);
    try {
      const tests = ['test/a.test.ts#works', 'test/b.test.ts#works'];
      // One of the two workers starts after 1500 ms; run them one at a time to wait for both.
      for (const id of tests) expect((await session.runMutant(find('true'), [id], { timeoutMs: 1000 })).status).toBe('Killed');
    } finally {
      await session.close();
    }
  });

  test('survives a cancel while another worker is starting', { timeout: 60_000 }, async () => {
    const { session, find } = await open(2);
    try {
      const tests = ['test/a.test.ts#works', 'test/b.test.ts#works'];
      expect((await session.runMutant(find('true'), tests, { timeoutMs: 20_000 })).status).toBe('Killed');
    } finally {
      await session.close();
    }
  });
});

describe('process hygiene', () => {
  test('closing a healthy session lets the Node process exit promptly', { timeout: 20_000 }, () => {
    const entry = new URL('../src/session.ts', import.meta.url).href;
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { createSession } from ${JSON.stringify(entry)};
      const session = await createSession({ root: process.cwd(), include: (file) => file.includes('/src/'), maxWorkers: 1 });
      const dry = await session.dryRun();
      if (dry.failed.length || !dry.tests.length) throw new Error(JSON.stringify({ failed: dry.failed, messages: [...dry.failures ?? []] }));
      await session.close();
      const closed = performance.now();
      process.once('beforeExit', () => console.log(performance.now() - closed));
    `], { cwd: root, encoding: 'utf8', timeout: 15_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toBeLessThan(1_000);
  });

  test('a timed-out (infinite loop) run leaves no process behind after close', { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mutator-worker-pid-'));
    const pidFile = join(dir, 'worker.pid');
    const previous = process.env.MUTATOR_TEST_WORKER_PID;
    process.env.MUTATOR_TEST_WORKER_PID = pidFile;
    let session: Session | undefined;
    try {
      const edgeRoot = fileURLToPath(new URL('./fixtures/edge', import.meta.url));
      session = await createSession({ root: edgeRoot, include: (file) => file.includes('/edge/src/') });
      await session.dryRun();
      rmSync(pidFile, { force: true });
      const spin = session.mutants().find((m) => m.file.endsWith('spin.ts') && m.original === 'i--' && m.replacement === 'i++')!;
      const result = await session.runMutant(spin.key, ['test/spin.test.ts#countdown'], { timeoutMs: 1500, hitLimit: Number.MAX_SAFE_INTEGER });
      expect(result.status).toBe('Timeout');
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(pid).toBeGreaterThan(0);
      expect(pid).not.toBe(process.pid);
      await session.close();
      await expect.poll(() => {
        try { process.kill(pid, 0); return true; } catch { return false; }
      }, { timeout: 5000 }).toBe(false);
    } finally {
      await session?.close();
      if (previous === undefined) delete process.env.MUTATOR_TEST_WORKER_PID;
      else process.env.MUTATOR_TEST_WORKER_PID = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a timed-out worker stuck in a loop stops burning CPU', { timeout: 60_000 }, async () => {
    const edgeRoot = fileURLToPath(new URL('./fixtures/edge', import.meta.url));
    const session = await createSession({ root: edgeRoot, include: (file) => file.includes('/edge/src/') });
    try {
      await session.dryRun();
      const spin = session.mutants().find((m) => m.file.endsWith('spin.ts') && m.original === 'i--' && m.replacement === 'i++')!;
      const result = await session.runMutant(spin.key, ['test/spin.test.ts#countdown'], { timeoutMs: 500, hitLimit: Number.MAX_SAFE_INTEGER });
      expect(result.status).toBe('Timeout');
      const before = process.cpuUsage();
      const started = performance.now();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const used = process.cpuUsage(before);
      const share = (used.user + used.system) / 1000 / (performance.now() - started);
      expect(share).toBeLessThan(0.5);
    } finally {
      await session.close();
    }
  });

  test('a run that stops making progress times out on the stall budget, not the total', { timeout: 60_000 }, async () => {
    const edgeRoot = fileURLToPath(new URL('./fixtures/edge', import.meta.url));
    const session = await createSession({ root: edgeRoot, include: (file) => file.includes('/edge/src/') });
    try {
      await session.dryRun();
      const spin = session.mutants().find((m) => m.file.endsWith('spin.ts') && m.original === 'i--' && m.replacement === 'i++')!;
      const started = performance.now();
      const result = await session.runMutant(spin.key, ['test/spin.test.ts#countdown'], { timeoutMs: 120_000, stallMs: 1500, hitLimit: Number.MAX_SAFE_INTEGER });
      expect(result.status).toBe('Timeout');
      expect(performance.now() - started).toBeLessThan(15_000);
    } finally {
      await session.close();
    }
  });

  test('synchronous tests report while they run: they do not look stuck', { timeout: 60_000 }, async () => {
    const syncRoot = fileURLToPath(new URL('./fixtures/sync', import.meta.url));
    const session = await createSession({ root: syncRoot, include: (file) => file.includes('/sync/src/') });
    try {
      expect((await session.dryRun()).failed).toEqual([]);
      const survivor = session.mutants().find((m) => m.original === 'n / 2' && m.replacement === 'n * 2')!;
      const steps = Array.from({ length: 10 }, (_, i) => `test/half.test.ts#step ${i + 1}`);
      // 5 s of tests, 500 ms each.
      const result = await session.runMutant(survivor.key, steps, { timeoutMs: 40_000, stallMs: 4000 });
      expect(result.status).toBe('Survived');
    } finally {
      await session.close();
    }
  });
});

describe('excludesTestFile', () => {
  const projects = fileURLToPath(new URL('./fixtures/projects', import.meta.url));
  let session: Session;
  beforeAll(async () => {
    session = await createSession({ root: projects, include: () => false });
  });
  afterAll(async () => {
    await session.close();
  });

  test('a file one project excludes on purpose is excluded, judged against that project root', async () => {
    expect((await session.testFiles()).map((f) => f.slice(projects.length + 1))).toEqual(['a/ok.test.ts', 'b/ok.test.ts']);
    expect(session.excludesTestFile!(join(projects, 'a/skipped/x.test.ts'))).toBe(true);
    // Not collected by b (outside its include), but b does not exclude it, and a's `**/skipped/**` does not reach outside a.
    expect(session.excludesTestFile!(join(projects, 'b/skipped/x.test.ts'))).toBe(false);
  });
});

describe('a runtime without module.syncBuiltinESMExports', () => {
  // workerd (@cloudflare/vitest-pool-workers) exports the function but throws from it.
  test('the dry run and mutant runs still work', async () => {
    const session = await createSession({
      root: fileURLToPath(new URL('./fixtures/no-sync-builtins', import.meta.url)),
      include: (file) => file.includes('/src/'),
    });
    try {
      const dry = await session.dryRun();
      expect(dry.failed).toEqual([]);
      expect(dry.tests.map((t) => t.id)).toEqual(['test/math.test.ts#add']);
      const key = session.mutants().find((m) => m.original === 'a + b' && m.replacement === 'a - b')!.key;
      const result = await session.runMutant(key, ['test/math.test.ts#add'], { timeoutMs: 10_000 });
      expect(result.status).toBe('Killed');
    } finally {
      await session.close();
    }
  });
});

describe('run-time inputs', () => {
  const readsRoot = fileURLToPath(new URL('./fixtures/reads', import.meta.url));

  test('the dry run records the files and environment variables each test file reads', async () => {
    // As in a fresh checkout: Vite creates node_modules/.vite during the run, which touches the root directory.
    rmSync(join(readsRoot, 'node_modules'), { recursive: true, force: true });
    const session = await createSession({ root: readsRoot, include: (file) => file.includes('/reads/src/') });
    try {
      const dry = await session.dryRun();
      expect(dry.failed).toEqual([]);
      // Vitest looks up each file's snapshot file: a snapshot added or edited later changes the key too.
      expect(Object.fromEntries(dry.reads ?? [])).toEqual({
        'test/all-env.test.ts': ['test/__snapshots__/all-env.test.ts.snap'],
        'test/none.test.ts': ['test/__snapshots__/none.test.ts.snap'],
        'test/reads.test.ts': ['.', 'fixtures\0**', 'fixtures/cases', 'fixtures/cases/a.txt', 'fixtures/data.json', 'fixtures/missing.json', 'src', 'test/__snapshots__/reads.test.ts.snap'],
        'test/writes-env.test.ts': ['test/__snapshots__/writes-env.test.ts.snap'],
      });
      // Node's module loader reads WATCH_REPORT_DEPENDENCIES on its own: not an input of the test.
      expect(Object.fromEntries(dry.env ?? [])).toEqual({
        'test/all-env.test.ts': ['*', 'MUTATOR_READS_AFTER_LISTING'],
        'test/reads.test.ts': ['MUTATOR_READS_FLAG', 'MUTATOR_READS_META', 'MUTATOR_READS_OTHER'],
      });
    } finally {
      await session.close();
    }
  });
});
