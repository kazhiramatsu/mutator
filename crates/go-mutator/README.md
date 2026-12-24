# go-mutator

Run mutation tests on changed Go functions. This experimental CLI shares its
Git diff selection, mutation IDs, reuse planner and report format with
[cargo mutator](../cargo-mutator/README.md). It runs one Go module at a time.

## Try it

Build from this repository using the pinned Rust toolchain. Install Go on your
path. The tests use only the Go standard library. CI targets Go 1.25.

```sh
cargo build --release --locked -p go-mutator
export PATH="$PWD/target/release:$PATH"
```

In a Go module with a passing test suite, preview the changes and run the plan.

```sh
go-mutator --since origin/main --list
go-mutator --since origin/main --switch --json
go-mutator --all --switch --cache-key local-v1
```

The CLI finds the module root with `go env GOMOD`. It runs an embedded Go
helper with `go run`, uses `go list ./...` to select buildable files and parses
them with `go/parser`. It skips generated files and test files. It mutates
arithmetic, comparison, logical and bitwise operators, removes unary `!` and
replaces simple single-return identifiers or literals with other boolean or
numeric values. Go checks the resulting types during compilation.

- With no options, compare the working tree to HEAD. `--since REV` uses the
  merge base with HEAD. Include staged, unstaged and non-ignored new files.
- `--scope function` selects the enclosing function or method. `--scope node`
  selects changed mutation lines. Deletions also consider adjacent lines.
- `--diff FILE` reads a unified diff from the invocation directory. Source paths
  in the patch must be module-relative. The new-side Go lines must match disk.
- Changes to tests, module files, testdata and edits outside known mutation
  scopes select the full inventory. Use `--all` to include callers outside the
  diff or after changes to embedded data or other external inputs.
- `--list` discovers and plans without running the tests. `-j N` sets Go's
  process limit `-p`. `--timeout N` sets the test timeout in seconds per binary
  and defaults to 30.

## Execution

Before testing pending mutations, the original suite must pass
`go test -json -count=1 ./...`. Individual runs give Go an
[overlay](https://pkg.go.dev/cmd/go#hdr-Compile_packages_and_dependencies) with
one source edit. No mutation is written to the working tree. Tests run in
their usual package directories and can still write files.

With `--switch`, the runner generates one overlay with independent variants of
each function. It compiles the test binaries together with `go test -c` and checks
that the inactive binaries pass the same cases. Each variant runs in a fresh
process with its ID in `GO_MUTATOR_ACTIVE`. A kill requires a named test that
passed the baseline, failed under mutation and emitted the activation marker
in its [test2json events](https://pkg.go.dev/cmd/test2json). A later failing
subtest can be replayed alone to confirm activation.

An unsupported build, an inconclusive failure or a passing switched run goes
back to individual overlays. This can cost extra time when many mutants survive.
Use ordinary execution for tests sensitive to captured output, timing, source
locations or custom execution wrappers.

## Reuse and results

`--cache-key` enables reuse in a Git checkout. Ignore `.mutator/` in Git.
Ordinary and switched runs keep separate files there. Each package fingerprint
includes its sources and the tests that import it directly or transitively,
including external tests. A test's fingerprint covers the module sources
reachable by its package. Other tracked and non-ignored files, Go toolchain
settings and the cache key are global inputs. Only caught and missed verdicts
are reusable. If module inputs change but every selected verdict is reusable,
the original suite still runs to detect unrelated failures.
Change the key when external modules, ignored fixtures, build
environment or dependencies outside the Go import graph change. Use `--all`
without a key for an independent run.

`--json` prints one report with `total`, `selected`, `run`, `reused`, `missed`
and `mutants`. A row's `killedBy` contains observed `import/path::TestName`
identities, which can include subtests. The list may be incomplete. With
`--switch`, `switching` counts combined build attempts, instrumented candidates,
confirmed kills and candidates sent to individual runs.

| Exit | Meaning |
| --- | --- |
| 0 | Preview, no pending work or no misses or timeouts |
| 1 | Usage or runner error |
| 2 | Missed mutants, including cached misses |
| 3 | Timeout |
| 4 | Original test suite failed |
| 5 | Invalid or stale patch |

A mutation that fails to build is `Unviable`. A package failure without a
verified test failure stops the run without updating the cache.
