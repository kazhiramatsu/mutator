// Contract layer of @mizchi/mutator-core.
// Plain data and plugin contracts; no runtime / fs / test-runner dependency.

import type { AstNode, Location, Range } from '@mizchi/test-impact/source';
export type { AstNode, Location, Position, Range } from '@mizchi/test-impact/source';

export const BUILTIN_MUTATOR_NAMES = [
  'ArithmeticOperator',
  'ArrayDeclaration',
  'ArrayElement',
  'ArrowFunction',
  'AssignmentOperator',
  'BlockStatement',
  'BooleanLiteral',
  'CallExpression',
  'ConditionalExpression',
  'EqualityOperator',
  'FnValue',
  'LogicalOperator',
  'MethodExpression',
  'MissingAwait',
  'ObjectLiteral',
  'ObjectProperty',
  'OptionalChaining',
  'Regex',
  'RegexFlag',
  'StringLiteral',
  'UnaryOperator',
  'UpdateOperator',
] as const;

export type BuiltinMutatorName = (typeof BUILTIN_MUTATOR_NAMES)[number];

/** Built-in names, or the name of a custom mutator from a plugin. */
export type MutatorName = BuiltinMutatorName | (string & {});

/** The enclosing unit used for identity and cache invalidation. */
export interface Scope {
  /** Human readable, position independent path, e.g. `Foo.bar>inner` or `<top#3f2a>` */
  id: string;
  /** Hash of the scope's normalized source (comments / whitespace removed). */
  hash: string;
  range: Range;
  location: Location;
  /** Identifier names the scope's own code mentions (nested functions excluded). */
  refs?: string[];
  /** Top-level statements: the bindings they declare. */
  declares?: string[];
  /** Top-level statements: a declaration whose evaluation has no side effects. */
  pure?: boolean;
  /** Complete top-level statement for comparing initialization order. Hoisted functions are omitted. */
  initializationHash?: string;
}

export interface Mutant {
  /**
   * Position independent identity. Also used as the runtime switch id.
   * hash(file, scope.id, astPath, mutator, replacement)
   */
  key: string;
  file: string;
  mutator: MutatorName;
  /** Region of the original source that is replaced. */
  range: Range;
  location: Location;
  original: string;
  replacement: string;
  scope: Scope;
  /** Set when the mutant was found but will not be placed (disabled comment, unplaceable, ...). */
  ignored?: string;
  /**
   * Weak-mutation checkable: the dry run records, per test, whether this mutant's
   * value would differ from the original's (infection). A test that never infects
   * cannot kill it.
   */
  weak?: boolean;
  /** Inside a function or class marked `// mutator-critical`: it must be killed or accepted. */
  critical?: true;
}

export interface SourceMapLike {
  version: number;
  sources: string[];
  names: string[];
  mappings: string;
  sourcesContent?: (string | null)[];
}

/**
 * Why a candidate was not made a mutant:
 * - equivalent: the change cannot alter behaviour
 * - noise: the change is observable, but not worth a test (messages, delays)
 * - timeout: the change likely hangs
 * - owned: another mutator emits the same program
 * - subsumed: a placed mutant is killed by every test that would kill this one (heuristic or proven)
 * - duplicate: another candidate makes the same edit
 * - invalid: the change cannot be expressed at this site
 */
export type SkipCategory = 'equivalent' | 'noise' | 'timeout' | 'owned' | 'subsumed' | 'duplicate' | 'invalid';

/** A candidate a skip rule removed before it became a mutant. Never run, never counted. */
export interface SkippedCandidate {
  /** The key the candidate would have as a mutant (without the suffix numbering identical keys). */
  key: string;
  file: string;
  mutator: MutatorName;
  range: Range;
  location: Location;
  original: string;
  replacement: string;
  /** Kebab-case rule name, e.g. `redundant-call`. */
  rule: string;
  category: SkipCategory;
  /** The rule is a judgment, not a proof: a test could kill this candidate and miss `by`. */
  heuristic?: true;
  /** Key of the placed mutant that justifies the skip. The skip only applies while that mutant runs. */
  by?: string;
}

export interface InstrumentResult {
  code: string;
  map: SourceMapLike;
  mutants: Mutant[];
  /** Candidates removed by skip rules (within `ranges` when given). */
  skipped: SkippedCandidate[];
  /** Every scope of the file (functions and top-level statements), with or without mutants. */
  scopes: Scope[];
  /** Call sites by scope, with the callee as written (`f`, `obj.m`, `this.m`), for call graphs. */
  calls: CallSite[];
  /** Value imports of the file. */
  imports: ImportBinding[];
  /** Modules loaded by static imports and re-exports, including side-effect imports. */
  loads: string[];
  /** `export ... from` bindings: `local` is the exported name (`*` for `export *`). */
  reexports: ImportBinding[];
}

export interface CallSite {
  scope: string;
  callee: string;
}

export interface ImportBinding {
  local: string;
  /** Exported name, `default`, or `*` for namespace imports. */
  imported: string;
  source: string;
}

export interface ImportScan {
  imports: ImportBinding[];
  reexports: ImportBinding[];
  loads: string[];
  /** Runtime loading that cannot be resolved from the static ESM dependency graph. */
  opaqueLoads?: true;
}

export interface InstrumentOptions {
  /** Restrict mutation to these source ranges (e.g. derived from a diff). */
  ranges?: readonly Range[];
  /** Mutators to exclude (built-in or custom names). */
  excludedMutators?: readonly MutatorName[];
  /** Custom mutators, run in addition to the built-in ones. */
  mutators?: readonly MutatorDefinition[];
  /** Weak-mutation probes in dry runs (default true): mutants no test infects are not run. */
  weak?: boolean;
  /**
   * Skip coarse mutants (statement, block, literal and body removals) that have a finer mutant
   * strictly inside them, recorded as `solitary` skips. Heuristic; default false.
   */
  subsumeCoarse?: boolean;
  /**
   * Relational operators (`<`, `<=`, `>`, `>=`) get the subsumption-minimal set: `<` -> `<=`, `!=`,
   * `false`, instead of both neighbours and both constants. Replacements a `.length` / `.size` /
   * `indexOf` lower bound proves equivalent are skipped (`lower-bound`). Default false.
   */
  minimalRelational?: boolean;
  /**
   * Skip mutants that likely hang a loop, recorded as `timeout` skips: reversing a `for` update
   * (`loop-advance`), emptying the body a loop advances in (`loop-body`), or returning 0 or -1
   * from a forward loop's step helper (`loop-step`). For other mutants in that helper, count
   * nonpositive loop updates toward the hit limit. Heuristic; default false.
   */
  skipHangs?: boolean;
  /** Opt-in mutators to run (`MissingAwait`). Built-in mutators not in `OPT_IN_MUTATORS` always run. */
  enabledMutators?: readonly string[];
  /** Mark every mutant under nodes they flag as ignored (like StrykerJS ignorers). */
  ignorers?: readonly MutantIgnorer[];
  /**
   * Arid node suppression: mutants in logging-only code are reported as ignored
   * (default on). `false` disables it; `callees` replaces the logging call patterns.
   */
  arid?: false | { callees?: readonly string[] };
  /**
   * Path used for mutant identity instead of `file` (e.g. relative to the project root),
   * so keys survive checkouts in different directories.
   */
  identity?: string;
}

// ---- results / cache --------------------------------------------------------

export type MutantStatus =
  | 'Killed'
  | 'Survived'
  | 'NoCoverage'
  | 'Timeout'
  | 'RuntimeError'
  | 'Ignored'
  /** Does not type-check; never run, excluded from the score. */
  | 'CompileError'
  /** Planned for execution but not run (e.g. outside --since); kept for its coverage, never reused. */
  | 'Pending';

/** A Killed verdict with file-level observations. IDs and paths can be identical. */
export interface KillAttribution {
  /** Named tests that failed. */
  tests: string[];
  /** Test failures attributable only to their file. */
  files: string[];
  /** Modules that failed to load alongside the test failures. */
  loadErrors: string[];
}

export interface MutantResult {
  key: string;
  file: string;
  scopeId: string;
  scopeHash: string;
  status: MutantStatus;
  /** Failure IDs and paths in runner order. For a Killed verdict these are all test IDs unless attribution is present. */
  killedBy: string[];
  attribution?: KillAttribution;
  /** Tests that executed this mutant during the coverage run. */
  coveredBy: string[];
  durationMs?: number;
  /**
   * Why the mutant got its status. `notInfected`: Survived without a run, no covering test
   * reaches it with a value it changes (weak mutation). `equivalent: ...`: Ignored, the types
   * prove it equivalent. `type error: ...`: CompileError, the first new diagnostic.
   * `error: ...`: RuntimeError, the first error of the run.
   */
  reason?: ResultReason;
  /**
   * Killed by a run without early exit (--kill-matrix): `killedBy` lists every covering test
   * that fails, not only the first. Dropped once a covering test changes.
   */
  matrix?: true;
  /** Weak mutation: covering tests seen to reach the mutant only with values it does not change. They cannot kill it. */
  notInfectedBy?: string[];
}

export type ResultReason = 'notInfected' | `equivalent: ${string}` | `type error: ${string}` | RunErrorReason;

/** A RuntimeError's first error: `error: <test file>: <message>`, or `error: <message>` outside test files (first line of the message). */
export type RunErrorReason = `error: ${string}`;

export interface TestInfo {
  id: string;
  /**
   * Opaque fingerprint: changes whenever the test body or anything it depends on
   * (that is not itself mutated) changes. The CLI derives it from the test file's hash
   * and its dependencies.
   */
  fingerprint: string;
  durationMs: number;
}

/** Persisted outcome of a previous run; the cache the planner reuses. */
export interface RunSnapshot {
  /** Tool / mutator-set version; a mismatch invalidates everything. */
  toolVersion: string;
  /** Hash of lockfile, tsconfig, runner config, node version ...; computed by the caller (the CLI). */
  envHash: string;
  results: MutantResult[];
  tests: TestInfo[];
}

export interface PlanOptions {
  timeoutFactor?: number;
  timeoutMs?: number;
}

export interface PlanInput {
  /** Mutants of the current source (including ignored ones). */
  mutants: readonly Mutant[];
  /** Tests known in the current run. */
  tests: readonly TestInfo[];
  /** Current per-test coverage: mutant key -> test ids. Undefined when coverage was not collected. */
  coverage: ReadonlyMap<string, readonly string[]> | undefined;
  /** Mutants hit while modules were loading (outside any test). */
  staticKeys: ReadonlySet<string>;
  /** Static mutant key -> tests of the files that loaded it (default: every test). */
  staticTests?: ReadonlyMap<string, readonly string[]>;
  /**
   * Weak mutation data from the dry run: tests that infected each weak mutant, and
   * the tests whose infection was observed at all (others count as infecting).
   */
  infection?: { infected: ReadonlyMap<string, readonly string[]>; observed: ReadonlySet<string> };
  previous: RunSnapshot | undefined;
  toolVersion: string;
  envHash: string;
  options?: PlanOptions;
  /**
   * Experimental: whether a change in scope `changed` can affect mutants of scope
   * `mutant` (keys `${file}#${scopeId}`). When set, a test that ran changed code only
   * invalidates results of mutants in related scopes. Unsound for values passed
   * between functions through test code.
   */
  related?: (mutant: string, changed: string) => boolean;
  /**
   * Changes the planner cannot see in scope hashes: tests to treat as changed, and
   * scopes (`${file}#${scopeId}`) whose code is unchanged but whose behavior may
   * differ (e.g. a top-level constant they read was edited).
   */
  affected?: { tests?: ReadonlySet<string>; scopes?: ReadonlySet<string> };
  /**
   * Kill matrix mode: a Killed result is reused only when it is a full matrix (`matrix`)
   * whose covering tests are all unaffected; other kills run again.
   */
  killMatrix?: boolean;
}

export type PlanEntry =
  | { kind: 'ignored'; mutant: Mutant; reason: string }
  | { kind: 'reuse'; mutant: Mutant; result: MutantResult }
  | { kind: 'noCoverage'; mutant: Mutant }
  /** Covered, but no covering test reaches it with a different value: cannot be killed. */
  | { kind: 'notInfected'; mutant: Mutant }
  | {
      kind: 'run';
      mutant: Mutant;
      /** Ordered: likely killers first. */
      tests: string[];
      /** Static mutants need a fresh module graph and all tests. */
      isStatic: boolean;
      timeoutMs: number;
    };

// ---- plugins ----------------------------------------------------------------

export interface MutatorVisitContext {
  source: string;
  /** Parent node, and the property of the parent holding this node. */
  parent: AstNode | undefined;
  key: string;
  /** Source text of a node or range. */
  text(range: Range): string;
}

export interface MutationSpec {
  /** Text replacing `range` (default: the whole visited node). */
  replacement: string;
  /** Must lie inside the visited node. */
  range?: Range;
}

/**
 * A custom mutator. `visit` is called for every runtime node; placement
 * (mutation switching), identity, arid / disable handling are done by the engine.
 */
export interface MutatorDefinition {
  name: string;
  /** Configuration captured by visit's closure; change it to invalidate cached results. */
  cacheKey?: string;
  visit(node: AstNode, context: MutatorVisitContext): readonly MutationSpec[] | undefined | void;
}

/**
 * Ignores whole subtrees: when `shouldIgnore` returns a reason for a node, every
 * mutant under it is reported as ignored (`<name>: <reason>`) and never run.
 */
export interface MutantIgnorer {
  name: string;
  shouldIgnore(node: AstNode, context: MutatorVisitContext): string | undefined | void;
}

/** What a plugin module exports (default export): custom mutators, ignorers, logging-call patterns. */
export interface MutatorPlugin {
  name: string;
  mutators?: readonly MutatorDefinition[];
  ignorers?: readonly MutantIgnorer[];
  /** Extra arid (logging) callee patterns, e.g. `metrics.*`. */
  aridCallees?: readonly string[];
}
