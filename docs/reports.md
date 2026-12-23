# Reports and quality gates

## Report formats

```sh
npx mutator --reporter text --reporter html --reporter json
```

The text summary lists undetected mutants in three groups. Each group says where the tests stopped short, which calls for a different fix:

- **not detected:** tests run the mutant, but none fails. Strengthen an assertion, or accept it as an equivalent mutant.
- **not infected:** tests run it, but never with a value it changes. Add an input.
- **not reached:** no test runs it. Add a test case.

Tests that run the sources in a child process (`node src/cli.js`, through `node:child_process`) do not see the mutants, which are applied in memory. The dry run records the commands each test starts. When a command names a file in the project, the summary prints a warning listing those tests. Undetected mutants in the files that entry imports go to a fourth group, **possibly reached in a child process**. They are not counted by `--fail-on-survived`. The JSON report gives them a `statusReason` and the agent reporter a `childProcess: true` flag.

See [Code coverage and mutation testing](coverage-and-mutation.md) ([日本語](coverage-and-mutation.ja.md)) for how this relates to code coverage.

`--reporter` is repeatable: `text` (default, summary on stdout), `json`, `html`, `agent` and `simplify` (both below), and `blob` (`blob.json`, which [`mutator merge-reports`](cli.md#shard-a-run) reads). `json` writes `mutation.json` in the [mutation-testing-elements schema](https://github.com/stryker-mutator/mutation-testing-elements/tree/master/packages/report-schema) (`schemaVersion: "2"`, the format StrykerJS emits), so existing tooling such as the Stryker dashboard can read it. `html` writes `index.html` with that JSON inlined; it loads the `mutation-testing-elements` web component from unpkg (pinned version), so viewing it needs network access. These files go to `--report-dir` (default `<root>/.mutator/report`). With `--since` or `--only`, mutants outside the selection appear as `Pending` and are excluded from the report score and kill matrix. For an out-of-diff recheck, `statusReason` records its verdict and `findings` lists any gap.

## Closing gaps with a coding agent

`--reporter agent` prints JSON on stdout (logs go to stderr): one record per undetected mutant in scope, with its gap, the enclosing function's source, the covering tests and the kind of fix it needs. `--only <key>` (repeatable) runs and reports just those mutants and reuses the cache for the rest, so re-checking a survivor after adding a test takes about a second. The [`mutation-test-loop`](../packages/cli/skills/mutation-test-loop/SKILL.md) skill runs the loop with a coding agent: find the gaps with `--since`, write a test per gap, re-check with `--only`, and accept the mutants no input can observe.

### Agent skills

The packages ship [Agent Skills](https://agentskills.io) under `skills/`, following the [skills-npm](https://github.com/antfu/skills-npm) convention, so they install and update with the package:

| skill | package | for |
|---|---|---|
| `mutator` | `@mizchi/mutator` | setting up and running mutator: runners, config, reports, CI ([SKILL.md](../packages/cli/skills/mutator/SKILL.md)) |
| `mutation-test-loop` | `@mizchi/mutator` | closing the gaps of a change: write a test per gap, re-check with `--only`, accept equivalents ([SKILL.md](../packages/cli/skills/mutation-test-loop/SKILL.md)) |
| `mutator-playwright` | `@mizchi/mutator-playwright` | E2E setup with Playwright and Vite, and troubleshooting ([SKILL.md](../packages/playwright/skills/mutator-playwright/SKILL.md)) |

With skills-npm (or `npx skills experimental_sync`), they are linked into your agent's skills directory on install:

```sh
npm i -D skills-npm && npx skills-npm setup
```

Without it, copy the CLI's skills into the project:

```sh
npx mutator init-skill                # writes .claude/skills/mutator/ and .claude/skills/mutation-test-loop/
npx mutator init-skill --dir <dir>    # writes <dir>/<skill>/
```

Running it again is a no-op when the copies are up to date. It refuses to overwrite a copy that differs from the shipped one (edited locally, or installed by an older mutator), writing nothing, unless you pass `--force`; after upgrading mutator, rerun with `--force` to pick up the new version.

## Code that may be unnecessary

`--reporter simplify` prints a second text report on stdout: code whose removal no test observes. It lists the covered survivors (not `NoCoverage`) of the mutants that remove code rather than change a value, grouped by the enclosing function, with the removed code:

| kind | mutator | removal |
|---|---|---|
| statement removed | `CallExpression` | `cache.clear();` → `;` |
| block emptied | `BlockStatement` | `{ ... }` → `{}` |
| condition always `true` / `false` | `ConditionalExpression` | a guard, a branch, a loop or one operand of `&&` / `\|\|` removed |
| `?.` replaced by `.` | `OptionalChaining` | `a?.b` → `a.b`, `f?.()` → `f()` |
| call dropped | `MethodExpression` (removals only) | `s.trim()` → `s` |

```
may be unnecessary - no test observes the removal of this code (1 candidate in 1 function):
each is also listed as a test gap in the summary; remove the code, or add a test that needs it.

src/label.js  label (lines 1-5)
  3:7  condition always false  name.length === 0
```

Value replacements (`ArrowFunction`, `FnValue`, operators, literals, `MethodExpression` swaps) are left out: a survivor there is a test gap, not code that could go. Accepted, equivalent-by-types and other `Ignored` mutants are left out, and so are mutants possibly reached in a child process. With `--since`, only the reported mutants are listed. A row ending in `(no test reaches it with a value it changes)` is not infected: the tests never make the condition differ, which more often means a missing input than dead code.

The two views overlap on purpose. Each candidate is also a *not detected* or *not infected* gap in the summary, because the run cannot tell "the code is unnecessary" from "no test checks what it does": both look like a survivor. The simplify report only frames the removal-type survivors as a question about the code. Reading them, decide per row: delete the code, add the test that needs it, or accept the mutant when the code is there for something tests do not see (a fast path, input from untyped callers). It does not change the score or the quality gate. The agent reporter marks the same gaps with `simplify: "<kind>"`. On scule and ufo, 8 of 62 candidates were code that could go, 38 were test gaps and 16 were fast paths or defensive code ([benchmark](benchmark.md#simplify-reporter-on-scule-and-ufo-2026-10-16)).

## Selecting the tests a change can break

```sh
npx vitest run $(npx mutator select-tests --since main)
npx mutator select-tests --since main --format json
```

`mutator select-tests` uses a previous snapshot when available to rank the tests to run first for `git diff <ref>`. It runs nothing, so it takes well under a second. It parses the changed sources to find their enclosing scopes. They are matched by file and scope id, because an edited function has a new hash. For a removed function, the snapshot identifies its former tests. When a module loses a binding, its importing test files are also selected because they may rely on the binding without calling it. For a deleted or renamed file, the command looks up importers of its old path. The ranking has three groups:

1. tests that killed mutants in the changed functions, most kills first;
2. other tests that executed those mutants. A changed function the snapshot has no results for, such as a new one, brings the test files importing its file instead;
3. changed test files, and test files that import a changed helper or fixture, a removed file, or a module that lost a binding. A change to a module containing only re-exports also selects its importers.

`--format files` (default) prints each file once. Files with a kill attributed only to the file come immediately after the named killers. `--format json` includes the groups, test ids, kill and cover counts, and reasons. Normal runs stop at the first failure, so they can miss other detectors. Use `--kill-matrix` on the baseline to record all observed killers. An edited test file may contain new tests, so the command emits no test-name filters. Before the first run it uses static dependencies. An incompatible snapshot produces a diagnostic so CI can refresh it.

The standalone [@mizchi/test-impact](../packages/test-impact/README.md) package provides a CLI and a Node API for the same cold selection. It can also select individual tests from recorded Chromium coverage without running mutation testing.

### Test schedulers and polyproctor

Mutator records which test files detected mutations in the functions you edited. [Polyproctor](https://github.com/mizchi/polyproctor) can use those files to break ties in fail-first order. It selects tests from its own coverage and estimates failure probabilities from its own history. A test with no recorded kills can be the only one to catch a new failure.

Use a polyproctor checkout with the experimental `--mutator-selection` flag. For a suite named `js`, run these commands from the suite's working directory, which must also be the mutator project root.

```sh
# Run once on the baseline. A regular mutator run also works.
pnpm exec mutator --kill-matrix
node ../polyproctor/bin/ppr.mjs run

# Regenerate the selection for each edit.
pnpm exec mutator select-tests --since HEAD --format json > .proctor/mutator.json &&
  node ../polyproctor/bin/ppr.mjs run --affected --mutator-selection js=.proctor/mutator.json
```

The CLI and Node API return the same [versioned JSON](../packages/cli/schema/selection.schema.json). Node callers pass the same options as `runMutation`, including any non-default mutation settings. The CLI loads the project's mutator config automatically.

```ts
import { selectTestsSince } from '@mizchi/mutator'

const selection = await selectTestsSince({ root: '.', since: 'HEAD' })
const detectors = new Set(selection.detections.map(row => row.file))
```

| Field in version 1 | Meaning |
| --- | --- |
| `schemaVersion` | The number `1`. Ignore additional fields within this version. |
| `since` | The Git ref requested for this diff. It does not identify the snapshot revision. |
| `basis` | `snapshot` uses prior observations. `static` means no snapshot was available and both `detections` and `killers` are empty. An incompatible snapshot raises `SnapshotError`. |
| `detections` | One row per changed `source`, `scopeId` and detecting test `file`. Paths are project-relative. Each mutant counts once per file in `kills`, even if multiple tests or projects detected it. `fullMatrixKills` counts the subset with complete test attribution. |
| `files`, `killers`, `covering`, `changedTests` | The ranked files and the three groups above. Treat test ids as opaque and reasons as display text. |

Polyproctor reads the detecting files from `detections` and accepts `killers` from older unversioned reports. This works across runners that name their tests differently. Vitest 4.0 can attribute a failure to an entire test file, in which case the file appears in `detections` without inventing an individual killer. The schema ships at `@mizchi/mutator/schema/selection.schema.json`. Consumers can use the report without reading the internal snapshot.

If one test fails and another module fails to load, only the test contributes a detection. Both load errors and whole-file failures make the matrix incomplete. In the Node run report, `killedBy` retains the combined list. A `Killed` entry with file-level observations has an extra `attribution` object separating named test IDs (`tests`), whole-file detections (`files`) and module load errors (`loadErrors`). These lists can contain the same string.

Snapshots preserve the distinction since version `0.0.20`. Run `mutator` once to refresh older snapshots before using `select-tests`. The selection JSON stays at schema version 1. During a refresh, an otherwise compatible `0.0.19` or `0.0.20` snapshot supplies prior detections for comparison only. The run measures coverage and verdicts again. If the environment changes, including the lockfile, establish a new baseline before editing tests.

When an old kill has no unambiguous test ID left, `--since` rechecks it and leaves the detector unnamed. If the time budget expires before the recheck finishes, the next run can still compare the result with the original detection. Pending work by itself establishes no regression.

Run [`node bench/polyproctor.ts ../polyproctor/bin/ppr.mjs`](../bench/polyproctor.ts) from this repository to compare ordering with and without learned durations. See the [design and measurements](polyproctor.md#evidence) for the cases where the first failure moves earlier, moves later or stays in place.

## Candidates that were not made mutants

```sh
npx mutator skipped
npx mutator skipped --format json
```

Some candidates are removed before they become mutants, because another mutant already covers them. `mutator skipped` lists each one with the rule that removed it, its category, its own key, and the key of the mutant that justifies it (`by`). `by` is absent for rules without a justifying mutant (`lower-bound`, `loop-advance`, ...) and when the justifying mutant is outside this run (`--since`). It runs no test. The rules so far:

| rule | category | removes |
|---|---|---|
| `same-edit` | duplicate | a second mutator making the same edit as another (for example `FnValue` returning `true` for an arrow whose body a `ConditionalExpression` mutant already replaces with `true`) |
| `redundant-call` | subsumed, heuristic | `call();` -> `;` when another mutant lies inside the call (StrykerJS does the same). The inner mutant must be one that runs: not a coarse one, and in TypeScript an operator, condition or boolean mutant, since a literal or structure change there may not compile. A test could kill the removal and miss the inner mutant; this is rare |
| `solitary` | subsumed, heuristic; only with `--skip-subsumed` (`skipSubsumed: true`) | any other coarse mutant (`BlockStatement`, `ArrayDeclaration`, `ObjectLiteral`, `ArrowFunction`, `FnValue`) with another mutant strictly inside it |
| `lower-bound` | equivalent, heuristic; only with `--minimal-relational` | a comparison replacement that a syntactic lower bound makes equal to the original: `.length` / `.size` >= 0, `split(...).length` >= 1, `indexOf` / `findIndex` / `search` >= -1. Examples: `s.length >= 0` -> `true`, `xs.indexOf(x) > -1` -> `!= -1` |
| `loop-advance`, `loop-body` | timeout, heuristic; only with `--skip-hangs` (`skipHangs: true`) | mutants that likely never let a loop end: reversing a `for` update (`i++` -> `i--`, `i += 2` -> `i -= 2`), and emptying the body a loop advances in (a `while` / `do` body, or a `for` body without an update) |
| `loop-step` | timeout, heuristic, only with `--skip-hangs` | `FnValue` replaces a private helper's return value with `0` or `-1` in a forward loop such as `const step = stride(width)` followed by `for (let x = 0; x < width; x += step) count++` |
| `awaited-by-caller` | equivalent, heuristic | dropping `await` in `return await p` (or `async () => await p`) outside a `try` block or a `catch` with `finally`: the caller awaits the same promise, which only settles a tick earlier |
| `single-match` | equivalent, heuristic | removing `g` from a regex that can match only once: anchored at the start or end, without `m` and without a top-level alternative |

`--minimal-relational` (`minimalRelational: true`) mutates `<`, `<=`, `>`, `>=` with the subsumption-minimal set (Kaminski, Ammann and Offutt 2011). `<` becomes `<=`, `!=` and `false` (and `<=` becomes `<`, `==`, `true`), instead of both neighbours and both constants. The default set has 4 replacements per comparison and the minimal set 3, and the tests that kill all three kill the others too.

On the five benchmark projects the minimal set has 1–3% fewer mutants, and no comparison where the default set showed a gap looked fully tested with it. It found 8 new survivors, mostly `<` -> `!=` and `>` -> `!= 1`. On inspection most of them are equivalent: a loop counter that only moves up by one, an index that never goes below 0, or a `split` result held in a variable, none of which the syntactic bounds know. It stays off by default until counters are bounded too.

`--skip-subsumed` is off by default. On the five benchmark projects it removes 13–18% of the mutants. Cold runs got faster: cookie-es 15.7 → 13.5 s, pathe 18.3 → 17.3 s, ufo 33.3 → 25.5 s. Coarse removals are also the mutants most likely to time out: cookie-es had 29 timeouts without it and 20 with it. The cost is survivors that only the coarse mutant showed. Of the 405 mutants it removes across the five projects, 3 survived while every mutant inside them was killed. One example is `{ return "."; } -> {}` in pathe: the tests notice `"."` -> `""`, but not a missing return.

`--skip-hangs` is off by default. The `loop-step` rule looks for a single use of a private, module-level helper and a single use of its result in the same block as the `const` declaration. It ignores unrelated bindings and property names such as `options.step`. Guards and closures that read the same step prevent the skip.

The rule leaves helper mutants in place if the loop body has an explicit exit, changes the counter or bound, calls another function, accesses properties, uses destructuring or spread, or suspends execution. For example, a call to `tick()` or a getter on `state.tick` could reduce the bound on each iteration and let the loop finish even with a zero step.

Input-dependent edits such as `Math.max` → `Math.min` still run. When a mutant in that helper or one of its nested callbacks produces a numeric step of zero or less, each loop update counts toward its hit limit. Reaching the limit reports `Timeout` without a longer retry. A positive step can take more iterations without consuming the helper's hit limit.

In the benchmark before `loop-step`, the other two rules removed 18 mutants. Of those, 14 timed out and 4 were killed without the flag. Skipping 10 mutants saved about 2 s (10%) on cookie-es. The differences on pathe and ufo were within noise.

Skipped candidates are not counted, reported or cached. An inner mutant that is disabled or ignored still justifies the skip, so ignoring code never adds mutants to it. An excluded mutator (`--exclude-mutator`) does not.

## Finding tests that detect nothing or are subsumed (kill matrix)

```sh
npx mutator --kill-matrix
```

A normal run stops each mutant at its first failing test, so `killedBy` can omit other detectors. `--kill-matrix` runs every covering test for every mutant, including all shards of long runs. Only kills with complete test attribution get the full matrix mark. The next matrix run retries a `Killed` result if a file also failed to load, a shard encountered a runtime error, or a failure could only be attributed to a whole file. A standalone `RuntimeError` can still be reused when inputs are unchanged. The text summary adds a section, and the JSON (`killMatrix` in `mutation.json`) and agent reporters carry the full lists.

- **detects nothing**: tests that cover at least one mutant but kill none. They run the code without an assertion mutation can observe.
- **subsumed**: tests whose kill set is a strict subset of another single test's, with that test (largest kill set first).
- **duplicates**: groups of tests with the same kill set.

Only mutants with a full matrix count: Killed results from a matrix run, and survivors (a survivor ran every covering test anyway). Timeouts have no matrix and are excluded, as are mutants that were not run (`--mutants-per-line`, `--time-budget`, `--since`) and kills attributed to a test file that failed to load. The summary says how many mutants were used and how many were excluded.

The mode costs 1.1-2.5x a normal cold run on the benchmark projects (every covering test runs, and many of them fail), so it is meant for occasional runs and combines with `--mutants-per-line` and `--time-budget`. Results stay reusable both ways. A normal run reuses matrix verdicts like any other. A matrix run reuses survivors, timeouts and full matrices whose covering tests are all unchanged, and re-runs kills recorded with early exit. A matrix whose covering tests changed loses its mark, even when a normal run keeps its verdict. A snapshot written by a matrix run also gives `select-tests` every killer instead of the first.

Subsumption is measured on today's mutants, not on future faults. A row of a test table, or a test of another function that shares a helper, is often subsumed while still pinning a behaviour worth keeping. Read the lists as candidates for review, not for deletion. Jest runs the mode too (without `--bail`).

The matrix also includes an `observations` record for every collected test: `detected`, `noKills`, `notReached` (no viable mutant reached), or `incomplete` (early exit, timeout or pending work prevents a conclusion). A test with incomplete measurements is excluded from no-kill and subsumption claims. In JSON and agent reports, `findings` distinguishes critical errors, ordinary gaps, detection regressions, new tests with no kills, and tests whose detection power was not measured. Findings carry `kind`, `severity` and the mutant key or test id; review warnings do not fail the gate automatically.

## Thresholds and exit codes

`thresholds: { high: 80, low: 60, break: null }` (StrykerJS semantics, in percent). The text summary labels the score `[high]` (>= high), `[low]` (>= low) or `[danger]`, and the JSON/HTML report uses the same `high`/`low`. When `break` (or `--threshold-break <n>`) is set and the score is below it, the run fails the quality gate.

| code | meaning |
|---|---|
| `0` | ok |
| `1` | invalid options or config file |
| `2` | Quality gate failed. The score fell below `thresholds.break`, a mutant survived with `--fail-on-survived`, or a critical mutant went undetected or remained pending. |
| `4` | tests fail without mutants (baseline) |

## Critical regions

Some code (authentication, permission checks, money calculations) can reasonably require that every mutant be killed or explicitly accepted. Mark it with globs, relative to the root, in the config (`critical: ['src/auth/**']`, or `--critical <glob>`, repeatable), or put `// mutator-critical` on the line before a function or class declaration:

```ts
// mutator-critical
export function canRefund(user: User, order: Order): boolean {
  // every mutant in here, nested functions included, must be killed or accepted
}
```

The comment marks the first function or class that starts on the next line (a declaration, an arrow function assigned to a variable, a method, or a class); a comment followed by anything else marks nothing.

An undetected critical mutant (not detected, not infected, or not reached) fails the run with exit 2 regardless of `thresholds` or `--fail-on-survived`. Critical mutants left `Pending` by `--mutants-per-line` or `--time-budget` also fail the gate. The critical-region score uses detected and undetected verdicts. The summary lists pending critical mutants separately as `not run` and lists accepted mutants (`mutator accept`) with their reasons. Mutants *possibly reached in a child process* count as undetected. Test critical code in process so the runner can observe the mutants.

The critical score excludes `CompileError` and `Ignored` mutants. With `--since`, the gate covers the critical mutants the run reports, including in-diff mutants and rechecks. The summary lists undetected critical mutants first under their own heading. The agent reporter marks their gaps `critical: true`, and `mutation.json` prefixes their `statusReason` with `critical region: must be killed or accepted`.

This is not the same as a global threshold. A project-wide score should not be a KPI, because equivalent mutants cap it below 100%, and raising `thresholds.break` to 100 would force a decision on every equivalent mutant in code nobody worries about. A critical region asks for that decision only where a missed fault is expensive, and an equivalent mutant there is settled once with `mutator accept`, which records the reason for review instead of hiding it in a lower number.
