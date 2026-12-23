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
trigger full selection. So do removed Rust files, unreplaced deletions and edits
outside known mutation scopes. Selection is based on source locations. It cannot
find every caller or track arbitrary inputs such as data read by a test.

## Reuse results

```sh
cargo mutator --since origin/main --cache-key local-v1 --json
cargo mutator --all --cache-key local-v1 --list --json
```

Reuse is opt-in. A second run on the same tree can skip the previously tested
mutants, including when expanding a diff to `--all`. The cache holds one workspace
fingerprint under `target/mutator/verdicts.json`. It includes the key, rustc and
cargo-mutants versions, tracked and non-ignored untracked workspace file contents
and Cargo.lock. Editing any of these inputs invalidates the entire cache. Caching
requires Git and does not support symlinks or submodules. Change the key when
other inputs change, including environment variables, ignored fixtures, external
path dependencies or build flags. Omit the key if those inputs cannot be tracked.

Only caught and missed results from completed batches with a successful baseline
are reusable. A missing or duplicate result, an unexpected name, an inconsistent
exit code or a change to inputs during execution prevents the cache update.
cargo-mutants reports a workspace verdict. The planner uses one aggregate test
unit internally and produces no per-test attribution for polyproctor.

## Output and exit status

`--list` plans without executing tests. `--json` writes one report to stdout on
a completed run or preview. Runner progress goes to stderr. The report contains
`total`, `selected`, `run`, `reused`, `missed`, `fullReason` and a `mutants` array
with each name, decision and outcome. In a preview, `run` is the planned count
and pending outcomes are null.

Partial runs use exact name filters, split into batches to bound command size.
Each batch runs its own baseline and saves native output under
`target/mutator/run-*/batch-*/mutants.out/`. With no pending mutants, no baseline
runs. A clean diff alone says nothing about the rest of the workspace.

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
