# go-mutator

Run mutation tests on changed Go functions. This experimental CLI shares its
Git diff selection, reuse planner and report format with
[cargo mutator](../cargo-mutator/README.md). It runs one Go module at a time.

## Try it

Build from this repository using the pinned Rust toolchain. Install Go on your
path. The built-in runner uses only the Go standard library. CI tests it on
Go 1.25 and the optional Gremlins runner on Go 1.27.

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

The CLI finds the module root with `go env GOMOD`. The built-in runner calls
an embedded helper with `go run`, uses `go list ./...` to select buildable files and parses
them with `go/parser`. It skips generated files and test files. It mutates
arithmetic, comparison, logical and bitwise operators, removes unary `!` and
replaces simple single-return identifiers or literals with other boolean or
numeric values. Go checks the resulting types during compilation.

- With no options, compare the working tree to HEAD. `--since REV` uses the
  merge base with HEAD. Include staged, unstaged and non-ignored new files.
- `--scope function` selects the enclosing function or method. `--scope node`
  selects changed mutation lines. Deletions also consider adjacent lines.
- `--diff FILE` reads a unified diff from the invocation directory. Paths must
  be module-relative. New-side lines for Go files and build inputs must match disk.
  This includes the final newline and the destination of a Git rename. On Unix
  a Git mode change must match the file's executable bit.
- Changes to tests, module files, native build inputs, testdata and edits
  outside known mutation scopes select the full inventory. Use `--all` to
  include callers outside the diff or after changes to embedded data or
  other external inputs.
- `--list` discovers and plans without running the tests. `-j N` sets Go's
  process limit `-p`. `--timeout N` sets the test timeout in seconds per binary
  and defaults to 30. The built-in runner includes package initialization,
  any `GOFLAGS=-exec=...` wrapper and output draining in this limit for both
  ordinary and switched tests. On timeout it stops the test process group
  (a job on Windows). A process that deliberately detaches from that group
  can outlive the test but cannot keep the runner waiting for output.

## Gremlins

Use [Gremlins](https://github.com/go-gremlins/gremlins) for its mutation
operators, including `++` and compound assignments. Install the tested version
with Go 1.27 and put both binaries on your path.

```sh
go install github.com/go-gremlins/gremlins/cmd/gremlins@v0.10.1
export PATH="$(go env GOPATH)/bin:$PATH"  # use GOBIN if configured
go-mutator --runner gremlins --since origin/main --list --json
go-mutator --runner gremlins --since origin/main --switch --cache-key local-v1
go-mutator --runner gremlins --all --switch --cache-key local-v1 --json
```

Gremlins supplies its own IDs and exclusions. Discovery uses a dry run with
a header-only coverage profile and a placeholder duration so even `--list`
can skip the coverage suite. The adapter discards discovery coverage, keeps
only active Go sources and uses Go syntax ranges for function selection.

Before a batch, the adapter checks the original suite once with
`go test -json -count=1 ./...`. It sends only pending IDs to
[`gremlins unleash --mutant`](https://gremlins.dev/latest/usage/commands/unleash/#mutant)
with `--cross-package`. A named kill requires a test that passed the baseline.
If the test binary fails without a named test, for example during `init()`,
the adapter requires another kill with an individual edit and all dependent
tests. Such a kill has no `killedBy` entry.
The adapter checks the reported IDs, locations, counts and exit code before
writing results. Gremlins thresholds do not apply to ID runs.

- `--switch` enables Gremlins [mutant schemata](https://gremlins.dev/latest/usage/commands/unleash/schemata/).
  This amortizes compilation across mutations. `-j N` sets the worker count.
- By default each mutation runs the suites of its package and dependents.
  Add `--test-selection` to try Gremlins' test map first. The adapter rechecks
  `LIVED` and `NOT COVERED` with selection disabled. This can cost more when
  many mutants survive. An unreachable mutant that passes the full suites
  counts as missed.
- The JSON `gremlins` object records `schemata`, `testSelection`, execution
  `batches` (including retries) and the number of extra checks (`rechecked`).
  A fully cached run still discovers the inventory.

## Built-in execution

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
Use ordinary execution for tests sensitive to captured output, timing or source
locations. Both modes honor a configured `-exec` wrapper and its arguments.

## Reuse and results

`--cache-key` enables reuse in a Git checkout. Ignore `.mutator/` in Git.
The two runners and their ordinary and switched modes keep separate files
there. Gremlins reuse also checks the binary, configuration and test selection
setting. Each package fingerprint includes its sources, local compilation
dependencies and the tests that import it directly or transitively, even
through external helpers. A test's fingerprint covers the module sources
reachable by its package. File fingerprints include executable bits on Unix.
Other tracked and non-ignored files, Go toolchain settings and the cache
key are global inputs. Only caught and missed verdicts
are reusable. If module inputs change but every selected verdict is reusable,
the original suite still runs to detect unrelated failures.
Change the key when external modules, ignored fixtures, build
environment or dependencies outside the Go import graph change. Use `--all`
without a key for an independent run.

`--json` prints one report with `total`, `selected`, `run`, `reused`, `missed`
and `mutants`. A row's `killedBy` contains observed `import/path::TestName`
identities, which can include subtests. The list may be incomplete. With
the built-in runner's `--switch`, `switching` counts combined build attempts,
instrumented candidates, confirmed kills and candidates sent to individual runs.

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
