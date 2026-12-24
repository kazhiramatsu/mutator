# Rust checks are opt-in. The regular pnpm workflow needs no Rust toolchain.
rust-check: rust-test rust-parity

rust-test:
    cargo fmt --all -- --check
    cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
    cargo test --workspace --locked

rust-parity:
    cargo build --locked -p mutator-core --example planner
    MUTATOR_RUST_CHECK=1 pnpm exec vitest run packages/core/test/plan.test.ts packages/core/test/diff.test.ts

# Requires cargo-mutants, cargo-nextest and LLVM coverage tools for the active rustc.
cargo-e2e:
    cargo test -p cargo-mutator --locked --features e2e --test cargo

# Run the embedded Go inventory helper and temporary-module integration tests.
go-e2e:
    test -z "$(gofmt -l crates/go-mutator/src/inventory.go)"
    go vet crates/go-mutator/src/inventory.go
    cargo test -p go-mutator --locked --features e2e --test go

# Compare incremental Gremlins execution against its unfiltered mutant runs.
gremlins-e2e:
    cargo test -p go-mutator --locked --features gremlins-e2e --test gremlins

# Requires python3 with mutmut 3.10.0 and pytest.
python-e2e:
    cargo test -p script-mutator --locked --features python-e2e --test adapters

# Requires PHP with Xdebug or PCOV and Composer. Installs the test project's dependencies.
php-e2e:
    php -l crates/script-mutator/src/infection_bridge.php
    cargo test -p script-mutator --locked --features php-e2e --test adapters

# Requires Java 21, Maven and Python 3. Runs PIT in a temporary single-module project.
pitest-e2e:
    cargo build --locked -p script-mutator --bin mutator-exec
    python3 -B adapters/test_pitest.py target/debug/mutator-exec
