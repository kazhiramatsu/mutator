# GitHub Actions

## Add the workflow

The action runs mutation tests on a pull request's diff and caches `.mutator/` between runs. Set up Node.js 24 or later and install the project's test dependencies first. With sources under `src/` and an auto-detected test runner, it needs no `with:` inputs, `mutator.config.*` file, or project dependency on `@mizchi/mutator`.

Save this workflow as `.github/workflows/mutation.yml`. The example uses npm and assumes a committed `package-lock.json`. If you use pnpm or another package manager, copy the dependency setup from your test workflow.

```yaml
name: Mutation testing

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  mutation:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci
      - uses: mizchi/mutator@v0.5.7
```

On pull requests, Mutator fetches the base commit if needed and tests the diff. Pushes to `main` default to a full run that warms the cache. The workflow log prints the mutation score. Undetected mutants appear as annotations.

## Set inputs

Use `with:` to set the source paths, time budget, and score gate in the workflow.

```yaml
- uses: mizchi/mutator@v0.5.7
  with:
    include: |
      lib/**/*.ts
      app/**/*.tsx
    exclude: '**/generated/**'
    time-budget: '600'
    threshold-break: '60'
```

Supplied inputs are passed as CLI flags and override the matching `mutator.config.*` values. Omitted mutation options fall back to the project's config or CLI defaults. `args` comes last. Scalar CLI flags in `args` take precedence, and repeatable flags add entries.

In a monorepo, set `working-directory` to the package path relative to the checkout root and install its dependencies before this step. Playwright requires the [browser runner setup](runners.md#playwright-experimental).

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `since` | the pull request's base commit | `--since` ref. Outside pull requests the default is a full run; pass `${{ github.event.before }}` on pushes to run only the pushed commits. |
| `runner` | CLI config or `auto` | `auto`, `vitest` (also Vite+), `jest`, `bun`, or `playwright` |
| `include` | CLI config or supported sources under `src/` | source globs, one per line, relative to `working-directory` |
| `exclude` | CLI config and built-in exclusions | additional source globs, one per line, relative to `working-directory` |
| `time-budget` | CLI config or unlimited | time budget in seconds for starting mutants |
| `threshold-break` | CLI config or disabled | minimum mutation score from `0` to `100` |
| `fail-on-survived` | CLI config or `false` | set `true` to fail when mutants survive, or `false` to override the config |
| `args` | | extra command-line arguments |
| `shard` | | one-based `INDEX/COUNT`, e.g. `${{ matrix.shard }}/4`; passes `--shard` and isolates the Actions cache |
| `working-directory` | `.` | project root |
| `cache` | `true` | restore and save `.mutator/` (this ref first, then the base branch) |
| `command` | `node_modules/.bin/mutator`, else `npx @mizchi/mutator@<version>` | how to run the CLI |
| `version` | `latest` | version for the `npx` fallback |

## Cache and annotations

The action saves the snapshot even if the run fails the quality gate. Pull requests can restore compatible snapshots from the base branch. Snapshots store paths relative to the project root, so a restored cache works in another checkout directory. GitHub Actions reports undetected mutants as warning annotations on the diff, titled by each kind of gap. Unreached mutants are annotated in diff mode.

## Run the CLI directly

To run the CLI in a `pull_request` workflow, add `@mizchi/mutator` as a project dependency. Run the CLI step after your Node.js and dependency setup.

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0            # --since needs the base commit
- uses: actions/cache@v4
  with:
    path: .mutator
    key: mutator-${{ github.base_ref }}-${{ github.sha }}
    restore-keys: mutator-${{ github.base_ref }}-
- run: npx mutator --since origin/${{ github.base_ref }} --fail-on-survived
```

## Shard the workflow

The `shard` input gives each job its own cache and report directory. Keep the options identical across shards and set `fail-fast: false` so every shard finishes and uploads its report. The `report` job merges the shards into one score and one HTML report. Replace the `jobs` block in the first example with the jobs below. See [how sharding affects scores and gates](cli.md#shard-a-run). This needs a mutator version with `merge-reports` among the project's dependencies: all jobs run that one.

```yaml
jobs:
  mutation:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3, 4]
    env:
      CI: true
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - uses: mizchi/mutator@v0.5.7
        with:
          shard: ${{ matrix.shard }}/4
          fail-on-survived: 'true'
          args: --reporter text --reporter json --reporter blob
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: ${{ !cancelled() }}
        with:
          name: mutation-shard-${{ matrix.shard }}
          path: .mutator/report/shard-${{ matrix.shard }}-of-4/
          include-hidden-files: true
  report:
    needs: mutation
    if: ${{ !cancelled() }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          pattern: mutation-shard-*
          path: .mutator/report
      - run: npx mutator merge-reports --reporter text --reporter html --threshold-break 60
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: ${{ !cancelled() }}
        with:
          name: mutation-report
          path: .mutator/report/index.html
          include-hidden-files: true
```

Each shard also restores the unsharded cache of the branch. If the dry run is a large part of a shard's time, add a job that collects it once, and let the shards wait for it:

```yaml
jobs:
  dry-run:
    runs-on: ubuntu-latest
    env:
      CI: true
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - uses: mizchi/mutator@v0.5.7
        with:
          args: --dry-run-only
  mutation:
    needs: dry-run
    # As above.
```

This needs `--dry-run-only` in the project's mutator, and an Action version that restores both caches; older versions restore only the shard's own. Give both jobs the same options and the same `env`: a test file that lists every environment variable, e.g. by starting a child process without `env`, is collected again where the variables differ.
