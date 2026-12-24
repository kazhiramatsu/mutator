# cargo mutator

Run cargo-mutants on changed Rust functions in a Cargo workspace. This experimental
subcommand uses [mutator-core](../mutator-core) to select spans and plan reuse.
cargo-mutants generates the candidates and, by default, builds and tests each mutant.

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

## Compile multiple mutants together

Use the experimental `--switch` flag in a Git workspace with cargo-nextest installed.
The flag works without LLVM or a cache key. Combine it with `--nextest` and the
LLVM setup above to prioritize previous killers and other covering tests.

```sh
cargo mutator --since origin/main --switch -j 2 --json
cargo mutator --all --switch --nextest --cache-key local-v1 -j 2 --json
```

1. Run the ordinary workspace baseline, including doctests. Copy tracked and
   non-ignored untracked files and Cargo.lock to a temporary directory.
2. Build the eligible variants together. Each arm contains the original function
   body with exactly one replacement. Check the resulting test binaries once
   with every variant disabled.
3. Reuse the binaries with a different `CARGO_MUTATOR_ACTIVE` value for each
   pending mutant. Mutants run sequentially. Nextest can run tests in parallel.
   Accept a kill only if a test that passed the control run fails with that
   mutant's activation marker in its captured output.
4. Send unsupported mutations and inconclusive results, including passing tests
   and nextest timeouts, to cargo-mutants. The ordinary workspace suite can
   still catch a mutant in a doctest. If preparation, compilation or the
   control run fails, use the existing runner for the entire pending batch.

The initial subset covers literal return values and common unary and binary
operators in synchronous, safe Rust functions and methods returning primitive
numbers or booleans. Const functions, files with explicit location or include
macros and large expansions are skipped. Custom `.cargo/mutants.toml` or
`.config/nextest.toml` files disable switching. The temporary build needs access
to the workspace dependencies. Tests sensitive to paths, environment variables,
captured stderr, execution order or timing may behave differently. Check such
projects with an uncached ordinary run.

With `--switch`, JSON includes `switching` with four counts. `builds` counts
attempts to compile the combined variants, excluding baselines, coverage and
native fallback builds. `instrumented` counts variants placed in the copy,
`confirmed` counts witnessed kills and `fallback` counts pending mutants passed
to cargo-mutants. A preview or fully reused run reports four zeros. Switched
verdicts use separate `switch*-v1.json` cache files. `-j` applies to cargo-mutants.

## Output and exit status

`--list` plans without executing tests. `--json` writes one report to stdout on
a completed run or preview. Runner progress goes to stderr. The report contains
`total`, `selected`, `run`, `reused`, `missed`, `fullReason` and a `mutants` array
with each name, decision and outcome. In a preview, `run` is the planned count
and pending outcomes are null.

Partial cargo-mutants runs use exact name filters, split into batches to bound command size.
If cargo-mutants includes extra struct field deletions despite the filter, the
adapter adds a line filter and checks the selected names again before execution.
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
