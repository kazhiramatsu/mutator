# mutator-core

An experimental Rust implementation of the incremental planner in `packages/core/src/plan.ts`.
It takes the runner's test inventory, mutant identities and coverage as data. The caller supplies
source analysis, instrumentation, test execution and snapshot storage.

## Plan a run

The following example uses JSON to construct a typed input. The planner itself runs in memory.

```rust
use mutator_core::{Decision, PlanInput, plan};

let input: PlanInput = serde_json::from_str(r#"{
    "toolVersion": "1", "envHash": "local", "staticKeys": [],
    "mutants": [{"key":"m", "file":"math.ts", "scope":{"id":"add","hash":"h"}}],
    "tests": [{"id":"adds", "fingerprint":"t1", "durationMs":10}],
    "coverage": {"m":["adds"]}
}"#).unwrap();
assert_eq!(plan(&input), [Decision::Run {
    tests: vec!["adds"], is_static: false, timeout_ms: 5015.0,
}]);
```

- `plan` returns one decision per mutant in input order. A reuse decision points into
  `previous.results` so the caller can retain all original metadata. When `drop_matrix` is true,
  clear the result's `matrix` flag before saving it. A tool or environment mismatch invalidates the snapshot.
- `plan_with_related` accepts an optional optimization as a predicate over two `file#scope` keys.
  Use `plan` when a call graph cannot account for dependencies through test code.
- `merge_coverage` combines unchanged hits with newly measured ones. Pass a validated snapshot
  and include removed tests among the IDs to discard. Set `input.coverage = Some(merged)`.
  Use `None` when coverage was unavailable. An empty map means the measurement found no hits.

## Compare implementations

From the repository root, `just rust-check` runs both sets of checks. For a Rust-only checkout,
run `cargo test --workspace --locked`. The `planner` example reads one JSON request from stdin
for the parity tests. Only this test bridge expands the TypeScript call graph predicate into pairs.
The npm CLI continues to use TypeScript. This crate has no Node or test runner dependency.
