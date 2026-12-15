import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fork } from 'node:child_process';
import { ON_BUN, bunTypescriptVersion, createBunChecker, withBunErrors } from './bun.ts';
import { createClassicChecker } from './classic.ts';
import { createNativeChecker } from './native.ts';
import { createSnapshotChecker } from './snapshot.ts';
import type { TypeChecker, TypecheckBatch, TypecheckMutant, TypecheckWorkerMessage, TypecheckWorkerResult } from './types.ts';

export type { CheckerOptions, TypeChecker, TypecheckBatch, TypecheckMutant, TypecheckInputs, TypecheckSearch } from './types.ts';

export type TypeCheckerOptions = {
  root: string;
  /** Absolute path of the tsconfig to check with (default: `<root>/tsconfig.json`). */
  tsconfig?: string | undefined;
  /** The project runs on Bun: Bun's checker may find the type errors (see createTypeChecker). */
  preferBun?: boolean | undefined;
  /** Progress of a long check (Bun's checker). */
  log?: ((message: string) => void) | undefined;
};

/** `<name>/package.json` in the `node_modules` folder of `from` and of each of its parents, nearest first. */
function candidates(from: string, name: string): string[] {
  const manifests: string[] = [];
  for (let dir = from; ; dir = dirname(dir)) {
    manifests.push(join(dir, 'node_modules', name, 'package.json'));
    if (dirname(dir) === dir) return manifests;
  }
}

/**
 * `<name>/package.json` installed in a `node_modules` folder of `from` or its parents, through symlinks.
 * Not NODE_PATH, which pnpm's bin shims point at every package hoisted out of sight (Vite+'s tsrs too).
 */
function installed(from: string, name: string): string | undefined {
  const manifest = candidates(from, name).find((candidate) => existsSync(candidate));
  return manifest && realpathSync(manifest);
}

/**
 * The `tsrs` (a Rust port of TypeScript 7.1) the project installs, or else the one Vite+ brings
 * for `vp check` (a dependency of `vite-plus`, which a strict install keeps out of the project's
 * `node_modules`): the path of its package.json.
 */
function resolveTsrs(root: string): string | undefined {
  const own = installed(root, 'tsrs');
  if (own) return own;
  const vitePlus = installed(root, 'vite-plus');
  return vitePlus && installed(dirname(vitePlus), 'tsrs');
}

/**
 * A type checker backed by the project's own `typescript`: the compiler API for
 * TypeScript <= 6, the native API (`typescript/unstable/sync`) for 7.0, and the snapshot API
 * that replaced it (`typescript/sync`) for >= 7.1.
 * Without it, its `tsrs`, or the one Vite+ brings, through the same snapshot API (`tsrs/sync`).
 * Without either, Bun's own checker (`bun check`, Bun 1.4+) when `bun` is available.
 * With `preferBun`, Bun's checker also finds the type errors when it bundles the project's
 * TypeScript major: it checks a batch of mutants per build, far faster, with the same verdicts;
 * equivalences still come from the project's TypeScript.
 * Running on Bun, Bun's checker alone for >= 7, without equivalences: the native API reads Node's
 * pipe handles (`child.stdout._handle.fd`), which Bun's child processes lack.
 * Undefined when the project has no tsconfig, or neither of those.
 */
export async function createTypeChecker(options: TypeCheckerOptions): Promise<TypeChecker | undefined> {
  const { root, log } = options;
  const tsconfig = options.tsconfig ?? join(root, 'tsconfig.json');
  if (!existsSync(tsconfig)) return undefined;
  const require = createRequire(join(root, 'package.json'));
  const own = (specifier: string) => {
    try {
      return require.resolve(specifier);
    } catch {
      return undefined;
    }
  };
  const typescript = own('typescript/package.json');
  // Its API runs on Node.js only, like TypeScript 7's (see below).
  const tsrs = typescript || ON_BUN ? undefined : resolveTsrs(root);
  const manifest = typescript ?? tsrs;
  if (!manifest) {
    const bunVersion = bunTypescriptVersion(root);
    return bunVersion === undefined ? undefined : createBunChecker({ root, tsconfig, log }, bunVersion);
  }
  const version: string = JSON.parse(readFileSync(manifest, 'utf8')).version;
  // tsrs through the package found (Vite+'s does not resolve from the project).
  const load = (specifier: string) => import(pathToFileURL((tsrs ? createRequire(tsrs) : require).resolve(specifier)).href);
  const major = Number.parseInt(version, 10);
  const snapshot = async (pkg: 'typescript' | 'tsrs', label: string) => {
    const [sync, { serverFS }] = await Promise.all([load(`${pkg}/sync`), load(`${pkg}/fs`)]);
    return createSnapshotChecker({ sync, serverFS }, { root, tsconfig }, label);
  };
  let checker: TypeChecker;
  if (tsrs) checker = await snapshot('tsrs', `${version} via tsrs`);
  else if (major >= 7) {
    const bunVersion = options.preferBun || ON_BUN ? bunTypescriptVersion(root) : undefined;
    const bun = bunVersion?.startsWith(`${major}.`) ? createBunChecker({ root, tsconfig, log }, bunVersion) : undefined;
    if (ON_BUN) {
      if (!bun) throw new Error(`TypeScript ${version}'s native API runs only on Node.js, and Bun checks with TypeScript ${bunVersion ?? 'none (before Bun 1.4)'}: run mutator with Node.js`);
      checker = bun;
    } else {
      // TypeScript 7.1 replaced the native API's `unstable/sync` with the snapshot API (`sync`).
      const project = own('typescript/sync') ? await snapshot('typescript', version) : createNativeChecker(await load('typescript/unstable/sync'), { root, tsconfig }, version);
      checker = bun ? withBunErrors(project, bun) : project;
    }
  } else {
    const ts = await load('typescript');
    checker = createClassicChecker(ts.default ?? ts, { root, tsconfig });
  }
  return {
    version: checker.version,
    // With tsrs, also everywhere a typescript that would replace it could be installed.
    get inputs() { const inputs = checker.inputs; return { ...inputs, files: [...inputs.files, manifest, ...(tsrs ? candidates(root, 'typescript') : [])] }; },
    check: (mutants) => checker.check(mutants),
    checkAsync: (mutants, onTimeout) => checker.checkAsync(mutants, onTimeout),
    equivalent: (mutants) => checker.equivalent(mutants),
    close: () => checker.close(),
  };
}

// Published builds ship worker.js next to index.js.
const WORKER_FILE = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url));

/**
 * `createTypeChecker(options).checkAsync(mutants)` (and `.equivalent(mutants)`) in a child process, leaving this thread free
 * (e.g. to drive a test run meanwhile). Undefined when there is nothing to check with.
 * With `batchSize`, mutants are checked in batches of that size, in order, and `onBatch` gets each batch's verdicts
 * as soon as they are known.
 */
export function checkInWorker(
  options: Omit<TypeCheckerOptions, 'log'> & { signal?: AbortSignal; batchSize?: number },
  mutants: readonly TypecheckMutant[],
  { onBatch }: { onBatch?: (batch: TypecheckBatch) => void } = {},
): Promise<TypecheckWorkerResult | undefined> {
  const { signal, ...data } = options;
  return new Promise((resolve, reject) => {
    // `execArgv: []`: the parent may run under a test runner's loader flags, which the checker does not need.
    const child = fork(WORKER_FILE, [], { serialization: 'advanced', execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    let settled = false;
    const finish = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
    // Aborted: the result is not needed; stop the child so it does not hold the process.
    signal?.addEventListener('abort', () => { child.kill(); finish(() => resolve(undefined)); }, { once: true });
    child.on('message', (message: TypecheckWorkerMessage) => {
      if ('batch' in message) onBatch?.(message.batch);
      else finish(() => resolve(message.result));
    });
    child.once('error', (error) => finish(() => reject(error)));
    child.once('exit', (code, sig) => finish(() => (code === 0 ? resolve(undefined) : reject(new Error(`typecheck process exited with ${sig ?? `code ${code}`}${stderr ? `: ${stderr.trim().split('\n').at(-1)}` : ''}`)))));
    child.send({ ...data, mutants });
  });
}
