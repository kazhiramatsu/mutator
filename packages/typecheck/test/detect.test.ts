import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { bunTypescriptVersion } from '../src/bun.ts';
import { checkInWorker, createTypeChecker } from '../src/index.ts';
import type { TypecheckMutant } from '../src/types.ts';

const fixture = fileURLToPath(new URL('./fixtures/basic', import.meta.url));
const tmp = fileURLToPath(new URL('../../../.tmp', import.meta.url));
const require = createRequire(import.meta.url);
const roots: string[] = [];
// Only a missing Bun (or one without its checker) skips the Bun tests.
const hasBun = bunTypescriptVersion(fixture) !== undefined;

/** A fresh copy of the fixture with an empty `node_modules`, removed after the tests. */
function copyFixture(name: string): string {
  const root = join(tmp, `tc-${name}-${process.pid}`);
  roots.push(root);
  rmSync(root, { recursive: true, force: true });
  cpSync(fixture, root, { recursive: true });
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  return root;
}

function projectWith(alias: 'typescript6' | 'typescript7' | 'typescript71'): string {
  const root = copyFixture(alias);
  symlinkSync(dirname(require.resolve(`${alias}/package.json`)), join(root, 'node_modules/typescript'));
  return root;
}

const installed = (name: string) => dirname(require.resolve(`${name}/package.json`));

/**
 * A copy of the fixture outside the workspace, whose own typescript would resolve, with these packages:
 * `tsrs`, `typescript` (7), and `vite-plus`, whose tsrs a strict install keeps out of the project's `node_modules`.
 */
function isolatedProject(...packages: ('tsrs' | 'typescript' | 'vite-plus')[]): string {
  // Windows' tmpdir() may be an 8.3 alias (RUNNER~1), which the compiler reports by its long name.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'tc-isolated-')));
  roots.push(root);
  cpSync(fixture, root, { recursive: true });
  mkdirSync(join(root, 'node_modules'));
  if (packages.includes('tsrs')) symlinkSync(installed('tsrs'), join(root, 'node_modules/tsrs'));
  if (packages.includes('typescript')) symlinkSync(installed('typescript7'), join(root, 'node_modules/typescript'));
  if (packages.includes('vite-plus')) {
    const vitePlus = join(root, 'node_modules/.pnpm/vite-plus@1.0.0/node_modules');
    mkdirSync(vitePlus, { recursive: true });
    mkdirSync(join(vitePlus, 'vite-plus'));
    writeFileSync(join(vitePlus, 'vite-plus/package.json'), JSON.stringify({ name: 'vite-plus', version: '1.0.0', dependencies: { tsrs: '*' } }));
    symlinkSync(installed('tsrs'), join(vitePlus, 'tsrs'));
    symlinkSync(join(vitePlus, 'vite-plus'), join(root, 'node_modules/vite-plus'));
  }
  return root;
}

const tsrsVersion: string = require('tsrs/package.json').version;

/** In `root`'s copy of the fixture: `bad` breaks the return type of `len`, `fine` does not, `eq` is proven equivalent. */
function mutantsIn(root: string): Record<'bad' | 'fine' | 'eq', TypecheckMutant> {
  const file = join(root, 'src/a.ts');
  const start = readFileSync(file, 'utf8').indexOf('s.length');
  const chain = join(root, 'src/chain.ts');
  const at = readFileSync(chain, 'utf8').indexOf('box?.value') + 3;
  return {
    bad: { key: 'bad', file, range: { start, end: start + 8 }, replacement: '"x"' },
    fine: { key: 'fine', file, range: { start, end: start + 8 }, replacement: '0' },
    eq: { key: 'eq', file: chain, range: { start: at, end: at + 2 }, replacement: '.' },
  };
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe('createTypeChecker', () => {
  test.each([
    ['typescript6', /^6\./],
    ['typescript7', /^7\.0\./],
    ['typescript71', /^7\.1\./],
  ] as const)('uses the project typescript (%s)', async (alias, version) => {
    const root = projectWith(alias);
    const checker = await createTypeChecker({ root });
    expect(checker).toBeDefined();
    try {
      expect(checker!.version).toMatch(version);
      const { bad, fine, eq } = mutantsIn(root);
      expect([...checker!.check([bad, fine]).keys()]).toEqual(['bad']);
      expect(checker!.equivalent([eq])).toEqual(new Map([['eq', 'equivalent: box is never nullish']]));
    } finally {
      checker!.close();
    }
  });

  test.each([
    ['its own', ['tsrs']],
    ['the one Vite+ brings', ['vite-plus']],
  ] as const)('without typescript, checks with tsrs: %s', async (_, packages) => {
    const root = isolatedProject(...packages);
    const checker = await createTypeChecker({ root });
    expect(checker?.version).toBe(`${tsrsVersion} via tsrs`);
    try {
      const { bad, fine, eq } = mutantsIn(root);
      expect([...checker!.check([bad, fine]).keys()]).toEqual(['bad']);
      expect(checker!.equivalent([eq])).toEqual(new Map([['eq', 'equivalent: box is never nullish']]));
      // Installing typescript, which would replace tsrs, there or in a parent folder invalidates the verdicts.
      expect(checker!.inputs.files).toEqual(expect.arrayContaining([
        join(root, 'src/a.ts'), join(installed('tsrs'), 'package.json'),
        join(root, 'node_modules/typescript/package.json'), join(dirname(root), 'node_modules/typescript/package.json'),
      ]));
    } finally {
      checker!.close();
    }
  });

  test('the project typescript comes ahead of tsrs', async () => {
    const root = isolatedProject('tsrs', 'vite-plus', 'typescript');
    const checker = await createTypeChecker({ root });
    try {
      expect(checker!.version).toMatch(/^7\.\d+\.\d+$/);
    } finally {
      checker!.close();
    }
  });

  test.skipIf(!hasBun)('falls back to Bun\'s checker without typescript', async () => {
    // Outside the workspace, whose own typescript would resolve.
    const root = mkdtempSync(join(tmpdir(), 'tc-bun-'));
    roots.push(root);
    cpSync(fixture, root, { recursive: true });
    const checker = await createTypeChecker({ root });
    expect(checker?.version).toMatch(/^7\.\d+\.\d+ via bun check$/);
    try {
      const { bad, fine } = mutantsIn(root);
      expect([...checker!.check([bad, fine]).keys()]).toEqual(['bad']);
    } finally {
      checker!.close();
    }
  });

  test.skipIf(!hasBun).each([
    ['typescript7', /^7\.\d+\.\d+ via bun check$/],
    ['typescript71', /^7\.\d+\.\d+ via bun check$/],
    ['typescript6', /^6\./],
  ] as const)('with preferBun, Bun finds the type errors only for its own TypeScript major (%s)', async (alias, version) => {
    const root = projectWith(alias);
    const checker = await createTypeChecker({ root, preferBun: true });
    try {
      expect(checker!.version).toMatch(version);
      const { bad, fine, eq } = mutantsIn(root);
      expect([...checker!.check([bad, fine]).keys()]).toEqual(['bad']);
      // Bun proves no equivalences: they still come from the project's TypeScript.
      expect(checker!.equivalent([eq])).toEqual(new Map([['eq', 'equivalent: box is never nullish']]));
    } finally {
      checker!.close();
    }
  });

  /** createTypeChecker run by `bun` (a child process): its version and verdicts on `mutants`, or its error. */
  const runOnBun = (root: string, mutants: readonly TypecheckMutant[]) => {
    const script = `const { createTypeChecker } = await import(${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)});
      const mutants = ${JSON.stringify(mutants)};
      try {
        const checker = await createTypeChecker({ root: ${JSON.stringify(root)} });
        console.log(JSON.stringify({ version: checker.version, errors: [...checker.check(mutants).keys()], asyncErrors: [...(await checker.checkAsync(mutants)).keys()], equivalent: [...checker.equivalent(mutants).keys()] }));
        checker.close();
      } catch (error) {
        console.log(JSON.stringify({ error: error.message }));
      }`;
    // A native API child left running keeps `bun` from exiting.
    const { stdout, stderr, status, error } = spawnSync('bun', ['-e', script], { encoding: 'utf8', timeout: 30_000 });
    expect({ status, error }, stderr).toEqual({ status: 0, error: undefined });
    return JSON.parse(stdout);
  };

  test.skipIf(!hasBun)('on Bun, Bun\'s checker alone checks TypeScript 7, whose native API needs Node.js', () => {
    const root = projectWith('typescript7');
    const { bad, fine, eq } = mutantsIn(root);
    expect(runOnBun(root, [bad, fine, eq])).toEqual({ version: expect.stringMatching(/^7\.\d+\.\d+ via bun check$/), errors: ['bad'], asyncErrors: ['bad'], equivalent: [] });
  });

  test.skipIf(!hasBun)('on Bun, a TypeScript major other than its checker\'s is an error naming Node.js', () => {
    const root = copyFixture('ts99');
    mkdirSync(join(root, 'node_modules/typescript'));
    writeFileSync(join(root, 'node_modules/typescript/package.json'), JSON.stringify({ version: '99.0.0' }));
    expect(runOnBun(root, []).error).toMatch(/^TypeScript 99\.0\.0's native API runs only on Node\.js, .*: run mutator with Node\.js$/);
  });

  test('returns undefined without typescript or tsconfig', async () => {
    const root = join(tmp, `tc-none-${process.pid}`);
    roots.push(root);
    mkdirSync(root, { recursive: true });
    expect(await createTypeChecker({ root })).toBeUndefined();
  });
});

describe('checkInWorker', () => {
  test.each<[boolean, RegExp]>([
    [false, /^7\.\d+\.\d+$/],
    ...(hasBun ? [[true, /^7\.\d+\.\d+ via bun check$/] as [boolean, RegExp]] : []),
  ])('checks off the main thread, reporting equivalences too (preferBun: %s)', async (preferBun, version) => {
    const root = projectWith('typescript7');
    const { bad, fine, eq } = mutantsIn(root);
    const checked = await checkInWorker({ root, preferBun }, [bad, fine, eq]);
    expect(checked?.version).toMatch(version);
    expect([...checked!.errors.keys()]).toEqual(['bad']);
    expect(checked?.equivalent).toEqual(new Map([['eq', 'equivalent: box is never nullish']]));
    expect(checked?.inputs.files).toContain(join(root, 'src/chain.ts'));
  });

  test.each(['typescript6', 'typescript7', 'typescript71', 'tsrs'] as const)('streams results per batch, in the given order, before the final result (%s)', async (alias) => {
    const root = alias === 'tsrs' ? isolatedProject('tsrs') : projectWith(alias);
    const { bad, fine, eq } = mutantsIn(root);
    const batches: { keys: string[]; errors: string[]; equivalent: string[] }[] = [];
    const checked = await checkInWorker({ root, batchSize: 1 }, [fine, bad, eq], {
      onBatch: (batch) => batches.push({ keys: batch.keys, errors: [...batch.errors.keys()], equivalent: [...batch.equivalent.keys()] }),
    });
    expect(batches).toEqual([
      { keys: ['fine'], errors: [], equivalent: [] },
      { keys: ['bad'], errors: ['bad'], equivalent: [] },
      { keys: ['eq'], errors: [], equivalent: ['eq'] },
    ]);
    expect([...checked!.errors.keys()]).toEqual(['bad']);
    expect([...checked!.equivalent.keys()]).toEqual(['eq']);
  });

  test('is undefined without typescript or tsconfig', async () => {
    const root = join(tmp, `tc-none-worker-${process.pid}`);
    roots.push(root);
    mkdirSync(root, { recursive: true });
    expect(await checkInWorker({ root }, [])).toBeUndefined();
  });
});
