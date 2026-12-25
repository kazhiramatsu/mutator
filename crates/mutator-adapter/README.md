# Mutation adapters

The experimental Rust driver runs the same selection, reuse and result checks
for cargo-mutants, Go, Gremlins, mutmut, Infection and external processes.
An adapter owns its inventory, baseline, runner invocation and evidence for
reuse. The driver matches verdicts by ID and saves only after it has checked
the complete set of pending IDs.

## Java with PIT

Build the host once in the mutator checkout. Run it in the root of a
single-module Maven project with Python 3, Maven and JDK 21 on PATH.
The [example adapter](../../adapters/pitest.py) uses the Python standard
library and [PIT Maven](https://pitest.org/quickstart/maven/) 1.31.1.
Maven downloads the plugin on first use. Ignore `target/` and `.mutator/`
in Git.

```sh
cargo build --release --locked -p script-mutator --bin mutator-exec
export PATH="$PWD/target/release:$PATH"
export PIT_ADAPTER="$PWD/adapters/pitest.py"

cd /path/to/maven-project
mutator-exec --since HEAD --list --json -- python3 "$PIT_ADAPTER"
mutator-exec --since HEAD --cache-key local-v1 --json -- python3 "$PIT_ADAPTER"
mutator-exec --all --cache-key local-v1 --json -- python3 "$PIT_ADAPTER"
```

The example expects `src/main/java` with matching package paths, debug
line numbers and tests that already work with PIT. The fixture uses JUnit 4.
On cold discovery, even `--list` checks the original suite and runs PIT in
dry-run mode to enumerate bytecode mutations. Both goals share one Maven
invocation. If it fails, the adapter checks the original suite separately
to distinguish a baseline failure from a PIT error. Neither failure writes
to the cache. The ID includes the class,
method descriptor, mutator and instruction indexes. Method scopes span the
first through last mutation line for each overload. Edits outside known
scopes and changes to tests, resources or Maven settings select all candidates.

The adapter writes a temporary POM next to `pom.xml` to configure PIT's
`default-cli` execution. It requests XML in a private directory and disables
PIT score thresholds for discovery and execution. The host determines
the exit status from the selected verdicts. The original POM and its CI
thresholds stay unchanged. The module directory must be writable.

PIT narrows execution by class and excluded method names. Overloads, shared
method names and `--scope node` can cause PIT to execute additional mutations.
Only the requested IDs are reported or cached. The report's `run` counts
pending IDs. Both survivors and uncovered mutations count as misses.
Rotate `--cache-key` for changes to ignored files, resolved dependencies,
external test data or environment. Use `--all` to include callers outside the diff.

On a full cache hit with a standard Maven layout and `JAVA_HOME` set,
the adapter fingerprints the launcher, Maven core JAR, JDK release, Java
executable and runtime settings without launching a JVM. For custom startup
files or unrecognized layouts it still queries `mvn --version`.

## Add an external runner

Invoke `mutator-exec [options] -- PROGRAM [ARGS...]`. Use a trusted command.
The host launches a new process in the project root for each operation,
without a shell. Each process reads one JSON object from stdin, writes one
JSON object to stdout and exits successfully. Send diagnostics to stderr.
A nonzero process exit is a runner error. Include `protocol: 1` and the same
`op` string in every response.

| Operation | Additional request fields | Additional reply fields |
| --- | --- | --- |
| `describe` | None | `name`, `extension`, `globalPaths`, optional `baselineBeforeDiscovery` and `prefetchDiscovery` |
| `fingerprint` | None | `stamp` identifying the adapter implementation, toolchain and settings |
| `discover` | `workDir`, `jobs` | `records` with all candidate sites and optional `coveredBy` per site |
| `baseline` | `workDir`, `jobs` | `passed` boolean for the unmodified suite |
| `execute` | `workDir`, `jobs`, `ids`, `inventory` | `records` with the same site fields plus one `outcome` per requested ID |

A minimal discovery exchange uses the following objects.

```json
{"protocol":1,"op":"discover","workDir":"/tmp/work","jobs":2}
```

```json
{"protocol":1,"op":"discover","records":[
  {"id":"add#1","file":"src/add.toy","line":4,"end":4,"scope":[3,6],"operator":"replace","coveredBy":["test_add"]}
]}
```

- `name` is 1–80 ASCII letters, digits, underscores or hyphens. `extension`
  includes the dot. `globalPaths` lists project-relative files or directory
  prefixes ending in `/`. Changes to these inputs force full selection.
- A site has a unique nonempty ID, a canonical project-relative source path,
  a mutation span and an enclosing scope. All lines are one-based and
  inclusive. Use the mutation span for the scope if bounds are unknown.
  `coveredBy` is optional discovery evidence and appears in reports.
- `workDir` is a temporary directory shared by operations in one invocation.
  `jobs` is the requested worker limit. Set `baselineBeforeDiscovery` when
  discovery requires a passing suite or its coverage. A false `passed`
  returns exit 4. A preview never calls `execute`.
- With both `baselineBeforeDiscovery` and `prefetchDiscovery` enabled, a
  `baseline` request includes `discoveryPending: true` on a cold inventory.
  The adapter may prepare files under `workDir` for the following `discover`
  request. If the flag is absent, avoid precomputing the inventory.
- `inventory` contains the full discovered site list without coverage.
  It is available even when the inventory came from cache. `ids` contains
  only pending mutations. Return sites in any order with exactly one
  `outcome` of `CaughtMutant`, `MissedMutant`, `Unviable` or `Timeout`.
  Omit `coveredBy` on execution. The host rejects changed locations or
  operators, missing, extra and duplicate results.
- `--cache-key` enables [exact workspace reuse](../script-mutator/README.md#selection-reuse-and-exits).
  The host checks the workspace, command, description, job count, key and
  nonempty fingerprint before lookup and again before saving. A cache hit can
  skip discovery, baseline and execution. Only caught and missed verdicts
  are reusable. External coverage is informational and cannot justify reuse
  across edits.

## Native adapters

Use the Rust [Adapter and History traits](src/lib.rs) to integrate a
runner with custom cache invalidation or test scheduling. Supply a file policy,
discovery, per-candidate stamps, optional coverage, baseline and execution.
`execute` receives a read-only plan. It returns observations keyed by pending
ID. Only a caught mutation may name a killing test. `save` commits checked
verdicts and `emit` can add runner-specific statistics to the shared report.
The Rust adapter fingerprints covering tests, Go fingerprints package
dependencies and the script adapters use exact workspace snapshots.
