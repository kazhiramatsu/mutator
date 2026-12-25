# mutator-core

An experimental Rust implementation of the incremental planner in `packages/core/src/plan.ts`.
It takes the runner's test inventory, mutant identities and coverage as data. The caller supplies
source analysis, instrumentation, test execution and snapshot storage.

## Select changed code

The `diff` module parses unified diffs and matches changed lines against a mutation
span or its enclosing function. The [cargo mutator](../cargo-mutator/README.md) adapter
uses half-open line ranges. For JavaScript offsets, use `line_ranges` to convert
one-based lines to UTF-16 offsets. The parser accepts incomplete hunks for inspection.
Validate counts and new-side contents before executing an external patch.

```rust
use mutator_core::diff::{Range, SelectMode, changed_lines, line_ranges, parse_unified_diff, selected};

let patch = "--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-old\n+new\n";
let file = &parse_unified_diff(patch)[0];
let edits = line_ranges("new\nbody", &changed_lines(file));
let node = Range { start: 4, end: 8 };
let scope = Range { start: 0, end: 8 };
assert!(selected(SelectMode::Scope, node, scope, &edits));
assert!(!selected(SelectMode::Node, node, scope, &edits));
```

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

For callers in other languages, see [planner interoperability](interop.md) for a Python
example, shared test cases and the proposed in-memory layout.

## Compare implementations

From the repository root, `just rust-check` runs both sets of checks. For a Rust-only checkout,
run `cargo test --workspace --locked`. The `planner` example reads one JSON request from stdin
for the parity tests. Only this test bridge expands the TypeScript call graph predicate into pairs.
The npm CLI continues to use TypeScript. This crate has no Node or test runner dependency.
