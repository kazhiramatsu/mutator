# Calling the planner from other languages

Use the [planner fixtures](tests/fixtures/plan.json) to check a client or binding.
Each case contains a logical `input` and the `expected` decisions in mutant order.
Rust checks these cases with `cargo test --locked -p mutator-core`.

The caller owns the inventory, snapshot and test execution. The planner receives
one batch and returns one decision per mutant. For the opposite direction, where
Rust drives an external test runner, use the [adapter protocol](../mutator-adapter/README.md#add-an-external-runner).

## Reference call

The development [planner example](examples/planner.rs) accepts one UTF-8 JSON
request on stdin and writes a JSON array to stdout for `op: "plan"`. Build it
from the repository root with `cargo build --locked -p mutator-core --example planner`.
This example is an experimental reference for comparing implementations.

```python
import json
import subprocess
from pathlib import Path

cases = Path("crates/mutator-core/tests/fixtures/plan.json")
for case in json.loads(cases.read_bytes()):
    request = {"op": "plan", "input": case["input"]}
    reply = subprocess.run(
        ["target/debug/examples/planner"],
        input=json.dumps(request).encode("utf-8"),
        stdout=subprocess.PIPE,
        check=True,
    )
    assert json.loads(reply.stdout) == case["expected"], case["name"]
```

## What every binding must preserve

- Keep the current test inventory separate from the dictionary of all referenced
  IDs. A removed test can invalidate a result even though it cannot run.
- Distinguish missing coverage from a measured empty map. The last two fixtures
  differ only in this field. Similarly, missing static tests default to all
  current tests, while an explicit empty list contributes none.
- Keep test ID strings exact. Resolve final ordering ties by UTF-16 code units.
  The first fixture places U+1F600 before U+E000, opposite to code point order.
  Keep durations in binary64 milliseconds. Use the planner's timeout directly.
- A `reuse` decision points to a zero-based index in `previous.results`. Preserve
  the caller's original metadata and clear the matrix flag when `dropMatrix` is
  true. In the first fixture mutant 2 reuses result 0 after a test was removed.
- Treat a failed call or invalid response as an error. Never infer zero pending
  mutants from an incomplete reply.

## Proposed layout for bulk calls

This design leaves the JSON example and snapshot format unchanged. The packed
layout and native bindings are experimental design work. No stable ABI exists yet.

Assign each distinct test ID a request-local `u32`. Use one dictionary across
the current and previous data. Remap persisted indices by name when dictionaries
differ. Derive the UTF-16 sort rank once per dictionary, independently of index
assignment. Bindings can pass a dictionary once and let Rust compute those ranks.

Represent variable-length lists as two flat `u32` arrays. Row `i` is the slice
`ids[offsets[i]..offsets[i+1]]`. For the first fixture, one possible dictionary
is `["\ue000", "😀", "removed"]`, with sort ranks `[2, 1, 0]`.

| Column | Row order | Offsets | IDs |
| --- | --- | --- | --- |
| Current coverage | Current mutants | `[0, 3, 3, 4]` | `[0, 1, 0, 1]` |
| Previous coverage | Previous results | `[0, 2]` | `[1, 2]` |
| Ordered tests to run | Current mutants | `[0, 2, 2, 2]` | `[1, 0]` |

Carry coverage presence separately and keep a decision tag per output row.
For `n` rows, require `n + 1` nondecreasing offsets starting at zero and
ending at the ID count. Check each ID against the dictionary size before use.

Keep the same logical contract for subprocesses, C callers and WebAssembly.
A binary transport should version its frames independently of the runner
protocol, use little-endian fixed-width values and reject unsupported versions
or overflowing lengths. A native wrapper should borrow input buffers only for
the call and provide an explicit release operation for Rust-owned output.
Keep Rust collection layouts, host callbacks and runtime objects inside their
respective runtimes. Pass optional scope relations as data when available.
