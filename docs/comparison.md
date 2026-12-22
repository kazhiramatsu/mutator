# Compared with StrykerJS

Mutator and StrykerJS use mutation switching, per-test coverage, and the same report format for JavaScript and TypeScript. Mutator focuses on fast reruns as code changes. [StrykerJS](https://stryker-mutator.io/)

## Speed

The table gives the mean wall-clock time in seconds over two runs on five TypeScript libraries tested with Vitest. The benchmarks ran on an Apple M3 Pro on 2026-11-24 with StrykerJS 10 (`coverageAnalysis: "perTest"`) and mutator at `79f4771`. [Benchmark method](benchmark.md)

| project | mutants (mutator / Stryker) | first run | rerun, no change | rerun after a one-line edit (mutator `--since` / Stryker `--incremental`) |
|---|---|---|---|---|
| defu | 107 / 103 | **2.81** / 3.05 | **0.38** / 1.08 | **1.13** / 1.29 |
| scule | 154 / 81 | 4.50 / **2.81** | **0.34** / 1.17 | 1.27 / **1.17** |
| cookie-es | 730 / 725 | 13.0 / **11.9** | **0.34** / 1.43 | **1.11** / 1.64 |
| pathe | 551 / 524 | 15.2 / **9.50** | **0.39** / 2.51 | **1.45** / 2.59 |
| ufo | 1136 / 1011 | 33.9 / **19.7** | **0.42** / 1.80 | **1.86** / 2.03 |

- **Reruns:** 3–6x faster with no change, and up to 1.8x faster after an edit (scule is within 0.1 s). `--since` also reports only the diff, where Stryker reports the whole project.
- **First runs are slower** on four projects (scule, cookie-es, pathe, ufo), up to 1.7x on ufo and pathe. Running the type check alongside execution cut 10–20% from defu, scule, cookie-es and pathe; ufo did not gain. The rest is the fixed cost of each mutant run, a fresh worker per run.
- **Verdicts:** on the mutants both tools generate, they differ on 0–5 per project. The scores on those shared mutants are within 1 point.
- **Versions:** StrykerJS ran on Vitest 4.1.5 (StrykerJS 10's Vitest runner does not work with Vitest 5), mutator on Vitest 5.1.1. Mutator sets differ, so totals and overall scores are not comparable.
- **mootant 0.2.0** is in the same benchmark. It is faster than mutator on cold runs of three projects (defu, cookie-es, ufo) and on `--since`, and generates the fewest mutants. See [the details](benchmark.md#latest-run-2026-11-24-mutator-strykerjs-and-mootant).

Where the speed comes from:

- **No sandbox.** Sources are instrumented in memory by a Vite transform inside warm Vitest instances; StrykerJS by default copies the project into a sandbox and starts its runners for every run.
- **Reuse by function.** A mutant's identity does not depend on its position, and its result is cached with the hash of its enclosing function and its covering tests. A rerun with no change runs nothing; after an edit only the edited functions' mutants run, plus those whose covering tests changed. The coverage run also skips test files the change cannot affect.
- **Diff mode.** `--since <ref>` runs and reports only the mutants in `git diff <ref>`.
- **Fewer runs.** Weak mutation decides covered mutants that no test reaches with a different value as Survived without running them, and mutants that do not type-check are dropped before any test runs (StrykerJS has an optional TypeScript checker for the latter).

## Differences

| | mutator | StrykerJS |
|---|---|---|
| test runners | Vitest 4.0.18 through 5.x, plus experimental support for Jest 30 in native ESM mode, `bun test` (Bun 1.4+) and Playwright Test for browser code served by Vite | Jest, Vitest, Mocha, Jasmine, Karma, Cucumber, Tap, any command |
| scope of a run | the whole project, or only `git diff <ref>` (`--since`) | `mutate` globs (with line ranges); `--incremental` reuses unchanged results but reports everything |
| undetected mutants | split by where the tests stopped short: not detected, not infected, not reached (with a fix for each) | Survived, NoCoverage |
| equivalent mutants | `mutator accept <key>` (keyed, outside the source, reported when stale) and `?.` proven unneeded by types; disable comments | disable comments (`// Stryker disable`, also honoured by mutator) |
| a test file failing to load under a mutant | detected | Survived (StrykerJS 10's Vitest runner) |
| mutators | 20, including function return values by type, call statement removal, a dropped `await` and a dropped regex flag, plus 2 opt-in (`--enable-mutator`: ArrayElement, ObjectProperty); logging-only code is skipped (arid) | its own set, including `switch` case removal and a richer regex mutator; skips everything under `as` casts |
| beyond the score | critical regions, `--kill-matrix` (redundant tests), `--reporter simplify` (code no test needs), `select-tests` (tests a change can break), `--reporter agent` and agent skills, a GitHub Action with a cached snapshot | Stryker Dashboard, plugins for many runners and checkers |
| reports | mutation-testing-elements JSON and HTML (the format StrykerJS emits), text, GitHub annotations | mutation-testing-elements HTML / JSON, progress, dashboard |
| maturity | 0.x | stable, widely used |

Choose StrykerJS for a test runner mutator does not support (Mocha, Karma, Jasmine, CommonJS Jest), for the Stryker Dashboard, or for a long-established tool. Choose mutator for Vitest projects where mutation testing should run on every change, in CI or by a coding agent.
