# Contributing to Mutator

Use Node.js 24 or later and the pnpm version declared in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm exec tsc -p .
pnpm exec vitest run
```

Run `pnpm run pack-smoke --install-browser` for changes to a runner or the published packages. It installs the packed dependencies in consumer projects and checks that each runner can detect mutants. For instrumentation changes, `node scripts/robustness.ts <dir>...` checks whether the generated code parses. The [design notes](docs/design.md) describe the runner and snapshot contracts.

In a pull request, describe the failing behavior and how you verified the fix. Use a Conventional Commit subject so the change appears in the release changelog.

## Rust planner

Work on the [experimental Rust core](crates/mutator-core/README.md) with the pinned Rust toolchain and Node.js 24+. Run `just rust-check` to check formatting, run Clippy and Rust tests, then compare planning and diff selection with TypeScript. Run `just rust-parity` for the comparison alone. The standard pnpm tasks still work without Rust.

For [cargo mutator](crates/cargo-mutator/README.md), install cargo-mutants 27.1.0, cargo-nextest 0.9.138 and matching LLVM tools (`rustup component add llvm-tools-preview`), then run `just cargo-e2e`. It compares selection with `cargo mutants --in-diff` and checks reuse, detection by individual tests, switched versus ordinary verdicts and fallback to doctests in temporary Git workspaces.

For [go-mutator](crates/go-mutator/README.md), install Go and run `just go-e2e`. This checks the embedded Go inventory helper and compares isolated and switched mutations in temporary modules. With Go 1.27 and Gremlins v0.10.1 on PATH, run `just gremlins-e2e` to compare incremental execution with Gremlins' full package suites. Run all adapter suites after changes to the shared runner or adapter driver.

For the [Python and PHP adapters](crates/script-mutator/README.md), run `just python-e2e` with mutmut 3.10.0 and pytest on Python 3.13. Run `just php-e2e` with PHP 8.4, Xdebug or PCOV and Composer. The latter installs Infection and PHPUnit in a temporary project. Both tests compare IDs and outcomes with a direct run of the corresponding tool.

The [external adapter tests](crates/script-mutator/tests/external.rs) use Python 3 during `just rust-check`. Run `just pitest-e2e` with Maven, Java 21 and Python 3 to compare the [Java adapter](crates/mutator-adapter/README.md#java-with-pit) with a full PIT run in a temporary Maven project.

## Publish a patch release

1. Set the same version in all eight `packages/*/package.json` files. Add `.github/releases/v<version>.md` with an upgrade example, cache migration details, and known limitations when relevant.
2. Generate the new changelog section from the commits since the last release. Use an authenticated GitHub CLI session so git-cliff can credit contributors.

   ```sh
   version=0.5.6
   GITHUB_TOKEN="$(gh auth token)" git-cliff --unreleased --tag "v$version" --prepend CHANGELOG.md
   ```

3. Merge the release pull request after its Linux and Windows checks pass. Create a new `v<version>` tag at the merged commit and push the tag. Tags are immutable. If the publish job needs a retry, rerun the same workflow at the same tag. If the source needs another fix, use the next patch version.
4. The [release workflow](.github/workflows/release.yml) verifies the tagged revision on Linux and Windows, checks that the package versions match the tag, and publishes the pnpm tarballs using [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/). It creates the GitHub Release with the version summary and changelog. Verify that all eight npm versions are available and carry provenance.
5. To list the Action, edit the GitHub Release, select **Publish this Action to the GitHub Marketplace**, and save the release. Verify that the Marketplace listing shows the new version. [GitHub Marketplace publishing requirements](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/publish-in-github-marketplace)

Each package's npm Trusted Publisher points to `mizchi/mutator` and `release.yml`. Keep that filename when editing the workflow. Pin the repository's GitHub Action to a full version and update the pin when upgrading.

## Try jev-lint on this repository

With `OPENROUTER_API_KEY` set, run the free Decider trial from the repository root:

```sh
npx -y jev-lint --no-config --model openrouter:perplexity/pplx-decider-v1.3:free
```

After confirmation, jev-lint uses up to 64 tracked filenames to suggest rules, prints the starter YAML, then lints up to three files (32 KiB total). For ongoing reviews and CI, we strongly recommend Jev with `TYPESAFE_API_KEY`, since the rule thresholds are calibrated on Jev.
