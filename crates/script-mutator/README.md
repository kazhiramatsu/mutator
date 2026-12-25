# Python and PHP mutation testing

These experimental commands select mutations with the Rust planner and run
the project's existing mutation tools. Each command operates on one project.
Build from the mutator repository and put the binaries on your path. The same crate provides [mutator-exec for external adapters](../mutator-adapter/README.md).

```sh
cargo build --release --locked -p script-mutator
export PATH="$PWD/target/release:$PATH"
```

## Python

Run from a project where `python3` can import both the application and its
test dependencies. The adapter uses [mutmut](https://mutmut.readthedocs.io/)
3.10.0 internals for mutation generation and source spans. It requires that
exact version and a platform with fork. CI uses Python 3.13.

```sh
python3 -m pip install mutmut==3.10.0 pytest
py-mutator --since origin/main --list --json
py-mutator --since origin/main --cache-key local-v1 -j 4
py-mutator --all --cache-key local-v1 --json
```

The adapter reads mutmut's project settings, including `source_paths`,
`also_copy` and pytest arguments. Use project-relative paths with a source
directory such as `src/`. Keep `mutate_only_covered_lines` disabled so discovery
does not depend on a previous coverage run. Make fixtures available to the
isolated test directory through `also_copy`. For example, a project with a
`src/` layout can use these settings in `pyproject.toml`.

```toml
[tool.pytest.ini_options]
pythonpath = ["src"]

[tool.mutmut]
source_paths = ["src/"]
also_copy = ["fixtures/"]
```

Discovery generates instrumented files and metadata in a temporary directory.
A preview does not run pytest. Before running pending IDs the adapter runs the
original pytest suite. Mutmut then uses the generated sources, collects test
associations and tests the requested mutants. No previous mutmut metadata or
test map is used. Ignore mutmut's own `mutants/` output in Git if you also run
its CLI directly.

## PHP

Use a Composer project with a configured PHPUnit suite and an Infection
configuration file in its root. CI tests PHP 8.4, PHPUnit 12.5.50 and
Infection 0.35.16. Configure PHPUnit's `<source>` and enable Xdebug or PCOV.

```sh
php-mutator --since origin/main --list --json
php-mutator --since origin/main --cache-key local-v1 -j 4
php-mutator --all --cache-key local-v1 --json
```

**A cold PHP preview runs PHPUnit after validating any supplied patch.**
The adapter writes its coverage XML and
JUnit reports to a temporary directory. It supplies those same reports to the
[Infection CLI](https://infection.github.io/guide/command-line-options.html)
for discovery and each batch, skipping duplicate initial tests. Discovery uses
`--dry-run --with-uncovered`. Its escaped statuses never become verdicts.
Infection's PHP parser supplies function and method boundaries. Pending IDs
are passed via repeated `--id` arguments, at most 512 per batch. Use the
native CLI to enforce project MSI thresholds.

## Selection, reuse and exits

- Default selection compares with HEAD. `--since REV` uses the merge base.
  `--diff FILE` validates a project-relative unified patch against files on
  disk before discovery, then checks it again during selection. A stale patch
  exits with code 5 before running the original suite, including on a cold
  preview. `--all` selects the entire inventory.
- Default scope selects changed functions or methods. `--scope node` selects
  source spans (start lines in Infection). As with the Rust and Go adapters,
  deletion ranges include adjacent lines. Changes to recognized tests,
  configuration or code outside known mutation scopes select all mutants.
  Use `--all` when a change can also affect callers or external data.
- `--cache-key KEY` opts into exact project reuse in a Git checkout. Ignore
  `.mutator/` in Git. A matching project, runner version, job count and key
  allow reuse of the inventory and previously caught or missed verdicts.
  Changing a tracked or non-ignored project input invalidates the snapshot.
  Rotate the key for changes to ignored fixtures, external dependencies,
  runtime settings and other inputs outside Git.
- `--json` prints the shared report. `run` counts pending IDs, including in
  previews. `reused` counts selected IDs with a cached verdict. Misses include
  survivors and mutations without covering tests. Results are suite-level,
  without per-test killer attribution. Type-check and syntax rejections are
  unviable. Timeouts and unviable results are retried on the next run.
- The adapter checks IDs and source locations against each batch before an
  atomic cache update. Runner errors or changed inputs abort the update.

| Exit | Meaning |
| --- | --- |
| 0 | Preview or completed without misses or timeouts |
| 1 | Usage, configuration or runner error |
| 2 | Missed mutations, including cached misses |
| 3 | Timeout |
| 4 | Original test suite failed |
| 5 | Invalid or stale external patch |
