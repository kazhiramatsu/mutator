import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, matchesGlob, normalize, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { debuglog } from 'node:util';
import {
  type DryRunResult,
  type MutantRunResult,
  type RunReport,
  type Session,
  type SpawnedCommand,
  type TestInfo,
  type TestLocation,
  DEFAULT_HIT_LIMIT,
  classifyRun,
  describeError,
  emptyDryRun,
  hash,
  numberDuplicates,
  RECURSIVE_READ,
  RunnerSetupError,
  testFingerprint,
  relativePath as relative,
} from '@mizchi/mutator-core';
import type { TestCase, TestModule, TestProject, TestRunResult, Vitest } from 'vitest/node';
import type { Plugin } from 'vitest/config';
import { WORKERS_POOL, guardWorkersPool } from './pool-guard.ts';
import { HeartbeatStore } from './heartbeat.ts';
import { INSTRUMENT_PLUGIN, MutantRegistry, type PluginOptions, mutatorPlugin } from './plugin.ts';
import type {} from './provided.ts';
import { RunClock } from './run-clock.ts';
import { resolveTestRuntime } from './runtime.ts';
import { collectDeps, relatedTestFiles } from './dependencies.ts';

// The runner contract lives in core; re-exported for convenience.
export type { DryRunResult, MutantRunResult, RunMutantOptions, Session, TestLocation } from '@mizchi/mutator-core';

// Published builds ship setup.js next to session.js.
const SETUP_FILE = realpathSync.native(fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './setup.ts' : './setup.js', import.meta.url)));
// Matches the setup file's module id, which Vite writes with forward slashes on every platform.
const SETUP_ID = new RegExp(`^${SETUP_FILE.replaceAll('\\', '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[?#]|$)`);
const debug = debuglog('mutator');
// Project plugins can use the same name. Only trust the transform installed here.
const SESSION_PLUGIN = Symbol(INSTRUMENT_PLUGIN);
const isSessionPlugin = (plugin: Plugin) => SESSION_PLUGIN in plugin;

export interface SessionOptions extends PluginOptions {
  root: string;
  /** Path to a vitest config file; defaults to vitest's own lookup from `root`. */
  configFile?: string;
  /** Maximum test workers for this Vitest session. */
  maxWorkers?: number;
  /** Stop a mutant run at the first failing test (default: true). */
  earlyExit?: boolean;
  /**
   * Vitest pool (default: 'forks'). Forks are force-killed on timeout, and one crashing
   * cannot take the CLI down; force-terminating a thread stuck in a loop occasionally
   * crashes the whole process. 'threads' starts faster.
   */
  pool?: 'threads' | 'forks';
}

/**
 * Observes failures and the test modules started while a mutant run is in flight. Kills
 * are taken from these observations instead of the final task states, because a cancelled
 * run may report its failed test as pending. A run's result lists every module the Vitest
 * instance has run, and a module the run never started keeps the results of an earlier
 * mutant: only the started ones belong to this run.
 */
class FailureWatch {
  failed: TestCase[] = [];
  /** Ids of the test modules started since `arm`. */
  started = new Set<string>();
  private onFailure: (() => void) | undefined;
  private clock: RunClock | undefined;

  arm(onFailure: (() => void) | undefined, clock: RunClock): void {
    this.failed = [];
    this.started = new Set();
    this.onFailure = onFailure;
    this.clock = clock;
  }

  disarm(): { failed: TestCase[]; started: ReadonlySet<string> } {
    this.onFailure = undefined;
    this.clock = undefined;
    return { failed: this.failed, started: this.started };
  }

  // Vitest reports a module as queued when a worker starts it, before its imports.
  onTestModuleQueued(module: TestModule): void {
    if (this.onFailure) this.started.add(module.id);
  }

  // The worker waits for this report before it runs the module's tests.
  onTestModuleCollected(module: TestModule): void {
    this.clock?.loaded(module.id);
  }

  onTestModuleEnd(module: TestModule): void {
    this.clock?.finished(module.id);
  }

  onTestCaseReady(): void {
    this.clock?.progress();
  }

  onTestCaseResult(test: TestCase): void {
    this.clock?.progress();
    if (!this.onFailure) return;
    this.started.add(test.module.id);
    if (test.result().state !== 'failed') return;
    this.failed.push(test);
    const notify = this.onFailure;
    if (this.failed.length === 1) notify();
  }
}

export async function createSession(options: SessionOptions): Promise<Session> {
  const registry = new MutantRegistry();
  const heartbeats = new HeartbeatStore();
  // Each instance gets its own watch so a closed instance cannot report into the next run.
  let { vitest, watch } = await start(options, registry);
  const locations = new Map<string, TestLocation>();
  // Vitest task id -> our test id (which disambiguates duplicate names).
  const byTask = new Map<string, string>();
  const locate = (id: string, location: TestLocation) => {
    locations.set(id, location);
    byTask.set(location.taskId, id);
  };
  const idOf = (test: TestCase) => byTask.get(test.id) ?? testId(options.root, test, vitest.projects.length > 1);

  const sessionEarlyExit = options.earlyExit !== false;
  const run = async (
    active: string | null,
    hitLimit: number,
    specs: Parameters<Vitest['runTestSpecifications']>[0],
    earlyExit = sessionEarlyExit,
    heartbeat?: string,
  ) => {
    const context = { active, hitLimit, earlyExit, ...(heartbeat ? { heartbeat } : {}) };
    vitest.provide('mutator', context);
    for (const project of vitest.projects) project.provide('mutator', context);
    return vitest.runTestSpecifications(specs);
  };

  return {
    mutants: () => registry.all(),

    configFiles() {
      const files = new Set<string>();
      // The root config can define inline projects without running any tests itself.
      for (const project of new Set([vitest.getRootProject(), ...vitest.projects])) {
        const { configFile, configFileDependencies } = project.vite.config;
        if (configFile) files.add(configFile);
        for (const file of configFileDependencies) files.add(file);
        // The Workers pool reads Wrangler bindings after Vite has loaded the config.
        if (project.config.pool === WORKERS_POOL) {
          for (const file of ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml']) files.add(resolve(project.config.root, file));
        }
        for (const f of project.config.setupFiles) if (f !== SETUP_FILE) files.add(f);
        for (const f of [project.config.globalSetup ?? []].flat()) files.add(f);
      }
      // Keep missing paths so select-tests can detect a newly created Wrangler file.
      return [...files].filter(isAbsolute).sort();
    },

    async testFiles() {
      return [...new Set((await vitest.globTestSpecifications()).map((s) => s.moduleId))].sort();
    },

    relatedTestFiles: (sources) => relatedTestFiles(vitest, sources, { root: options.root, setupFile: SETUP_FILE }),

    excludesTestFile(file) {
      return vitest.projects.some((project) => project.config.exclude.some((pattern) => matchesGlob(relative(project.config.root, file), pattern)));
    },

    async dryRun(files) {
      const all = await vitest.globTestSpecifications();
      // Match Vite's separators on Windows without collapsing `..`, which can change the target across symlinks.
      const testPathKey = (file: string) => process.platform === 'win32' ? file.replaceAll('\\', '/') : file;
      const wanted = files && new Set(files.map(testPathKey));
      const specs = wanted ? all.filter((s) => wanted.has(testPathKey(s.moduleId))) : all;
      const started = Date.now();
      const dry = specs.length > 0 ? collectDryRun(await run(null, DEFAULT_HIT_LIMIT, specs), options.root, vitest.projects.length > 1, started) : emptyDryRun();
      dry.deps = collectDeps(vitest, specs.map((s) => s.moduleId), options.root);
      for (const [id, location] of dry.index) locate(id, location);
      return dry;
    },

    useTestIndex(index) {
      locations.clear();
      byTask.clear();
      for (const [id, location] of index) locate(id, location);
    },

    async runMutant(key, testIds, { timeoutMs, stallMs, isStatic = false, hitLimit = DEFAULT_HIT_LIMIT, earlyExit = sessionEarlyExit }) {
      const byModule = new Map<string, { project: TestProject; moduleId: string; taskIds: string[] }>();
      for (const id of testIds) {
        const location = locations.get(id);
        if (!location) continue;
        const project = location.projectName === undefined ? vitest.getRootProject() : vitest.projects.find((p) => p.name === location.projectName);
        if (!project) continue;
        const groupKey = JSON.stringify([project.name, location.moduleId]);
        const group = byModule.get(groupKey) ?? { project, moduleId: location.moduleId, taskIds: [] };
        group.taskIds.push(location.taskId);
        byModule.set(groupKey, group);
      }
      // Vitest 4.0 only accepts line numbers. A line can define multiple tests,
      // so run the selected files in full until test ID filtering is available.
      const wholeFile = isStatic || vitest.version.startsWith('4.0.');
      const specs = [...byModule.values()].map(({ project, moduleId, taskIds }) =>
        project.createSpecification(moduleId, wholeFile ? undefined : { testIds: taskIds }),
      );
      const previousModules = new Map(specs.map((spec) => [spec.taskId, spec.testModule]));
      const started = performance.now();
      const heartbeat = stallMs !== undefined ? heartbeats.allocate() : undefined;
      const clock = new RunClock({
        timeoutMs,
        stallMs,
        lastProgressAgeMs: heartbeat ? () => heartbeats.ageMs(heartbeat) : undefined,
        countLoading: isStatic,
        files: specs.length,
      });
      const current = vitest;
      const currentWatch = watch;
      currentWatch.arm(earlyExit ? () => void current.cancelCurrentRun('test-failure') : () => {}, clock);
      let outcome: Awaited<ReturnType<typeof run>> | 'timeout';
      try {
        outcome = await Promise.race([run(key, hitLimit, specs, earlyExit, heartbeat), clock.expired]).finally(() => clock.stop());
      } catch (error) {
        currentWatch.disarm();
        if (heartbeat) heartbeats.remove(heartbeat);
        throw error;
      }
      const { failed: observed, started: startedModules } = currentWatch.disarm();
      const durationMs = performance.now() - started;
      if (outcome === 'timeout') {
        // A worker may be stuck in a synchronous loop; start over with a fresh instance.
        await closeQuietly(vitest);
        if (heartbeat) heartbeats.remove(heartbeat);
        ({ vitest, watch } = await start(options, registry));
        await vitest.globTestSpecifications();
        return { status: 'Timeout', timeoutCause: 'time', killedBy: [], durationMs };
      }
      if (heartbeat) heartbeats.remove(heartbeat);
      return { ...classifyRun(report(outcome, options.root, previousModules, startedModules, testIds, observed, idOf, wholeFile && !isStatic)), durationMs };
    },

    async close() {
      try {
        await closeQuietly(vitest);
      } finally {
        heartbeats.close();
      }
    },
  };
}

async function start(options: SessionOptions, registry: MutantRegistry): Promise<{ vitest: Vitest; watch: FailureWatch }> {
  const runtime = resolveTestRuntime(options.root, options.configFile);
  const { createVitest } = await import(pathToFileURL(runtime.node).href) as typeof import('vitest/node');
  const watch = new FailureWatch();
  // Each Vite server needs fresh plugin instances.
  const plugins = (): Plugin[] => [
    {
      name: 'mutator:test-runtime',
      enforce: 'pre',
      config(config) {
        inlineSetupFile(config.test ??= {});
      },
      resolveId(source, importer) {
        if (source !== 'vitest' || !importer || normalize(importer.split('?')[0]!) !== SETUP_FILE) return;
        return this.resolve(runtime.setup, runtime.importer, { skipSelf: true });
      },
    },
    Object.assign(mutatorPlugin(registry, options), { [SESSION_PLUGIN]: true }),
  ];
  const vitest = await createVitest(
    'test',
    {
      root: options.root,
      ...(options.configFile ? { config: options.configFile } : {}),
      watch: false,
      reporters: [watch],
      ...(options.maxWorkers ? { maxWorkers: options.maxWorkers } : {}),
      // bail is not used: vitest 5 may report a bailed run without its failed test.
      bail: 0,
      isolate: true,
      // Every session must run our transform hook to populate its own mutant registry.
      fsModuleCache: false,
      pool: options.pool ?? 'forks',
      includeTaskLocation: true,
      coverage: { enabled: false },
      onConsoleLog: () => false,
    },
    {
      plugins: [
        {
          name: 'mutator:projects',
          configureServer(server) {
            attachToProjects(server.config, plugins);
          },
        },
        ...plugins(),
      ],
    },
    // Workers' stdout (a logger in the code under test) goes to Vitest's output stream.
    // The CLI's stdout carries the report (`--reporter agent` is one JSON document),
    // so keep test output visible on stderr instead.
    { stdout: process.stderr },
  );
  // Vitest 4 creates a separate Vite server for each declared project after the
  // root server starts. Its projects first become available here, before collection.
  if (vitest.version.startsWith('4.') && vitest.config.projects?.length) {
    for (const project of vitest.projects) {
      // Vitest 4 has already copied setupFiles into its resolver. Include our
      // setup there too so the adapter and project can have different peers.
      const { _resolver } = project as unknown as { _resolver?: { options: { inlineFiles: string[] } } };
      _resolver?.options.inlineFiles.push(SETUP_FILE.replaceAll('\\', '/'), pathToFileURL(SETUP_FILE).href);
      installProjectPlugins({ plugins: project.vite.config.plugins, environments: project.vite.environments }, plugins);
    }
  }
  // A project without the plugins would run the original code: its tests could never kill a mutant.
  const bare = vitest.projects.filter((project) => Object.values(project.vite.environments).some((env) => !env.plugins.some(isSessionPlugin)));
  if (bare.length > 0) {
    await closeQuietly(vitest);
    throw new RunnerSetupError(`mutator: cannot instrument the Vitest project${bare.length > 1 ? 's' : ''} ${bare.map((project) => `"${project.name}"`).join(', ')}: ${bare.length > 1 ? 'their' : 'its'} Vite server started without mutator's plugins. Projects added at run time (\`injectTestProjects\`) are not supported.`);
  }
  guardWorkersPool(vitest);
  vitest.provide('mutator', { active: null, hitLimit: DEFAULT_HIT_LIMIT, earlyExit: false });
  for (const project of vitest.projects) {
    project.config.setupFiles = [SETUP_FILE, ...project.config.setupFiles];
    project.config.fsModuleCache = false;
  }
  return { vitest, watch };
}

interface SetupDeps {
  server?: { deps?: { inline?: true | (string | RegExp)[] } };
}

/**
 * Installed, the setup file lives under node_modules and would be externalized; Node would then
 * resolve its `vitest` import from this adapter's own peer, which may be another copy than the
 * project's (pnpm splits Vitest by peer variants). Inline it so `mutator:test-runtime` resolves it.
 */
function inlineSetupFile(test: SetupDeps): void {
  const deps = (test.server ??= {}).deps ??= {};
  if (deps.inline !== true && !deps.inline?.includes(SETUP_ID)) deps.inline = [...(deps.inline ?? []), SETUP_ID];
}

/** The part of a Vite config resolved for a Vitest project that the plugins are added to. */
interface ResolvedPlugins {
  plugins: readonly Plugin[];
  environments: Record<string, { plugins: readonly Plugin[] }>;
}

/**
 * Programmatic plugins reach only the root Vite server. A project with a server of its own (a config
 * file, a directory, an inline project that changes the Vite config or does not extend its declaring
 * config, a project of a nested config) resolves its config without them. Vitest resolves every
 * project's config before it starts the root server, and starts their servers after it: add fresh
 * instances to each resolved config here. Vite copies the plugins into each environment while it
 * resolves the config, and the environments take theirs when the server starts.
 * `resolvedProjects` is internal to Vitest (5.0 and 5.1); `start` refuses any project this misses.
 */
function attachToProjects(rootConfig: object, plugins: () => Plugin[]): void {
  const entries = (rootConfig as { test?: { resolvedProjects?: { viteConfig: ResolvedPlugins; projectConfig: SetupDeps }[] } }).test?.resolvedProjects ?? [];
  for (const { viteConfig, projectConfig } of entries) {
    // Each project builds its own externalization rules, also when it shares the root server.
    inlineSetupFile(projectConfig);
    installProjectPlugins(viteConfig, plugins);
  }
}

function installProjectPlugins(config: ResolvedPlugins, plugins: () => Plugin[]): void {
  // Projects can share a server with the root or with each other.
  if (config.plugins.some(isSessionPlugin)) return;
  const fresh = plugins();
  // Where Vite puts a project's own `enforce: 'pre'` plugins: before its resolver and TypeScript transform.
  const insert = (list: readonly Plugin[]) => (list as Plugin[]).splice(list.findLastIndex((plugin) => plugin.enforce === 'pre') + 1, 0, ...fresh);
  insert(config.plugins);
  for (const environment of Object.values(config.environments)) insert(environment.plugins);
}

async function closeQuietly(vitest: Vitest): Promise<void> {
  const within = async (ms: number, closing: Promise<unknown>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
    try {
      await Promise.race([closing.catch(() => {}), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
  // A worker stuck in a mutant's loop never answers the graceful stop request, so
  // `close()` alone leaves its thread spinning. Vitest's pool force-terminates
  // workers when a second close/cancel arrives while the first is still pending.
  const pool = (vitest as unknown as { pool?: { close?: () => Promise<void> } }).pool;
  if (pool?.close) {
    const first = pool.close();
    await within(2000, Promise.all([first, pool.close()]));
  }
  await within(2000, vitest.close());
}

function testId(root: string, test: TestCase, multiProject = false): string {
  return `${relative(root, test.module.moduleId)}#${multiProject ? `[${test.module.project.name}] ` : ''}${test.fullName}`;
}

/**
 * Keep the paths a test file read inside the root (the root itself as `.`). A file changed at
 * or after the dry run started was written by a test, not given to it: it is left out of the key.
 */
function readInputs(root: string, files: readonly string[], since: number): string[] {
  const kept = new Set<string>();
  for (const read of files) {
    const recursive = read.endsWith(RECURSIVE_READ);
    const file = recursive ? read.slice(0, -RECURSIVE_READ.length) : read;
    const rel = relative(root, file) || '.';
    if (rel.startsWith('../') || rel === '..' || isAbsolute(rel)) continue;
    try {
      // Only files: a directory's mtime also moves when tools (Vite's node_modules/.vite)
      // create entries in it; its key is its listing after the run.
      const stats = statSync(file);
      if (!stats.isDirectory() && stats.mtimeMs >= since) continue;
    } catch {
      // Missing: its later appearance changes the key.
    }
    kept.add(recursive ? rel + RECURSIVE_READ : rel);
  }
  return [...kept].sort();
}

function collectDryRun(result: TestRunResult, root: string, multiProject = false, since = Date.now()): DryRunResult {
  const tests: TestInfo[] = [];
  const coverage = new Map<string, string[]>();
  const hits = new Map<string, number>();
  const staticKeys = new Set<string>();
  const failed: string[] = [];
  const failures = new Map<string, string>();
  const index = new Map<string, TestLocation>();
  const staticByFile = new Map<string, Set<string>>();
  const infected = new Map<string, string[]>();
  const spawns = new Map<string, SpawnedCommand[]>();
  const reads = new Map<string, string[]>();
  const env = new Map<string, string[]>();
  const distinct = numberDuplicates();

  for (const module of result.testModules) {
    const moduleMeta = module.meta() as { mutatorStatic?: Record<string, number>; mutatorConcurrent?: Record<string, number>; mutatorConcurrentInfected?: Record<string, number>; mutatorConcurrentSpawns?: SpawnedCommand[]; mutatorCounts?: Record<string, number>; mutatorReads?: string[]; mutatorEnv?: string[] };
    const moduleFile = relative(root, module.moduleId);
    const read = readInputs(root, moduleMeta.mutatorReads ?? [], since);
    if (read.length) reads.set(moduleFile, [...new Set([...(reads.get(moduleFile) ?? []), ...read])].sort());
    if (moduleMeta.mutatorEnv?.length) env.set(moduleFile, [...new Set([...(env.get(moduleFile) ?? []), ...moduleMeta.mutatorEnv])].sort());
    const moduleStatic = staticByFile.get(moduleFile) ?? new Set<string>();
    staticByFile.set(moduleFile, moduleStatic);
    for (const key of Object.keys(moduleMeta.mutatorStatic ?? {})) {
      staticKeys.add(key);
      moduleStatic.add(key);
    }
    for (const [key, n] of Object.entries(moduleMeta.mutatorCounts ?? {})) hits.set(key, (hits.get(key) ?? 0) + n);
    if (module.errors().length > 0) {
      failed.push(relative(root, module.moduleId));
      failures.set(relative(root, module.moduleId), describeError(module.errors()[0]));
      for (const error of module.errors()) debug('%s: %s\n%s', module.moduleId, error.message, error.stack ?? '');
    }
    const fingerprint = hash(readFileSync(module.moduleId, 'utf8'));
    for (const test of module.children.allTests()) {
      const id = distinct(testId(root, test, multiProject));
      index.set(id, { moduleId: module.moduleId, taskId: test.id, ...(module.project.isRootProject() ? {} : { projectName: module.project.name }) });
      const state = test.result().state;
      if (state === 'skipped') continue;
      if (state === 'failed') {
        failed.push(id);
        const error = test.result().errors?.[0];
        if (error) failures.set(id, describeError(error));
      }
      tests.push({ id, fingerprint: testFingerprint(fingerprint, id), durationMs: test.diagnostic()?.duration ?? 0 });
      const testHits = test.options.concurrent
        ? (moduleMeta.mutatorConcurrent ?? {})
        : ((test.meta() as { mutatorHits?: Record<string, number> }).mutatorHits ?? {});
      for (const key of Object.keys(testHits)) {
        const covering = coverage.get(key) ?? [];
        covering.push(id);
        coverage.set(key, covering);
      }
      const testInfected = test.options.concurrent
        ? (moduleMeta.mutatorConcurrentInfected ?? {})
        : ((test.meta() as { mutatorInfected?: Record<string, number> }).mutatorInfected ?? {});
      for (const key of Object.keys(testInfected)) infected.set(key, [...(infected.get(key) ?? []), id]);
      const spawned = test.options.concurrent ? moduleMeta.mutatorConcurrentSpawns : (test.meta() as { mutatorSpawns?: SpawnedCommand[] }).mutatorSpawns;
      if (spawned) spawns.set(id, spawned);
    }
  }
  for (const error of result.unhandledErrors) {
    const id = String((error as Error)?.message ?? error);
    failed.push(id);
    failures.set(id, describeError(error));
  }
  return { tests, coverage, staticKeys, failed, failures, hits, index, staticByFile, deps: new Map(), infected, spawns, reads, env };
}

/** The run as classifyRun reads it. */
function report(
  result: TestRunResult,
  root: string,
  previousModules: ReadonlyMap<string, TestModule | undefined>,
  started: ReadonlySet<string>,
  testIds: readonly string[],
  observed: readonly TestCase[],
  idOf: (test: TestCase) => string,
  wholeFileFallback: boolean,
): RunReport {
  const selected = new Set(testIds);
  const entry = (test: TestCase) => {
    const id = idOf(test);
    // An unselected test may only fail because a selected one changed shared state.
    const fileOnly = wholeFileFallback && !selected.has(id) ? relative(root, test.module.moduleId) : undefined;
    return { id, ...(fileOnly ? { fileOnly } : {}), failed: test.result().state === 'failed', messages: (test.result().errors ?? []).map((e) => e.message ?? '') };
  };
  // A failure the watch observed counts even outside the selection: it cancelled the run
  // (a static mutant runs whole modules), and a cancelled run may report it as pending.
  const tests = observed.map((test) => ({ ...entry(test), failed: true }));
  const fileErrors: RunReport['fileErrors'][number][] = [];
  for (const module of result.testModules as readonly TestModule[]) {
    if (!previousModules.has(module.id)) continue;
    // A pool can collect a fresh module without sending the queued event. An unchanged
    // module without activity in this run still contains the previous mutant's results.
    if (previousModules.get(module.id) === module && !started.has(module.id)) continue;
    for (const error of module.errors()) fileErrors.push({ file: relative(root, module.moduleId), message: error.message ?? '' });
    for (const test of module.children.allTests()) tests.push(entry(test));
  }
  return {
    tests,
    fileErrors,
    runErrors: result.unhandledErrors.map((e) => (e as { message?: string }).message ?? String(e)),
    selected: new Set([...testIds, ...observed.map(idOf)]),
  };
}
