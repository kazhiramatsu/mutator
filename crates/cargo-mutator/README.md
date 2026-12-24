# cargo mutator

Run cargo-mutants on changed Rust functions in a Cargo workspace. This experimental
subcommand uses [mutator-core](../mutator-core) to select spans and plan reuse.
cargo-mutants generates the candidates, builds each mutant and runs the workspace tests.

## Try it

From this repository, put the development build on your path for the current shell.
The integration test uses cargo-mutants 27.1.0.

```sh
cargo install cargo-mutants --locked --version 27.1.0  # if needed
cargo build --locked -p cargo-mutator
export PATH="$PWD/target/debug:$PATH"
```

From a Rust project with the base revision available locally, preview the plan,
then run it with two workers.

```sh
cargo mutator --since origin/main --list
cargo mutator --since origin/main -j 2
```

- With no options, compare the working tree with HEAD. `--since REV` uses the
  merge base of HEAD and REV. Both include staged, unstaged and non-ignored
  untracked files in the Cargo workspace, excluding untracked `target/`.
- `--diff FILE` accepts a unified diff with paths relative to the workspace root.
  The file argument is relative to the current directory. For Rust text edits we
  check hunk counts and new-side lines against the current sources. This mode
  considers only the supplied changes.
- The default `--scope function` includes the whole enclosing function, including
  signature changes. `--scope node` intersects individual mutation spans with
  changed lines. Deletions also mark adjacent lines. Renamed Rust files are
  selected as a whole.
- `--all` skips diff filtering. Use it for an exhaustive check or when changing
  dependencies, generated code or test inputs the selector cannot see.

Changes to tests, Cargo manifests, lockfiles, build scripts and toolchain settings
select the entire inventory before the reuse check. So do removed Rust files, unreplaced deletions and edits
outside known mutation scopes. Selection is based on source locations. It cannot
find every caller or track arbitrary inputs such as data read by a test.

## Reuse results

```sh
cargo mutator --since origin/main --cache-key local-v1 --json
cargo mutator --all --cache-key local-v1 --list --json
```

Reuse is opt-in. The JSON `id` combines the package, file, qualified function,
mutation kind, description, replacement and occurrence within the function.
Source coordinates appear in the current cargo-mutants `name` used for execution.
Inserting blank lines or ordinary comments above a function preserves its IDs.
Repeated operators have distinct IDs. Renaming a file or function changes them.

With `--cache-key`, Rust files are compared by token stream so layout-only changes
can reuse results. Files containing explicit location or include macros, build
scripts and unparseable inputs use their bytes. The cache includes the key, rustc
and cargo-mutants versions, tracked and non-ignored untracked workspace files
and Cargo.lock. Caching requires Git and does not support symlinks or submodules.
The cache files under `target/mutator/` are `verdicts-v2.json` for ordinary runs,
`coverage-v2.json` for coverage and `nextest-v1.json` for nextest. Nextest runs
also fingerprint the runner version. The original position-based cache is ignored.

Only caught and missed results from completed batches with a successful baseline
are reusable. A missing or duplicate result, an unexpected name, an inconsistent
exit code or a change to inputs during execution prevents the cache update.
Change the key for other inputs including environment variables, ignored fixtures,
external dependencies, source-sensitive macros and build flags. Use `--all`
without a cache key for an independent check.

## Reuse across test and function edits

Use `--coverage` with `--cache-key` for a workspace using standard Rust libtest.
Install the LLVM tools for the active compiler. You can also set `LLVM_COV` and
`LLVM_PROFDATA` to matching binaries.

```sh
rustup component add llvm-tools-preview
cargo mutator --all --coverage --cache-key local-v1 -j 2
# After editing a test, check every mutant for reuse and run the affected ones.
cargo mutator --all --coverage --cache-key local-v1 -j 2 --json
```

- On the first execution and after a syntax change, an instrumented build runs
  each non-ignored libtest case separately. The build disables the compiler
  cache wrapper to keep profile paths local. This can be expensive on large suites.
- Each mutant's `coveredBy` lists the test cases that executed its enclosing
  function. A change to the set of hitting tests, their bodies, or another
  function they executed invalidates the aggregate verdict. Unmapped tests
  and changes to unobserved code trigger conservative invalidation. A missing
  hit never justifies skipping a new mutant.
- Selection still happens first. Use `--all` to consider callers outside a diff.
  With `--coverage` alone each pending mutant runs the workspace tests.
- `--list` never collects coverage. When `coveragePending` is true the preview
  assumes no reuse until the next execution measures the new inputs.

Coverage is an experimental optimization. It observes unmutated libtest executions,
excludes doctests and cannot predict paths reached only under mutation. Custom
harnesses, shared state, build configurations that differ between profiling and
execution, or location-sensitive behavior can invalidate these assumptions.
Run an uncached full check before relying on the result.

## Prioritize tests with nextest

`--nextest` enables coverage and requires a cache key. Use the LLVM setup above
and install cargo-nextest. CI exercises this combination with cargo-mutants 27.1.0.

```sh
cargo install cargo-nextest --locked --version 0.9.138
cargo mutator --all --nextest --cache-key local-v1 -j 2 --json
```

The ordinary workspace baseline runs before testing pending mutants. The adapter
matches source paths and test targets to the [nextest inventory](https://nexte.st/docs/machine-readable/list/).
It groups mutants with identical [binary and test filters](https://nexte.st/docs/filtersets/reference/).
For each mutant it first tries any previous killers still covering the function,
then the remaining covering tests if necessary.

- `nextestFilters` records the groups requested for a mutant in order. `run`
  counts distinct mutants, even if they need multiple attempts.
- `killedBy` records only tests that passed the unmutated baseline and failed
  in a verified nextest test failure for that mutant. Reused outcomes retain
  their evidence. The list can be incomplete because a successful group stops
  the search. The adapter uses experimental libtest JSON output with retries
  disabled. Each group runs to completion.
- A filtered pass, an ambiguous test identity or missing failure evidence sends
  the mutant to an ordinary workspace run with cargo test. This includes
  doctests. A catch there has no named killer. Timeouts remain timeouts.

Each distinct filter group can require a fresh build and baseline. Projects
with many small groups or frequent survivors may take longer with this option.

## Output and exit status

`--list` plans without executing tests. `--json` writes one report to stdout on
a completed run or preview. Runner progress goes to stderr. The report contains
`total`, `selected`, `run`, `reused`, `missed`, `fullReason` and a `mutants` array
with each name, decision and outcome. In a preview, `run` is the planned count
and pending outcomes are null.

Partial runs use exact name filters, split into batches to bound command size.
Each batch runs its own baseline and saves native output under
`target/mutator/run-*/batch-*/mutants.out/`. If a fresh coverage measurement
allows reusing all selected results, the ordinary workspace baseline still runs.
A clean diff alone says nothing about the rest of the workspace.

| Exit | Meaning |
| --- | --- |
| 0 | Preview, no work, or no missed mutants or timeouts |
| 1 | Argument, workspace, runner or result validation error |
| 2 | Missed mutants, including reused misses |
| 3 | Timeout |
| 4 | Baseline failed |
| 5 | Invalid or mismatched Rust diff supplied with `--diff` |

Run `just cargo-e2e` in the mutator repository to exercise a temporary Git workspace
against the installed cargo-mutants.
