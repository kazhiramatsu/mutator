# Configuration

## Config file

Place `mutator.config.ts` (or `.mts`, `.mjs`, `.js`, `.json`) in the project root, or pass `--config-file <path>` (`--config` is the Vitest config). Fields mirror the CLI flags. Precedence is CLI flags > config file > defaults. Paths are relative to the project root. Unknown keys and wrong types are errors (exit 1).

```ts
// mutator.config.ts (Node strips the types; no build step)
import { defineConfig } from '@mizchi/mutator';

export default defineConfig({
  include: ['src/**/*.ts'],
  exclude: ['src/generated/**'],
  scope: 'node',                          // 'node' | 'scope'
  concurrency: 4,
  runner: 'auto',                         // Vitest/Jest/Bun only; Playwright requires opt-in
  vitestConfig: 'vitest.config.ts',
  arid: { callees: ['metrics.*'] },       // or false (= --no-arid)
  experimentalCallgraph: false,
  fullDryRun: false,
  reporters: ['text', 'html'],            // text | json | html | agent | simplify | blob
  reportDir: '.mutator/report',
  thresholds: { high: 80, low: 60, break: 50 },
  failOnSurvived: false,
  typecheck: 'auto',                      // boolean | 'auto'
  typecheckTsconfig: 'tsconfig.mutants.json', // default: tsconfig.json
  mutantsPerLine: 1,                      // default: unlimited
  timeBudget: 600,                        // seconds; default: unlimited
  critical: ['src/auth/**'],              // every mutant here must be killed or accepted
  killMatrix: false,                      // run every covering test per mutant (slower)
});
```

```json
{
  "$schema": "./node_modules/@mizchi/mutator/schema/mutator.config.schema.json",
  "since": "origin/main",
  "thresholds": { "break": 60 }
}
```

Boolean flags accept a `--no-` prefix (`--no-fail-on-survived`) to override a config file value.

## Custom mutators (plugins)

The built-in mutators work without a plugin. A plugin module's default export can be a plugin, a mutator, or an array of them.

```ts
// mutators/fallbacks.ts
import { defineMutator, definePlugin } from '@mizchi/mutator';

export default definePlugin({
  name: 'fallbacks',
  mutators: [
    defineMutator({
      name: 'DropFallback',
      // Called for every runtime AST node (oxc ESTree); type positions are never visited.
      visit(node, ctx) {
        if (node.type === 'LogicalExpression' && node.operator === '??') {
          return [{ replacement: ctx.text(node.left) }]; // `a ?? b` -> `a`
        }
      },
    }),
  ],
  aridCallees: ['metrics.*'], // extra logging-like calls to suppress
});
```

```json
{ "plugins": ["./mutators/fallbacks.ts"], "excludedMutators": ["Regex"] }
```

Ignorers (like StrykerJS's) skip whole subtrees: every mutant under a node for which `shouldIgnore` returns a reason is reported as `Ignored` (`<ignorer>: <reason>`) and never run.

```ts
import { defineIgnorer } from '@mizchi/mutator';

export default defineIgnorer({
  name: 'invariant',
  shouldIgnore(node) {
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'invariant') {
      return 'assertion helper';
    }
  },
});
```

Plugins may export `ignorers` next to `mutators`. Disable comments take precedence over ignorers, and ignorers over arid suppression.

To check whether tests exercise explicit overrides, save this plugin as `mutators/defaults.ts` and pass `--plugin ./mutators/defaults.ts`.

```ts
import { nullishMutations } from '@mizchi/mutator';

export default nullishMutations({
  logicalOr: true,
  alwaysFallback: true,
});
```

Each option adds one rule for `??` expressions. For `options.capMs ?? 5000`, the following tests distinguish the two edits.

| Option | Mutator | Replacement | Example that kills it |
| --- | --- | --- | --- |
| `logicalOr` | `NullishToOr` | `options.capMs \|\| 5000` | Expect `0` when the caller passes `0`. |
| `alwaysFallback` | `AlwaysFallback` | `5000` | Expect `10` when the caller passes `10`. |

Both rules are off by default. The built-in `LogicalOperator` still tries `&&`. If each option has only one possible falsy value, set `skipFalsyDefaults: true` to omit `NullishToOr` edits for literal defaults of `0`, `0n`, `false` and `''`. Leave it off for mixed types or when `NaN` or signed zero matters.

For optional numeric fault models, create a plugin module:

```ts
// mutators/numeric.ts; enable with --plugin ./mutators/numeric.ts
import { numericMutations } from '@mizchi/mutator';

export default numericMutations({
  rounding: true, // Math.floor / ceil / round / trunc -> each other method
  constants: [{ from: 0.1, to: [0.08] }],
});
```

`MathRounding` and `NumericConstant` are independently enabled by these options and can also be excluded by name. Numeric replacements must be finite and are applied only to configured values, including negative values. They add first-order mutants; statement reordering and simultaneous edits are still outside this model. Compare the reported mutant counts and execution time when enabling a rule. A custom mutator factory that captures configuration in its closure should set the mutator's `cacheKey` to a serialization of that configuration, so changing it invalidates cached results.

A mutation replaces the visited node (or a `range` inside it) with text. Placement (mutation switching, parentheses, ASI), identity, disable comments and arid suppression are handled by the engine exactly as for built-in mutators; output that no longer parses is rejected with the mutator's name. Plugins can be relative paths or package names (published plugins must ship JavaScript: Node does not strip types under `node_modules`). Editing a plugin invalidates cached results. CLI: `--plugin <module>`, `--exclude-mutator <name>`.

## Weak mutation

For mutants whose original and mutated expressions are side-effect free (comparisons and arithmetic over identifiers, literals and `.length`, and conditions turned `true` / `false`), the dry run also records which tests reach the mutant with a *different value* (infection). A test that never infects a mutant cannot kill it, so those tests are not run; a covered mutant that no test infects is reported Survived without running at all — typically a boundary (`>=` → `>`) the tests never exercise. Probes re-evaluate only side-effect-free forms, with one known caveat: comparing or adding *objects* calls their `valueOf` / `toString` once more in dry runs. Disable with `--no-weak-mutation` / `weakMutation: false`.

## Type checking

Mutants of TypeScript files are type-checked with the project's own `typescript` before they run; those that introduce a new type error in their file become `CompileError`, are not run, and are excluded from the score (like StrykerJS's typescript-checker). The backend follows the installed version:

- TypeScript ≤ 6: the compiler API (LanguageService with in-memory overrides)
- TypeScript 7.0: the native API (`typescript/unstable/sync`) with a virtual file system, about 3–7× faster
- TypeScript ≥ 7.1: the snapshot API that replaced it (`typescript/sync`): each mutant is a one-file layer over the project's snapshot, with the same verdicts
- With the Bun runner, Bun's own checker (`bun check`, Bun 1.4+) finds the type errors instead when it bundles the project's TypeScript major (`bun -p process.versions.typescript`, 7 for Bun 1.4). Each mutated text is checked in memory as a sibling of its file that nothing imports, so one `Bun.build({ check: true })` checks many mutants. A build costs about the same whatever it holds, as Bun loads the whole program for each, so a build takes mutants up to 32 MB of their files' sources (a copy takes about 15 times its size in memory). A file in an import cycle (type-only imports included, from `bun check --explainFiles`) would be seen unmutated through the cycle, so its mutants are checked one by one at its own path instead, a build each. On a Bun project of 141 source files it checked 10,757 mutants in 9 s (in builds of 200 mutants, one at a time), with the same verdicts as the native API there (96 s). Equivalences (below) still come from the project's TypeScript.
- Bun's builds run in `bun` worker processes, one for every 8 cores and 8 GB of memory (at least one), as a build already keeps about 8 cores busy. The log shows how many builds and mutants are done every 10 s. Bun's checker can spin forever on some type errors (Bun 1.4.5, on an object assigned to a maplibre `LayerSpecification` with an invalid `type`: [oven-sh/bun#49748](https://github.com/oven-sh/bun/issues/49748)), so a build that takes over 60 s is stopped and its mutants are checked again in smaller builds (about √n mutants each, then one by one). A mutant whose own build takes over 60 s counts as one without type errors: it runs as a test, and an unchanged rerun reuses that verdict instead of waiting for Bun again. On a Next.js app of 833 source files, 75,109 mutants took 200 s, two minutes of it spent finding the one mutant that hangs; with builds of 200 mutants, one at a time, the check never finished.
- No `typescript` installed: the project's `tsrs` (a Rust port of TypeScript 7.1), or else the one a Vite+ project's `vite-plus` brings for `vp check` (a strict install keeps it out of the project's `node_modules`), through the same snapshot API (`tsrs/sync`). It finds type errors and proves equivalences like TypeScript, and was a little faster than TypeScript 7.0 and 7.1 on mutator's own checker tests. mutator started with Bun skips it, as its API runs only on Node.js.
- Neither: Bun's checker alone, with any runner, when `bun` is available. It proves no equivalences.
- mutator started with Bun (`bun node_modules/.bin/mutator`) and TypeScript ≥ 7: Bun's checker alone too, as the native API (the snapshot API too) runs only on Node.js. With a TypeScript major other than Bun's, type checking stops with an error; run mutator with Node.js instead.

With `typecheck: 'auto'`, no `--time-budget` and no Bun checker, the check runs on a worker thread alongside mutant execution instead of before it. Mutants are checked in batches of 25, in the order they start running, and each mutant waits only for its own batch. The check is faster per mutant than a run, so it stays ahead and a mutant that does not compile is still never run. On ufo (864 runs, 1046 mutants checked) this took the cold run from 34 s to 29 s. `--since` keeps the check that starts alongside the dry run, and `--time-budget` the check-first order it needs to stop on time.

`typecheck: 'auto'` (default) enables it when the tsconfig to check with (`tsconfig.json`, or the one `typecheckTsconfig` names) and one of those checkers are present, and otherwise prints `typecheck skipped: …` with the reason. A named tsconfig that does not exist is an error instead. `--no-typecheck` / `typecheck: false` disables it. Only the mutated file's diagnostics are compared, so a mutant whose error appears only in other files (e.g. through an inferred return type) is still run and judged by the tests.

Mutants are checked with `<root>/tsconfig.json`. `--typecheck-tsconfig <file>` / `typecheckTsconfig` names another one. A project whose tsconfig also checks code quality needs this: with `noUnusedLocals`, `noUnusedParameters` or `allowUnreachableCode: false`, a mutant that empties a body or turns a condition into `false` leaves a name unused or code unreachable, and becomes `CompileError` although it would run. Check mutants with a tsconfig that extends the project's without those options:

```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": { "noUnusedLocals": false, "noUnusedParameters": false, "allowUnreachableCode": true }
}
```

Type verdicts, including CompileError and equivalence decisions, are cached with the source and the compiler's observed files, configurations and resolution directories. Changes to imported declarations, previously missing imports or discovered source files invalidate this cache. Switching to another tsconfig, or a change to the effective one (the named one with `typecheckTsconfig`), including settings inherited through `extends`, also invalidates snapshot and checkpoint verdicts. Unchanged reruns can reuse type verdicts without starting the checker.

The same pass drops mutants the types prove equivalent, on both TypeScript backends, also when Bun's checker finds the type errors (not with Bun's checker alone): `a?.b` → `a.b` (and `a?.()` → `a()`, `a?.[k]` → `a[k]`) when the type of `a` excludes `null` and `undefined`. They are reported `Ignored` with `statusReason: equivalent: a is never nullish`, are not run, stay outside the score and `--fail-on-survived`, and the summary counts them (`equivalent by types: N`). This needs both `strictNullChecks` (or `strict`) and `noUncheckedIndexedAccess`: without the latter `xs[0]` is typed `string` but is `undefined` for `[]`, and on ufo all four mutants of that kind were killed. Types can still be wrong (a cast, an `any` assigned to a typed variable, a test passing `undefined as any`, `globalThis.process` in a browser); a dropped mutant is then one a test could have killed. `??` mutants are not dropped: the `??` → `&&` mutant differs whenever the left side is truthy. Mutants that would otherwise run or be decided by weak mutation are considered, and so are `NoCoverage` ones in scope: a mutant no test reaches but that does not compile is a `CompileError`, not a gap to close.
