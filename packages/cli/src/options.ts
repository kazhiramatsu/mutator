// Command line + config file -> options. Precedence: CLI flags > config file > defaults.
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, DEFAULT_THRESHOLDS, type MutatorConfig, type Reporter, type Thresholds, configSchema, fail, loadConfig, schemaErrors } from './config.ts';
import { runGit } from './git.ts';
import type { RunOptions } from './run.ts';
import { type Shard, parseShard, shardName } from './ci-shard.ts';

export interface ResolvedOptions {
  root: string;
  /** The config file that was loaded, if any. */
  configPath?: string;
  run: Omit<RunOptions, 'root' | 'log'>;
  reporters: Set<Reporter>;
  reportDir: string;
  thresholds: Thresholds;
  failOnSurvived: boolean;
  /** Globs (relative to the root) of critical sources. */
  critical: string[];
}

const OPTIONS = {
  since: { type: 'string' },
  'include-test-changes': { type: 'boolean' },
  'shared-cache': { type: 'boolean' },
  scope: { type: 'string' },
  include: { type: 'string', multiple: true },
  exclude: { type: 'string', multiple: true },
  config: { type: 'string' },
  'jest-config': { type: 'string' },
  'bun-config': { type: 'string' },
  'playwright-config': { type: 'string' },
  runner: { type: 'string' },
  'config-file': { type: 'string' },
  root: { type: 'string' },
  concurrency: { type: 'string', short: 'j' },
  'max-workers': { type: 'string' },
  shard: { type: 'string' },
  reporter: { type: 'string', multiple: true },
  only: { type: 'string', multiple: true },
  'report-dir': { type: 'string' },
  'fail-on-survived': { type: 'boolean' },
  'full-dry-run': { type: 'boolean' },
  'dry-run-only': { type: 'boolean' },
  arid: { type: 'boolean' },
  'experimental-callgraph': { type: 'boolean' },
  typecheck: { type: 'boolean' },
  'typecheck-tsconfig': { type: 'string' },
  'weak-mutation': { type: 'boolean' },
  'skip-subsumed': { type: 'boolean' },
  'skip-hangs': { type: 'boolean' },
  'minimal-relational': { type: 'boolean' },
  plugin: { type: 'string', multiple: true },
  'exclude-mutator': { type: 'string', multiple: true },
  'enable-mutator': { type: 'string', multiple: true },
  'arid-callee': { type: 'string', multiple: true },
  'threshold-break': { type: 'string' },
  'mutants-per-line': { type: 'string' },
  'time-budget': { type: 'string' },
  critical: { type: 'string', multiple: true },
  'kill-matrix': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

/** Config key -> flag, for error messages about command line values. */
const FLAGS: Record<string, string> = {
  since: '--since',
  scope: '--scope',
  include: '--include',
  exclude: '--exclude',
  concurrency: '--concurrency',
  maxWorkers: '--max-workers',
  shard: '--shard',
  vitestConfig: '--config',
  jestConfig: '--jest-config',
  bunConfig: '--bun-config',
  playwrightConfig: '--playwright-config',
  typecheckTsconfig: '--typecheck-tsconfig',
  runner: '--runner',
  reporters: '--reporter',
  reportDir: '--report-dir',
  'thresholds.break': '--threshold-break',
  plugins: '--plugin',
  excludedMutators: '--exclude-mutator',
  mutantsPerLine: '--mutants-per-line',
  timeBudget: '--time-budget',
  critical: '--critical',
};

export type CliValues = ReturnType<typeof parseCli>;

export function parseCli(argv: string[]) {
  try {
    const { values } = parseArgs({
      args: argv, options: { ...OPTIONS, watch: { type: 'boolean' }, 'watch-throttle': { type: 'string' } }, allowNegative: true,
    });
    const raw = values['watch-throttle'];
    const watchThrottleMs = raw === undefined ? 1000 : Number(raw);
    if (raw?.trim() === '' || !Number.isInteger(watchThrottleMs) || watchThrottleMs < 0 || watchThrottleMs > 2_147_483_647) {
      throw new Error('--watch-throttle must be an integer between 0 and 2147483647 milliseconds');
    }
    return { ...values, watchThrottleMs };
  } catch (error) {
    throw new ConfigError(`command line: ${(error as Error).message}`);
  }
}

/** Numeric flags stay strings when they don't parse, so validation reports them. */
function numeric(value: string | undefined): number | string | undefined {
  return value === undefined || value.trim() === '' || Number.isNaN(Number(value)) ? value : Number(value);
}

function cliConfig(values: CliValues, cwd: string): MutatorConfig {
  const entries = {
    include: values.include,
    exclude: values.exclude,
    since: values.since,
    includeTestChanges: values['include-test-changes'],
    sharedCache: values['shared-cache'],
    scope: values.scope,
    concurrency: numeric(values.concurrency),
    maxWorkers: numeric(values['max-workers']),
    runner: values.runner,
    vitestConfig: values.config && resolve(cwd, values.config),
    jestConfig: values['jest-config'] && resolve(cwd, values['jest-config']),
    bunConfig: values['bun-config'] && resolve(cwd, values['bun-config']),
    playwrightConfig: values['playwright-config'] && resolve(cwd, values['playwright-config']),
    arid: values.arid === false ? false : values['arid-callee'] ? { callees: values['arid-callee'] } : undefined,
    experimentalCallgraph: values['experimental-callgraph'],
    typecheck: values.typecheck,
    typecheckTsconfig: values['typecheck-tsconfig'] && resolve(cwd, values['typecheck-tsconfig']),
    weakMutation: values['weak-mutation'],
    skipSubsumed: values['skip-subsumed'],
    skipHangs: values['skip-hangs'],
    minimalRelational: values['minimal-relational'],
    plugins: values.plugin,
    excludedMutators: values['exclude-mutator'],
    enabledMutators: values['enable-mutator'],
    fullDryRun: values['full-dry-run'],
    mutantsPerLine: numeric(values['mutants-per-line']),
    timeBudget: numeric(values['time-budget']),
    shard: values.shard,
    killMatrix: values['kill-matrix'],
    reporters: values.reporter,
    reportDir: values['report-dir'] && resolve(cwd, values['report-dir']),
    thresholds: values['threshold-break'] === undefined ? undefined : { break: numeric(values['threshold-break']) },
    failOnSurvived: values['fail-on-survived'],
    critical: values.critical,
  };
  const config = Object.fromEntries(Object.entries(entries).filter(([, v]) => v !== undefined));
  fail(
    'command line',
    schemaErrors(config, configSchema, '').map((e) => e.replace(/^[\w.]+/, (key) => FLAGS[key] ?? key)),
  );
  return config as MutatorConfig;
}

/** `mutator accept <key>... --reason <text> [options]`: the keys, the reason, and the usual options. */
export function parseAcceptCli(argv: string[]) {
  try {
    const { values, positionals } = parseArgs({ args: argv, options: { ...OPTIONS, reason: { type: 'string' } }, allowPositionals: true, allowNegative: true });
    const { reason, ...rest } = values;
    return { keys: positionals, reason, values: rest as CliValues };
  } catch (error) {
    throw new ConfigError(`accept: ${(error as Error).message}`);
  }
}

/** What `merge-reports` can still decide; the other options belong to the runs it merges. */
const MERGE_OPTIONS = ['root', 'config-file', 'reporter', 'report-dir', 'threshold-break', 'fail-on-survived', 'critical', 'help'];

/** `mutator merge-reports [<dir>] [options]`: where the shards' reports are, and the options of the reports and the gate. */
export function parseMergeCli(argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, allowNegative: true });
  } catch (error) {
    throw new ConfigError(`merge-reports: ${(error as Error).message}`);
  }
  if (parsed.positionals.length > 1) throw new ConfigError('merge-reports: give one directory');
  const unused = Object.keys(parsed.values).filter((name) => !MERGE_OPTIONS.includes(name));
  if (unused.length > 0) throw new ConfigError(`merge-reports: ${unused.map((name) => `--${name}`).join(', ')} applies to the shards' runs, not to the merge`);
  return { dir: parsed.positionals[0], values: parsed.values as CliValues };
}

export const SKIPPED_FORMATS = ['text', 'json'] as const;

/** `mutator skipped [--format text|json] [options]`. */
export function parseSkippedCli(argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: { ...OPTIONS, format: { type: 'string' } }, allowNegative: true }).values;
  } catch (error) {
    throw new ConfigError(`skipped: ${(error as Error).message}`);
  }
  const { format = 'text', ...values } = parsed;
  if (!(SKIPPED_FORMATS as readonly string[]).includes(format)) throw new ConfigError(`skipped: --format must be one of ${SKIPPED_FORMATS.join(', ')} (got ${format})`);
  return { format: format as (typeof SKIPPED_FORMATS)[number], values: values as CliValues };
}

export const SELECT_FORMATS = ['files', 'json'] as const;

/** `mutator select-tests --since <ref> [--format files|json] [options]`. */
export function parseSelectCli(argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: { ...OPTIONS, format: { type: 'string' } }, allowNegative: true }).values;
  } catch (error) {
    throw new ConfigError(`select-tests: ${(error as Error).message}`);
  }
  const { format = 'files', ...values } = parsed;
  if (!(SELECT_FORMATS as readonly string[]).includes(format)) throw new ConfigError(`select-tests: --format must be one of ${SELECT_FORMATS.join(', ')} (got ${format})`);
  if (!values.since && !values.help) throw new ConfigError('select-tests: --since <ref> is required');
  return { format: format as (typeof SELECT_FORMATS)[number], values: values as CliValues };
}

/** `mutator init-skill [--dir <dir>] [--force]`. */
export function parseInitSkillCli(argv: string[]) {
  try {
    const { values } = parseArgs({ args: argv, options: { dir: { type: 'string' }, force: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    return values;
  } catch (error) {
    throw new ConfigError(`init-skill: ${(error as Error).message}`);
  }
}

export async function resolveOptions(argv: string[], cwd: string): Promise<ResolvedOptions> {
  return resolveValues(parseCli(argv), cwd);
}

/** `ignoreShard`: a shard in the config file belongs to the runs, not to their merge. */
export async function resolveValues(values: CliValues, cwd: string, { ignoreShard = false } = {}): Promise<ResolvedOptions> {
  const root = resolve(cwd, values.root ?? '.');
  const cli = cliConfig(values, cwd);
  const loaded = await loadConfig(root, values['config-file'] && resolve(cwd, values['config-file']));
  const file = loaded?.config ?? {};
  const config: MutatorConfig = { ...file, ...cli, thresholds: { ...file.thresholds, ...cli.thresholds } };
  const thresholds = { ...DEFAULT_THRESHOLDS, ...config.thresholds };
  let shard: Shard | undefined;
  try { shard = config.shard === undefined || ignoreShard ? undefined : parseShard(config.shard); }
  catch (error) { throw new ConfigError(`--${(error as Error).message}`); }

  const { arid } = config;
  let since = config.since;
  if (values.watch && since === undefined) {
    try {
      runGit(root, ['rev-parse', '--verify', 'HEAD']);
      since = 'HEAD';
    } catch { /* No commit to compare against. Use normal incremental execution. */ }
  }
  const includeTestChanges = config.includeTestChanges ?? (values.watch && since !== undefined);
  return {
    root,
    ...(loaded ? { configPath: loaded.path } : {}),
    run: {
      scope: config.scope ?? 'node',
      ...(since !== undefined ? { since } : {}),
      ...(includeTestChanges ? { includeTestChanges: true } : {}),
      ...(config.sharedCache ? { sharedCache: true } : {}),
      ...(config.include ? { include: config.include } : {}),
      ...(config.exclude ? { exclude: config.exclude } : {}),
      runner: config.runner ?? 'auto',
      ...(config.vitestConfig ? { configFile: resolve(root, config.vitestConfig) } : {}),
      ...(config.jestConfig ? { jestConfigFile: resolve(root, config.jestConfig) } : {}),
      ...(config.bunConfig ? { bunConfigFile: resolve(root, config.bunConfig) } : {}),
      ...(config.playwrightConfig ? { playwrightConfigFile: resolve(root, config.playwrightConfig) } : {}),
      ...(config.playwrightSourceCoverage !== undefined ? { playwrightSourceCoverage: config.playwrightSourceCoverage } : {}),
      ...(config.concurrency !== undefined ? { concurrency: config.concurrency } : {}),
      ...(config.maxWorkers !== undefined ? { maxWorkers: config.maxWorkers } : {}),
      ...(shard ? { shard } : {}),
      fullDryRun: config.fullDryRun ?? false,
      callGraph: config.experimentalCallgraph ?? false,
      ...(arid === false ? { arid } : typeof arid === 'object' ? { arid } : {}),
      ...(config.plugins?.length ? { plugins: config.plugins } : {}),
      ...(config.weakMutation === false ? { weakMutation: false } : {}),
      ...(config.skipSubsumed ? { skipSubsumed: true } : {}),
      ...(config.skipHangs ? { skipHangs: true } : {}),
      ...(config.minimalRelational ? { minimalRelational: true } : {}),
      ...(config.excludedMutators?.length ? { excludedMutators: config.excludedMutators } : {}),
      ...(config.enabledMutators?.length ? { enabledMutators: config.enabledMutators } : {}),
      ...(config.mutantsPerLine !== undefined ? { mutantsPerLine: config.mutantsPerLine } : {}),
      ...(config.timeBudget !== undefined ? { timeBudget: config.timeBudget } : {}),
      ...(config.typecheck !== undefined ? { typecheck: config.typecheck } : {}),
      ...(config.typecheckTsconfig ? { typecheckTsconfig: resolve(root, config.typecheckTsconfig) } : {}),
      ...(config.killMatrix ? { killMatrix: true } : {}),
      ...(values.only?.length ? { only: new Set(values.only) } : {}),
      ...(values['dry-run-only'] ? { dryRunOnly: true } : {}),
    },
    reporters: new Set(config.reporters ?? ['text']),
    reportDir: resolve(root, config.reportDir ?? join('.mutator', 'report', ...(shard ? [shardName(shard)] : []))),
    thresholds,
    failOnSurvived: config.failOnSurvived ?? false,
    critical: config.critical ?? [],
  };
}
