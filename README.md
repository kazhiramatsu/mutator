# mutator

Run mutation tests on changed JavaScript and TypeScript code. Mutator uses per-test coverage and cached verdicts to keep reruns fast. It supports Vitest 4.0.18 through 5.x and Vite+, along with experimental adapters for native ESM Jest 30, Bun 1.4+, and Playwright Test with a Vite dev server.

Experimental command-line adapters for [Go](crates/go-mutator/README.md), [Rust](crates/cargo-mutator/README.md), [Python](crates/script-mutator/README.md#python), [PHP](crates/script-mutator/README.md#php) and [Java with PIT](crates/mutator-adapter/README.md#java-with-pit) share the incremental planner. Build these tools from source with Cargo. Add another runner through the [JSON adapter protocol](crates/mutator-adapter/README.md#add-an-external-runner).

## Installation

Mutator requires Node.js 24 or later. Add it as a development dependency in a project with a [supported test runner](docs/runners.md).

```sh
pnpm add -D @mizchi/mutator
```

## Quick start

Run Mutator from the project root once your tests pass. With an auto-detected runner and sources under `src/`, no flags or config file are needed.

```sh
pnpm exec mutator
```

The run reports how many mutants your tests caught and lists which ones survived. Mutator saves verdicts to `.mutator/snapshot.json` and reuses them later. Pass a Git ref such as `origin/main` to test only the changes in a branch.

```sh
pnpm exec mutator --since origin/main
```

Pass `--include 'lib/**/*.ts'` if your sources live outside `src/`. Put recurring settings in [`mutator.config.ts`](docs/configuration.md#config-file).

## CI (pull requests)

Add this step to a pull-request workflow after checking out the repo, setting up Node.js, and installing the project's test dependencies.

```yaml
- uses: mizchi/mutator@v0.5.15
```

The Action tests the diff against the PR base commit and caches `.mutator/`. With sources under `src/` and an auto-detected runner, it works without Action inputs or a Mutator config file. See the [GitHub Actions guide](docs/github-action.md) for a complete workflow, input examples, and a sharded setup.

## Documentation

| Task | Guide |
| --- | --- |
| Run on a diff, watch changes or limit a large run | [Command-line guide](docs/cli.md) |
| Configure source globs, plugins or type checking | [Configuration](docs/configuration.md) |
| Set up Vitest, Vite+, Jest, Bun, or Playwright | [Test runners](docs/runners.md) |
| Read reports, set quality gates or use the agent skills | [Reports and quality gates](docs/reports.md) |
| Prioritize tests with polyproctor or another scheduler | [Selection JSON and Node API](docs/reports.md#test-schedulers-and-polyproctor) |
| Compare with StrykerJS or reproduce the benchmarks | [Comparison](docs/comparison.md) and [benchmark results](docs/benchmark.md) |

### Vite+ (vite-plus)

The Vitest adapter auto-detects Vite+ projects. See the [Vite+ setup notes](docs/runners.md#vite-vite-plus).

### Playwright (experimental)

The Playwright adapter requires a Vite dev server and explicit opt-in. See the [Playwright setup guide](docs/runners.md#playwright-experimental) and the [runnable example](examples/playwright-source-coverage/README.md).

## Packages

| package | role |
|---|---|
| `@mizchi/test-impact` | Standalone CLI and Node API for selecting affected tests from source dependencies and per-test Chromium coverage. |
| `@mizchi/mutator-core` | pure library: `instrument`, mutators, identity, diff parsing / selection, reuse planner, the runner `Session` contract. No fs / runner dependency. |
| `@mizchi/mutator-vitest` | Vite plugin + Vitest session (dry run with coverage, run a mutant against selected tests). |
| `@mizchi/mutator-jest` | Jest session (experimental, native ESM): wrapper transformer, setup files, one Jest process per run. |
| `@mizchi/mutator-bun` | Bun session (experimental): sources instrumented in the CLI process, a preload serving them to `bun test --isolate`, one Bun process per run. |
| `@mizchi/mutator-playwright` | Playwright session (experimental): Vite plugin for the dev server, test fixture for the page, one Playwright process per run. |
| `@mizchi/mutator-typecheck` | type-checks mutants with the project's own TypeScript (compiler API for 6, native API for 7), or without it, with tsrs (the one Vite+ brings, too) or Bun's checker, so that ill-typed ones are reported as `CompileError`, and those the types prove equivalent as `Ignored`, without running. |
| `@mizchi/mutator` | CLI / orchestration: git, snapshot, report. |

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks and releases, or read the [design notes](docs/design.md).

## License

[MIT](LICENSE).
