# Command-line guide

## Common commands

```sh
npx mutator                # full run, writes .mutator/snapshot.json
npx mutator                # second run reuses unchanged results
npx mutator --since main   # PR mode
npx mutator --root <dir>   # another project directory
npx mutator --since main --include-test-changes --kill-matrix  # also review changed tests
npx mutator --shared-cache  # reuse validated results across Git worktrees
```

## Watch a project

Use `pnpm exec mutator --watch` while editing. The first run starts one second after the watcher is ready. The first edit in each subsequent batch starts a one-second timer, so continuous saves trigger periodic runs. Set the interval in milliseconds, for example `pnpm exec mutator --watch --watch-throttle 5000` for five seconds or `--watch-throttle 0` for immediate scheduling. In a Git repository with a commit, it defaults to `--since HEAD --include-test-changes` so edits to tests also recheck the mutants they cover. Pass `--since main` to watch the branch diff, or `--no-include-test-changes` to keep the usual source-only diff selection. Outside Git or before the first commit, it uses the normal incremental run.

Saves during a run queue one follow-up. It starts when both the current run and the pending timer have finished. A failing baseline or quality gate leaves the watcher running so you can fix the failure and save again. Git-ignored files, dependencies, mutator's cache and generated reports do not trigger reruns. `--watch --reporter agent` emits one compact JSON report per successful analysis. Press Ctrl-C to stop.

## Review changed code and tests

With `--since <ref>`, only mutants touched by `git diff <ref>` are executed or decided, and only they are counted, listed, annotated and checked by `--fail-on-survived`. The others needing work stay `Pending`, including those weak mutation would decide without running. A changed test file does not pull in the code it covers, since its survivors predate the change. The exception is a mutant outside the diff that was killed before but whose killing tests are all gone (removed or renamed): it is rechecked and listed apart as "killed before, undetected now". A test edited so that it no longer kills is not noticed; a full run catches it. The mutants in the diff are type-checked on a worker thread while the dry run goes on. A changed test file that the runner does not collect (`*.test.*`, `*.spec.*` or under `__tests__/`) is reported as a warning in the summary, the annotations and the JSON report, since the mutants only it would kill look undetected.

`--include-test-changes` extends `--since` to mutants covered by added, edited, or removed tests. Tests without reached mutants fall back to the files in their observed import graph. `selectionReasons` in the JSON/agent report records the tests that selected each mutant. A compatible previous snapshot also enables detection-regression warnings when a mutant in unchanged code was Killed before and is Survived or NoCoverage now. Without that snapshot, `comparison` is `unavailable` and no regression claim is made. The default `--since` continues to report changed code and rechecks for removed killers only.

## Reuse cached verdicts

- **oxc-based instrumentation** – all mutants are compiled into the source once (mutation switching) by a pure function; formatting is preserved and a sourcemap is emitted.
- **In-memory** – sources are instrumented by a Vite `transform` hook inside Vitest; no sandbox copy of the project.
- **Per-test coverage** – each mutant only runs the tests that execute it.
- **Result reuse** – mutant identity is position independent (`file + scope path + AST path + mutator + replacement`), and every result is cached with the hash of its enclosing function. Unchanged code with unchanged covering tests is never re-run.

Cache validation includes enclosing pnpm/npm workspace manifests and lockfiles, stopping at the repository boundary. Each `--include`/`--exclude` scope keeps its snapshot under `.mutator/scopes/`, so alternating between scopes preserves each scope's results. Writing the default include out (for example in a config file) keeps the default scope; any other selection starts cold once, and the run says so. `.mutator/snapshot.json` continues to contain the latest run for existing scripts. `--shared-cache` stores snapshots under Git's common directory, separated by package, scope and environment, so worktrees can reuse them without a copy script. `select-tests` accepts the same flag. Snapshot writes are atomic.

With Vitest and Vite+, the dry run also records what each test file reads while it runs: files and directories inside the project read through `node:fs` / `node:fs/promises` (`readFile`, `readdir`, `opendir`, `stat`, `lstat`, `access`, `exists`, `open` with a read flag, `createReadStream`, sync forms included; outside `node_modules` and `.mutator`), and the environment variables it reads through `process.env` (or `import.meta.env`, which Vitest serves from it). Their content (a file's bytes, a directory's entries with their types, every descendant for `readdir(dir, { recursive: true })`, `node_modules` and `.mutator` left out, or the file's absence) and values join that test file's key, so editing a fixture or changing a variable re-collects the file and re-runs the verdicts its tests covered; a file no test read changes nothing. A test that lists every variable (`Object.keys(process.env)`, a spread, a child process started without `env`) is keyed on the whole environment except variables that differ between shells, terminals, CI jobs or invocations: `_`, `PWD`, `OLDPWD`, `SHLVL`, `COLUMNS`, `LINES`, `WINDOWID`, `TERM_SESSION_ID`, `TERM_PROGRAM`, `TERM_PROGRAM_VERSION`, `SECURITYSESSIONID`, `LaunchInstanceID`, `XPC_SERVICE_NAME`, `XPC_FLAGS`, `__CF_USER_TEXT_ENCODING`, `Apple_PubSub_Socket_Render`, `SSH_AUTH_SOCK`, `SSH_AGENT_PID`, `SSH_CLIENT`, `SSH_CONNECTION`, `SSH_TTY`, `TMUX`, `TMUX_PANE`, `npm_command`, `npm_lifecycle_event`, `npm_lifecycle_script`, `npm_execpath`, `npm_node_execpath`, `npm_config_user_agent`, `PNPM_SCRIPT_SRC_DIR`, `VITEST_POOL_ID`, `VITEST_WORKER_ID`, `VITEST_VM_POOL`, `INVOCATION_ID`, `JOURNAL_STREAM`, `SYSTEMD_EXEC_PID`, `HCA_CLOUD_PROVIDER`, `SGX_AESM_ADDR`, the values (but not the presence) of the GitHub Actions variables that name one run, job, step or runner or hold its files, tokens and URLs (`GITHUB_RUN_ID`, `GITHUB_RUN_NUMBER`, `GITHUB_RUN_ATTEMPT`, `GITHUB_JOB`, `GITHUB_ACTION`, `GITHUB_SHA`, `GITHUB_WORKFLOW_SHA`, `GITHUB_TOKEN`, `GITHUB_ARTIFACTS`, `GITHUB_ARTIFACTS_LIST`, `GITHUB_ENV`, `GITHUB_OUTPUT`, `GITHUB_PATH`, `GITHUB_STATE`, `GITHUB_STEP_SUMMARY`, `RUNNER_NAME`, `RUNNER_TRACKING_ID`, `ACTIONS_RUNTIME_TOKEN`, `ACTIONS_RUNTIME_URL`, `ACTIONS_RESULTS_URL`, `ACTIONS_CACHE_URL`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_URL`, `ACTIONS_ORCHESTRATION_ID`), and names starting with `ITERM_`, `VSCODE_`, `KITTY_`, `WEZTERM_`, `GHOSTTY_` or `npm_package_` (package.json is already part of the cache key). A variable it also reads by name counts with its value, except `GITHUB_ARTIFACTS`, `GITHUB_ENV`, `GITHUB_OUTPUT`, `GITHUB_PATH`, `GITHUB_STATE` and `GITHUB_STEP_SUMMARY`, whose files have another path in each step. Other `npm_config_*` variables stay in the key, so running through `pnpm run` and running directly re-collect such a test once. Files changed after the dry run started (written by the tests themselves) are left out; a directory is keyed on its entries after the run. Values come from the environment mutator runs in; reads made by native code or through file descriptors are not tracked.

For Vitest and Vite+, the first run with an explicit `include` uses Vite's import graph to collect coverage only from related test files, including re-exports and literal dynamic imports. Computed imports, CommonJS loading, child processes, workers, unsupported source transforms or an unavailable graph fall back to a full dry run. `--full-dry-run` always collects every test file; runners without dependency discovery keep that behavior too.

Inline Vitest `test.projects` keep their own plugins, environments and setup files. With multiple projects, test IDs include the project name after `#` (for example `test/math.test.ts#[unit] add`), and cached mutant runs retain the owning project. Mutator disables Vitest's filesystem transform cache, including inside these projects, so changing `include` cannot reuse an uninstrumented transform.

Relative paths in test IDs, mutant identities, snapshots and reports use `/` on every operating system, including Windows. Absolute paths passed to filesystem and runner APIs retain their platform's format.

## CLI options

Options: `--scope node|scope` (diff granularity), `--include/--exclude <glob>`, `--runner vitest|jest|bun|playwright|auto`, `--config <runner config>`, `-j <n>`, `--mutants-per-line <n>`, `--time-budget <seconds>`, `--kill-matrix`, `--full-dry-run`, `--fail-on-survived`, `--threshold-break <n>`, `--no-arid` / `--arid-callee <pattern>`, `--config-file <mutator config>`. Run `mutator --help` for the full list.

`--experimental-callgraph` re-runs, after an edit, only the survivors whose function is connected to the edited code in a static call graph. It is faster on widely used functions but can miss effects that flow through test code; see the [design notes](design.md).

## Exclude or accept mutants

Mutants in logging-only code (calls matching `console.*`, `logger.*`, `log.*`, `*.debug`, `*.trace`, `debug`, and blocks / ifs that only log) are reported as `Ignored (arid)` and not run, following Google's arid-node rule. Disable per line with `// mutator-disable-next-line [Mutator]: reason` (StrykerJS `// Stryker disable` comments are honoured too).

An undetected mutant judged equivalent (no input can observe it, e.g. `?.` on a value that is never nullish) can be accepted without touching the source: `mutator accept <key>... --reason <text>` records it in `mutator.accepted.json` at the project root, which is meant to be committed. The text summary prints each undetected mutant's key at the end of its line; keys are also the `id`s in `mutation.json`, and GitHub annotations print the command for each mutant. An accepted mutant still runs and keeps its cached verdict, but is reported as `Ignored` (`statusReason: accepted: <reason>`), outside the score and `--fail-on-survived`. Keys do not depend on position, so an entry survives edits that move the code. The summary lists entries whose mutant is detected now, no longer type-checks, or no longer exists, so they can be removed. A run of some files (`--include`) leaves the entries of the other files unlisted while those files exist; entries of a deleted file, and entries without a `where`, are judged by every run.

## Large projects

Use `--max-workers` to budget active test workers for one mutator invocation. Use `-j` (`--concurrency`) to limit how many mutant sessions can run at the same time. Both accept positive integers and work with `--watch`.

```sh
pnpm exec mutator --max-workers 8 -j 2
pnpm exec mutator --runner playwright --watch --max-workers 2
```

In the first example the baseline can use eight workers. With enough work for two Vitest or Playwright sessions, each gets up to four workers. With one session, it can use all eight. Mutator splits any remainder across sessions and starts at most one session per available worker. Jest uses the budget during the baseline and runs each mutant in band.

The explicit budget overrides the runner's top-level worker setting for this invocation. It counts test workers across sessions. Browser subprocesses, dev servers and the type checker run separately. Each CI shard has its own budget. Without `--max-workers`, the baseline uses the project's settings and parallel mutant sessions use one worker each.

After the baseline and type checking, mutator prints an approximate time for the remaining mutant execution. It uses previous timings where available, otherwise selected test durations plus file-loading overhead observed in the dry run, divided by the parallel sessions. When the estimate reaches 10 seconds or there are at least 100 mutants to run, an interactive terminal shows a progress bar with the completed count, elapsed time and ETA. Redirected stderr keeps line-by-line output and a heartbeat every 15 seconds. The ETA adapts to measured mutant timings; early kills, retries, module loading and CPU contention can change it. Discovery, the baseline and type checking have already finished when this estimate appears.

**Resuming an interrupted run.** Run the same command again after Ctrl-C or a terminated process. Each completed mutant verdict is committed to a `.resume.sqlite` file beside the scoped snapshot before its progress is displayed. The next run checks the baseline and type information, reports how many verdicts it restored, and runs the remaining mutants. A mutant still executing at interruption is retried. Changing a target source, a tracked test or dependency, or the execution settings can require fresh verdicts. Once the final snapshot is saved, the CLI removes its verdicts from the checkpoint.

## Shard a run

Split mutant execution across CI jobs with `--shard INDEX/COUNT` (one-based):

```sh
pnpm exec mutator --shard 1/4 -j 2
```

Mutant keys are assigned by a stable hash, independently of test timings, execution order and cached results. Every mutant belongs to exactly one shard. All shards must use the same commit, options and shard count. `--since`, `--only`, `--mutants-per-line`, `--time-budget` and `--kill-matrix` still apply; sampling is computed before sharding. Each shard type-checks only its assigned mutants. Its default snapshots and reports are separate (`.mutator/scopes/*-shard-1-of-4.json` and `.mutator/report/shard-1-of-4/`), and it does not overwrite the unsharded snapshot. Give each shard a different path if you override report or snapshot paths.

Without a snapshot to start from, every shard repeats the whole dry run. Run it once instead, and give the shards its result:

```sh
pnpm exec mutator --dry-run-only          # one job; writes .mutator/scopes/snapshot.json
pnpm exec mutator --shard 1/4 -j 2        # each shard, with that file in place
```

`--dry-run-only` collects coverage and stops: no mutant is type-checked or run, no report is written and no gate applies (a failing baseline still exits 4). A shard reads the unsharded snapshot besides its own. It takes the coverage from the one that leaves fewer test files to collect, and its cached verdicts from its own snapshot, or from the unsharded one when it has none.

Scores, thresholds and kill-matrix statistics cover each shard separately; `--fail-on-survived` and critical-region gates compose across the jobs. Use a matrix with `fail-fast: false` so every shard can finish and upload its report. For a score over the whole run, write a `blob` report in every shard and merge them:

```sh
pnpm exec mutator --shard 1/4 --reporter blob      # each shard; writes .mutator/report/shard-1-of-4/blob.json
pnpm exec mutator merge-reports --reporter html --threshold-break 80
```

`merge-reports [<dir>]` reads every `blob.json` below `<dir>` (default: the report directory, `.mutator/report`) and runs the reporters and the quality gate over all shards, with the exit codes of a normal run. It takes the options for reports and gates, and refuses those that select or run mutants. It runs no test, but needs the checkout and the mutator version the shards used. A missing shard is an error. So are shards that differ in their commit, sources, test files, accepted mutants, `--since` base (with `--include-test-changes`) or the options that select or judge mutants. It does not compare `--time-budget`, or the environment variables and files that tests read. Collect the blobs of each run in a directory of its own. A `thresholds.break` in the config file applies in the shards too; pass them `--threshold-break 0` to judge only the merged score. See the [GitHub Actions matrix example](github-action.md#shard-the-workflow).

## Limit the work per run

On a large codebase even the diff can hold more mutants than a PR check can afford (most of the time goes to survivors, which run every covering test). Two options bound the run:

```sh
npx mutator --since origin/main --mutants-per-line 1 --time-budget 600
```

- `--mutants-per-line <n>` runs at most `n` mutants per source line, as in Google's [Practical Mutation Testing at Scale](https://arxiv.org/abs/2102.11378): within a line the most productive mutators win (equality / conditional / arithmetic / logical operators before literals and structural mutators, custom mutators last), ties broken by a hash of the mutant key. The selection is deterministic and independent of the cache, so cached verdicts stay usable across runs.
- `--time-budget <seconds>` stops type-checking mutants and starting new mutant runs once the budget (measured from the start of the run, dry run included) is spent; the dry run is not interrupted, and the type-check batch and runs already in flight finish. Mutants are type-checked in batches before they run, so on a project where type checking is slow the budget can run out before any mutant runs; the type-check verdicts reached so far are cached, so the next run continues from there. A long run split by test file also gets no further parts after that, and its mutant stays `Pending` unless a part that finished already decided it, so the overrun is at most one part. Under a budget, mutants run cheapest first (summed duration of their selected tests), so the budget settles as many mutants as possible.

Mutants left out by either option are reported as `Pending` (excluded from the score, never cached as a verdict) and the text summary says how many, e.g. `not run: 63 sampled out (--mutants-per-line), 12 over the time budget (--time-budget)`. A later run without the options executes them.

## Timeouts

A mutant run that does not finish is reported as `Timeout` (counted as detected). Three limits stop it:

- a hit limit, derived from the dry run's hit counts (100x, at least 10,000): instrumented code that exceeds it throws, which stops loops in the code under test right away;
- a stall timeout: no test starts or finishes within 3x the slowest selected test plus 10 s;
- a total timeout: 1.5x the summed dry-run duration of the selected tests plus 5 s.

With Vitest, both timeouts, and the extension below, stand still while the run waits for a test file to load, unless the mutant itself runs during loading (a static mutant). Waiting for a file to load has its own limit: 60 s, or the total timeout if that is longer.

The two timeouts are derived from the dry run, so a machine that is busier during the mutant runs (CI neighbours, parallel jobs) can push a correct but slow run past them. With Vitest, a run past its total timeout goes on, up to 3x that timeout, while its tests keep finishing: one must have started or finished within the last 3x the slowest selected test and the average loading time of a test file, plus 3 s (or within the last total timeout, if that is shorter). Any other run that ran out of time is re-run once with 3x both budgets, and only a second timeout is reported as `Timeout`. A run stopped by the hit limit has proved a loop and is not re-run, and neither is one that used up its extension. The text summary says how many runs were re-run, e.g. `timeouts re-run with a longer budget: 2 (1 timed out again)`.

A `RuntimeError` (the run failed outside any test: a test file that fails to load, an unhandled error) is re-run once with the same budget, and counts only if it fails that way again. Without it, an error that a flaky test file raises under load is credited as a detection of whatever mutant was running. The summary reports these too: `runtime errors re-run to confirm them: 3 (1 failed again)`.

On POSIX, stopping a run with Ctrl-C (SIGINT) or SIGTERM (a cancelled CI job) kills every process it started (test workers, Jest, Bun and Playwright processes, dev servers) and exits with 130 / 143: a worker stuck in a mutant's loop cannot notice its parent going away, and would otherwise keep spinning. SIGKILL cannot be handled: a worker stuck in a loop then outlives mutator, and the next run in the project stops it. Each run records the processes it starts under `.mutator/processes/`; a later run kills those whose run is gone, that are still orphaned and that started when recorded, so another project's processes or a reused pid are never touched. This orphan reaping uses POSIX process information and is unavailable on Windows.
