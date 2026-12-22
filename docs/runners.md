# Test runners

Mutator auto-detects Vitest 4.0.18 through 5.x, Vite+, native ESM Jest 30, and Bun 1.4+ in supported projects. Playwright Test requires explicit setup.

## Vitest

For an existing Vitest project with sources under `src/`, follow the [quick start](../README.md#quick-start). Use `--config <path>` to select a Vitest config file. Vitest 4.0 runs every test in each selected file. Vitest 4.1 and 5 can select individual tests by ID.

Cloudflare Workers tests can run alongside Node tests in the same `test.projects` config, including Workers without `nodejs_compat`. Mutator skips child process tracking in workerd because Workers cannot start child processes.

Mutator invalidates cached results when the root Vitest config, a project config or a dependency Vite records for either config changes. For Workers projects it also tracks `wrangler.jsonc`, `wrangler.json` and `wrangler.toml` in the project root. Custom Wrangler paths outside this set are not discovered automatically.

Mutator instruments inline projects, config files, directories and globs such as `packages/*` in `test.projects`. Vitest 5 also resolves projects declared in a nested config. With several projects, test IDs start with `[project]`. Projects added by a plugin at run time (`injectTestProjects`) are unsupported. Mutator stops the run if a project would run uninstrumented code.

## Vite+ (vite-plus)

A [Vite+](https://viteplus.dev/guide/test) project uses the Vitest adapter. Its `vite.config.ts` (`defineConfig` from `vite-plus`) makes `auto` pick Vitest, and so does an installed `vite-plus` when there is no config file. Run `mutator` as usual; no separate runner option or direct `vitest` dependency is needed.

The adapter resolves `vite-plus/test/node` from the project before `vitest/node`, matching `vp test`'s precedence. Its injected setup uses `vite-plus/test`, so it shares the project's runtime even when another Vitest version is installed. Test configuration stays in `vite.config.ts`, and tests can import from `vite-plus/test`. Persistent module caching is disabled for mutation sessions so every session collects its own mutants. Without `typescript` installed, mutants are type-checked with the `tsrs` that `vite-plus` brings for `vp check` (see [Type checking](configuration.md#type-checking)). Integration tests cover vite-plus 1.7.0 (Vitest 5.1.0) alongside standalone Vitest 5.1.0.

## Jest (experimental)

`--runner jest` (or `runner: 'jest'`; `auto`, the default, picks Jest when the root has a `jest.config.*` or a `jest` field in package.json and no Vitest config) runs the same pipeline on a Jest 30 project. Jest is resolved from the project root.

**Supported**

- Native ESM projects only (`"type": "module"`); Jest is run as `node --experimental-vm-modules`. CommonJS is not a target.
- JavaScript, and TypeScript without babel / ts-jest: with `transform: {}` the mutator strips types with Node's built-in `stripTypeScriptTypes` (erasable syntax only; set `extensionsToTreatAsEsm: ['.ts']`). A transformer configured by the project (babel-jest, a custom one, ...) is kept: target files are instrumented first and then handed to it.
- Per-test coverage, static (module-level) mutants, killed / survived verdicts, hit-limit and wall-clock timeouts, `--since`, result reuse, `-j`, `--typecheck`.
- Plugins given as module paths or package names (`plugins` / `--plugin`); the Jest transformer loads them in its own process. Plugin objects passed through the programmatic API are rejected for Jest.
- `--config <file>` / `jestConfig` selects the Jest config.

**How it differs from Vitest**

- Every dry run and every mutant run is a separate Jest process (killed with its process group on timeout). That costs Jest's start-up per mutant (about 0.2–0.3 s on a small project) instead of re-running in a warm in-memory Vite pipeline.
- Jest does not track dependencies on test helpers. After editing a helper, use `--full-dry-run` to collect all test coverage and refresh the selected mutants' verdicts.
- Not supported: Jest `projects`, `test.concurrent` (hits are attributed to whichever test runs), retried tests, JS config files that contain functions (the config is re-serialized as JSON), `.tsx` without a project transformer, Jest's own coverage while mutating.

## Bun (experimental)

`--runner bun` (or `runner: 'bun'`; `auto` picks Bun's test runner for a Bun project, one with a `bunfig.toml`, `bun.lock` or `bun.lockb` and neither a Vitest nor a Jest config or installation) runs the same pipeline with `bun test`. mutator itself runs on Node.js and starts `bun` from PATH (a `bun` devDependency works, as `node_modules/.bin` is on PATH).

For an ESM project with application code in `src/` and tests in `test/`, put these files in the project root and run `pnpm exec mutator`.

```ts
// mutator.config.ts
import { defineConfig } from '@mizchi/mutator';

export default defineConfig({
  runner: 'bun',
  include: ['src/**/*.ts'],
  bunConfig: 'bunfig.toml',
});
```

```toml
# bunfig.toml
[test]
root = "./test"
```

Use the `[test]` table shown above for discovery settings. In 0.5.0 the adapter can overlook the equivalent inline table `test = { root = "./test" }` and list tests outside that directory.

**Supported**

- Bun 1.4 or later (`bun test --isolate` is required), ESM JavaScript and TypeScript sources. Test files can import from `bun:test` (or from `vitest` / `@jest/globals`, which Bun maps to it).
- Per-test coverage, weak mutation, static (module-level) mutants, killed / survived verdicts, hit-limit and wall-clock timeouts, `--since`, result reuse (test helpers included: editing one re-collects the test files that loaded it), `-j`, `--typecheck`, `--kill-matrix`, child-process detection (`node:child_process` and `Bun.spawn`).
- Plugins as module paths or as objects: the sources are instrumented in the CLI process.
- `--bun-config <file>` / `bunConfig` selects the bunfig.toml (implies `--runner bun`). Its `[test] root`, `pathIgnorePatterns` and preload files are taken into account.

**How it works**

- The sources are instrumented once, in the CLI process. Every dry run and every mutant run is a separate `bun test --isolate` process with a preload that serves the instrumented sources through a runtime plugin, installs the mutant switch and attributes hits to the running test. Bun starts in milliseconds, so a mutant run of a small project takes a few tens of milliseconds.
- `--isolate` gives each test file a fresh global and module registry, so static mutants are attributed to every file that loads them. Dry runs use `--parallel` (up to `--max-workers` processes); mutants run in one process, killed with its process group on timeout.
- Bun's hooks receive no test context: tests are numbered in the order they start and paired with the tests of Bun's JUnit report, which lists them in declaration order. `test.concurrent`, retried tests or a count that does not match fall back to crediting the file's hits to each of its tests, which costs runs but not verdicts.
- Bun names a test whose title formats an Error (`%p`) with a source excerpt and stack frames. Test ids leave out those lines, which hold line numbers and absolute paths, and keep the rest of the name on one line.

**Not supported**

- CommonJS sources: Bun treats a runtime plugin's output as ESM, so tests of an instrumented CommonJS module fail in the baseline. Exclude them.
- Sources imported by a bunfig.toml preload: those preloads run before mutator's, so the modules they load are not mutated.
- `*_test.*` and `*_spec.*` files, which `bun test` collects, are tests and are excluded from the sources to mutate.

## Playwright (experimental)

Playwright Test support mutates browser code in an app served by a Vite dev server. It is **opt-in**: the default `runner: 'auto'` selects Vitest or Jest, and never starts Playwright just because `playwright.config.*` or `@playwright/test` is present. Enable it explicitly in `mutator.config.ts` as shown below.

> **Runtime warning:** Browser E2E mutation testing can take much longer than unit mutation testing. Each mutant run starts a separate Playwright Test process and executes the selected browser tests; browser startup and failing assertion waits add up. A large run can take many minutes or hours. Start with a small `include`, `--since`, sampling and a time budget. Estimates and ETA appear after the baseline and type checking; a time budget stops new runs, while in-flight runs finish.

**Runnable example:** The [Playwright source-coverage sample](../examples/playwright-source-coverage/README.md) includes a Vite app, two browser E2Es, complete configuration and a verification script. It checks source correspondence (including functions without mutants), cache reuse, test selection after an edit, and agreement between incremental and cold mutation results.

From a checkout of this repository:

```sh
pnpm install --frozen-lockfile
pnpm --dir examples/playwright-source-coverage exec playwright install chromium
pnpm --dir examples/playwright-source-coverage run verify
```

Verification uses a disposable copy and a free port, and saves its results and logs. The sample also provides `just verify` from its directory.

Install the adapter alongside the app's existing Vite and Playwright Test setup:

```sh
pnpm add -D @mizchi/mutator @mizchi/mutator-playwright
pnpm exec playwright install chromium
```

Add the plugin to the app's Vite config. It does nothing unless mutator starts the dev server:

```ts
// vite.config.ts
import { defineConfig } from 'vite'; // use 'vite-plus' in a Vite+ project
import { mutatorVite } from '@mizchi/mutator-playwright/vite';

export default defineConfig({ plugins: [mutatorVite()] });
```

Configure Playwright to start that dev server through `webServer`, and keep browser tests in a separate directory:

```ts
// playwright.config.ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  use: { baseURL: 'http://127.0.0.1:4173', browserName: 'chromium' },
  webServer: {
    command: 'pnpm exec vite --host 127.0.0.1 --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: false,
  },
});
```

For Vite+, use `pnpm exec vp dev --host 127.0.0.1 --port 4173 --strictPort` as the server command. Stop any dev server already using that URL before a mutation run. Keep the unit runner's include/exclude patterns from collecting `e2e/**` as unit tests (for example, set Vitest's `test.include` to `['test/**/*.test.ts']`).

Use the adapter's fixtures in the browser tests. Projects with custom fixtures can use `base.extend(mutatorFixtures)` instead:

```ts
// e2e/counter.spec.ts (adapt the selectors and assertions to your app)
import { expect, test } from '@mizchi/mutator-playwright';

test('increments the counter', async ({ page }) => {
  await page.goto('/');
  await page.locator('#count').click();
  await expect(page.locator('#count')).toHaveText('1');
});
```

Enable browser mutation testing explicitly:

```ts
// mutator.config.ts
import { defineConfig } from '@mizchi/mutator';

export default defineConfig({
  runner: 'playwright',
  playwrightConfig: 'playwright.config.ts',
  include: ['src/**/*.ts'],
  concurrency: 2,
  mutantsPerLine: 1,
  timeBudget: 300, // seconds; already-running tests may finish after the budget
});
```

```sh
pnpm exec playwright test          # establish a passing E2E baseline first
pnpm exec mutator                  # uses the explicit Playwright configuration above
pnpm exec mutator --since main     # later runs can focus on changed code
```

Sampling and the time budget leave unrun mutants `Pending`; raise or remove those limits for a full run. Increase concurrency only when the machine can afford more browsers. For a one-off explicit run, `--runner playwright` or `--playwright-config <file>` also enables the adapter. Without an explicit selection, browser mutation tests are never launched automatically.

**How it works**

- mutator starts the config's `webServer` itself, once per run, with the instrumentation enabled, and runs Playwright through a generated config (next to the project's, removed afterwards) that extends the project's without its `webServer`. Nothing must already listen on the server's url.
- The fixture adds an init script to each test's browser context: it activates the mutant and, in the dry run, records which mutants the test reaches. What a page records survives same-origin navigations (through `sessionStorage`), and every page and frame of the context is read when the test ends.
- Every test file is treated as depending on every mutated file, since the browser loads the sources, not the tests.
- Each dry run and mutant run is a `playwright test` process with `--retries=0` and mutator's reporter. By default dry runs use the project's workers and mutant runs use one worker and `--max-failures=1` unless `--kill-matrix`. Tests are selected by `file:line` and, with several projects, `--project` (test ids then start with `[project]`).
- In mutant runs an `expect` waits at most three times as long as the slowest selected test took in the dry run (at least 1 s, never longer than the config's): a mutant that breaks the page would otherwise cost the full expect timeout per assertion.
- Weak mutation, `--since`, result reuse, `-j`, `--kill-matrix` and `--typecheck` work as with Vitest. On the fixture app a mutant run takes about 1–2 s: a killed mutant mostly waits for its failing `expect`, and starting Playwright costs about 0.6 s per run (keeping Playwright's test-server across runs saved only 4%, so every run is a process).

**Optional source coverage (experimental, Chromium only)**

To discover which E2E executes each original source function, including functions with no mutation candidates, enable an additional dry-run collector:

```ts
// mutator.config.ts
import { defineConfig } from '@mizchi/mutator';

export default defineConfig({
  runner: 'playwright',
  playwrightSourceCoverage: true, // default false; additional CPU and memory cost
  include: ['src/**/*.ts', 'src/**/*.tsx'],
});
```

This uses Chromium's V8 execution ranges and the served modules' inline source maps with `sourcesContent`. Only sources in `include` are indexed, and their mapped content must match the files on disk. The snapshot's `sourceCoverage` maps `relative/file.ts#functionScopeId` to test ids; the existing `scopes` table stores source scope hashes. Partial dry runs replace the re-collected tests' observations and retain the others. `select-tests --since` and incremental dry-run planning can use these observations even when a function has no mutants. Changes also invalidate mutation verdicts from affected tests. The index records execution, not assertion quality.

This option adds collection and remapping work to **dry runs only**; mutant runs keep their existing probes. It requires Chromium projects. Multiple navigations can lose V8 coverage; popups, closed pages, frames, workers, missing maps and stale maps are also treated conservatively. Such tests appear in `sourceCoverageIncomplete` and remain candidates for affected sources. Unknown scopes and top-level dependencies keep the existing broad fallback. Source coverage never replaces the exact mutant probes or turns missing observations into a `NoCoverage` verdict.

See the [Playwright coverage benchmark](playwright-coverage-benchmark.md) for measured overhead and commands to reproduce it.

**Not supported (yet)**: dev servers other than Vite, a server not started through `webServer`, Node-side code run by the tests (API tests, component testing), coverage of pages closed before the test ends, and plugin objects (plugin modules reach the dev server; plugin objects cannot).
