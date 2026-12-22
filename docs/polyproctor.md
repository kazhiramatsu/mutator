# Mutation evidence for polyproctor

**Status** · Opt-in on Node.js 24+. The versioned report and Node API ship in mutator 0.5.13. The exact-edit comparison below runs only in the benchmark.

The [paired history experiment](#paired-history-experiment) found the largest change on a first run of polyproctor. A prior detection often brought the first observed failure forward. With retries enabled, producing the report on demand still delayed confirmation.

## Tracking issues

- [mutator #123](https://github.com/mizchi/mutator/issues/123) tracks the versioned selection report, JSON Schema and Node API.
- [polyproctor #15](https://github.com/mizchi/polyproctor/issues/15) tracks fail-first ordering and the time to first confirmed failure.

Two tests can run the same function while only one checks its result. We want to learn whether previous mutation detections help a scheduler find a real failure sooner. The cost of producing the hints counts toward that time.

This follows [mutator #6](https://github.com/mizchi/mutator/issues/6). Keep the existing work on [fail-first estimates](https://github.com/mizchi/polyproctor/issues/4), [coverage and selection](https://github.com/mizchi/polyproctor/issues/7) and [mutation testing of polyproctor itself](https://github.com/mizchi/polyproctor/issues/12) in their own issues.

| Priority | Owner | Acceptance |
| --- | --- | --- |
| P0 | mutator | Ship the v1 JSON Schema and Node API together. Verify the packed CLI and API agree for a real snapshot. Check static fallback, early exit, full matrices, multiple projects, file-only failures and deleted tests. |
| P0 | polyproctor | Land the opt-in reader alongside the existing mutation job. Test legacy input, v1, unknown versions, identical paths in different suites, empty evidence and unchanged selection. |
| P1 | polyproctor | Count matching files, opportunities to break a tie and actual final-plan changes. Replay real fixes with frozen history and full-suite controls. Publish paired ranks, verdict times and passing-run costs, including zero-effect cases. |
| P1 | both | Compare the full cost of producing a report on demand with a previously generated report. Keep generation off the default CI path until a net benefit is measured. |
| P2 | mutator | If real changes offer enough opportunities, evaluate per-file matches to individual past mutations. Preserve the original counterexamples and measure the extra cost before extending v1. |

P0 can ship independently of the experiment. A default-on recommendation needs P1. A second language can reuse the boundaries below once its runner can attribute a detection to a scheduled unit.

The legacy reader lets either side land first. Polyproctor's [own mutation tests](https://github.com/mizchi/polyproctor/commit/78bbdb27625a34e4ef064ee1d7f053bbd33083a4) use a [Vitest setup](https://github.com/mizchi/polyproctor/blob/78bbdb27625a34e4ef064ee1d7f053bbd33083a4/mutation/vitest.config.ts) and a Node test shim. Its regular suite uses `--config proctor.self.json` and accepts `--mutator-selection self=FILE`.

## Responsibilities

1. **Record**. Mutator runs the baseline and keeps its snapshot private. A regular run can stop on the first failure. A periodic `--kill-matrix` run provides more attribution. Polyproctor separately records coverage, costs and real failures.
2. **Select**. At the edited checkout, read the baseline before refreshing it with the edit. Generate [selection JSON](reports.md#test-schedulers-and-polyproctor) from the suite's working directory. Polyproctor uses its own per-test source history for `--affected`. The two tools can legitimately have different baselines.
3. **Join**. Intersect the detecting files with the units already selected by polyproctor, using the suite name from the flag and the normalized path relative to that suite's working directory. Ignore unmatched files. For a partially selected file the detector might be outside the selected tests. Keep the original test filter.
4. **Order**. In fail-first order, compare the usual risk class and failure probability per unit time, or duration for the remaining units. Only a tie can prefer a detecting file. Repeated detections give the same preference as one. Parallel planning can still choose another order.
5. **Learn**. Only real test attempts feed polyproctor's risk, duration, retry and flaky histories. A mutant failing in an isolated measurement creates no ordinary failure record.

### Data contract

The [schema](../packages/cli/schema/selection.schema.json) and [producer](../packages/cli/src/select-tests.ts) define the report. `detections` groups by `(source, scopeId, file)`. A mutant detected by two tests in the same file adds one to `kills`. The subset `fullMatrixKills` requires complete test attribution. A file-only kill adds no named killer. A timeout, runtime error or pending mutant supplies no positive evidence.

| Input | Consumer behavior |
| --- | --- |
| No flag | Run the ordinary planner. |
| Unversioned report from mutator 0.5.12 | Read `killers[].file` for positive kill counts. |
| v1 with `basis: snapshot` | Read `detections[].file` for positive kill counts. Never parse test IDs or display reasons. |
| v1 with `basis: static` or no detections | Keep the existing order. A static report claiming detections is invalid. |
| Unknown schema version, unreadable explicit input or malformed fields used for ordering | Return usage error 2 before starting tests. |
| Missing snapshot | Mutator uses static imports. A present but incompatible snapshot instead raises `SnapshotError`. |

**Freshness**. `since` is a requested Git ref. Mutator normally diffs against its merge base with HEAD. Neither identifies when each cached result was measured. A warm snapshot can mix reused results and partial runs. Generate a fresh report for each edit and pass it only after successful generation. Never restore a selection report under a branch-only cache key. An explicit file can currently be stale without detection.

**CI**. Polyproctor's [mutation job](https://github.com/mizchi/polyproctor/blob/78bbdb27625a34e4ef064ee1d7f053bbd33083a4/.github/workflows/ci.yml) used mutator 0.5.12 with a 900-second budget during the experiment. It measures the current change. Waiting for that job before starting ordinary tests would put the measurement on the critical path. For a trial, restore a compatible prior snapshot in the test job, run selection once, then run ppr. Record a missing or incompatible cache as a separate result. Use the ordinary plan when optional generation is unavailable and surface the diagnostic. Keep the mutation job independent.

## Evidence

The [earlier ufo trial](benchmark.md#select-tests-on-past-ufo-commits-2026-10-16) found a failing test among the named killers for 7 of 8 regressions. The first failing test in that group ranked 1–13. These are test-level ranks. Polyproctor measures the position of a scheduled unit, which can contain many tests.

Run `node bench/polyproctor.ts ../polyproctor/bin/ppr.mjs` with the experimental polyproctor checkout. The [fixture](../bench/polyproctor.ts) records a Vitest matrix for `plus(a, b)`, then runs the same assertions under Node's test runner. Only the value assertion detects the two baseline mutants. The smoke test checks that adding zero does not throw.

The table shows one local run on macOS arm64, Node 24.24.0, one worker. Lower `firstFailRank` is better. Each edit also ran all three tests to check the failure outside the filtered plan. All filtered runs selected the same two files and reproduced the sole failure from the full run.

| History | Edit | Failing assertion | No hints | Same function | Exact edit only |
| --- | --- | --- | ---: | ---: | ---: |
| Coverage only | Replace `+` with `-` | Value | 2 | 1 | 1 |
| Coverage only | Throw on zero | Smoke | 1 | 2 | 1 |
| Coverage only | Replace `+` with `*` | Value | 2 | 1 | 2 |
| One passing run learned | Replace `+` with `-` | Value | 1 | 1 | 1 |
| One passing run learned | Throw on zero | Smoke | 2 | 2 | 2 |
| One passing run learned | Replace `+` with `*` | Value | 1 | 1 | 1 |

The six CLI calls took 193–254 ms each in this run, including process startup and excluding the experimental exact-edit reconstruction. A separate passing edit (`b + a`) took 380 ms without hints and 553 ms with hints, including 192 ms to generate the report. Learned durations vary across machines. This fixture demonstrates how a tie can help or hurt. It cannot establish a speedup.

## Historical replay

We replayed the [12 fixes from polyproctor §97](https://github.com/mizchi/polyproctor/blob/78bbdb27625a34e4ef064ee1d7f053bbd33083a4/docs/results.md). For each row, check out the test revision, learn the fixed baseline, then reverse the fix's diff under `src` and `bin`. Keep its tests. The checkouts used the Node 24 process check and Vitest compatibility changes from §102 where needed.

* **Detection history.** On macOS arm64, Node 24.22.2 and Vitest 5.1.2, run the changed TypeScript sources against the six test files for blocks, coverage, affected, results, scope and comments. Use the §102 shim, one worker, `--since <fix>^ --no-typecheck --time-budget 25 --mutants-per-line 1`. This sampled history omits many mutations. The 11 mutation runs reported 5.0–25.6 s each (median 12.6 s), outside the test times below. The remaining fix, `9d80bc3`, touched only JavaScript modules outside this sample and used static selection.
* **Selection.** Run `select-tests --since HEAD --format json` with the same include patterns, config and typecheck setting. Each timed invocation produced the same bytes as the initial report. The selection cost includes launching Node.
* **Execution.** On Linux arm64 and Node 24.24.0, use the candidate ppr based on `78bbdb2` and all 40 files for the control. Freeze the state for both filtered runs. Check the history and coverage files before and after each pair. Alternate which arm runs first. Compare both sequential and optimized plans, and time the optimized runs at four cores, once per arm. The sum of macOS selection and Linux execution estimates on-demand cost across two environments.

### Results

**Keep this opt-in.** Eleven of the twelve edits matched detecting files. In both sequential and optimized plans, there were zero mixed ties in the final batches and zero changes to the scheduled start order. The selected files, individual filters and risks were identical. Both filtered arms reproduced all 45 confirmed failures with no extra failures. Of those, 36 were new. The last three checkouts each already failed the same three source-map tests on Node 24.

All times below are in milliseconds. Rank is the first confirmed failing unit's position in the optimized plan, shared by both arms. Plain and ready use `startupMs + verdictMs` without hints and with a pre-generated report respectively. On demand adds the measured JSON generation time to ready. The last three ranks and times include pre-existing failures.

| Reverted fix | Test revision | Filtered / full tests | New failures | Matched / selected files | Rank | Plain | Ready | JSON | On demand |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5b207be | 2dedea0 | 267 / 406 | 5 | 3 / 29 | 1 | 2261 | 2417 | 705 | 3122 |
| 2ef2ea3 | c0af4e4 | 255 / 403 | 4 | 3 / 28 | 1 | 3149 | 3032 | 427 | 3459 |
| 18ce0a8 | 7bbed96 | 301 / 403 | 4 | 4 / 31 | 1 | 2649 | 3032 | 615 | 3647 |
| d37628b | 06cb7d4 | 299 / 401 | 5 | 3 / 31 | 1 | 2958 | 2117 | 728 | 2845 |
| 6ccf8d7 | 411ba96 | 293 / 397 | 3 | 3 / 30 | 1 | 3592 | 2987 | 651 | 3638 |
| 3a18199 | 411ba96 | 248 / 397 | 2 | 3 / 27 | 1 | 3670 | 3743 | 463 | 4206 |
| 6a9e755 | 411ba96 | 29 / 397 | 1 | 2 / 6 | 1 | 4379 | 4320 | 403 | 4723 |
| 63c00a8 | 6f7b3f8 | 409 / 409 | 3 | 4 / 40 | 13 | 34667 | 33953 | 640 | 34593 |
| 9d80bc3 | eb3508b | 16 / 410 | 1 | 0 / 4 | 1 | 3544 | 3540 | 749 | 4289 |
| c1b7540 | c1b7540 | 227 / 370 | 1 | 3 / 28 | 1 | 2435 | 2135 | 612 | 2747 |
| 0cedf10 | 0cedf10 | 274 / 370 | 2 | 5 / 32 | 1 | 4917 | 4709 | 509 | 5218 |
| 4695bce | 4695bce | 268 / 370 | 5 | 4 / 31 | 1 | 2336 | 1966 | 475 | 2441 |

| Input | Faster / equal / slower than plain | Median | p90 | Median paired change |
| --- | ---: | ---: | ---: | ---: |
| Plain | — | 3346.5 | 4917 | — |
| Ready | 9 / 0 / 3 | 3032 | 4709 | −162.5 |
| On demand (estimated) | 2 / 0 / 10 | 3642.5 | 5218 | +311 |

The median JSON cost was 613.5 ms (nearest-rank p90 728 ms). Among the nine clean baselines the on-demand estimate was faster twice and slower seven times, with a median paired change of +344 ms. The schedules were identical, so variation in measured run time provides no evidence of faster scheduling. In `63c00a8`, the only case where the first failing unit ranked below first, four files had evidence but none tied with a file without evidence.

## Paired history experiment

**Keep generation off the default CI path.** With one worker, generating the report on demand added a median 183 ms to a confirmed failure (39 pairs) and 201 ms to a passing run (33 pairs). Having a report ready yielded median changes of −3 ms and +4 ms respectively. The paired differences include run-to-run variation.

We used [polyproctor a6fe901](https://github.com/mizchi/polyproctor/commit/a6fe90107be767cb7fe95ed0a68517c75efdc407), the published mutator 0.5.13 and Vitest 5.1.2 on the same Apple M5 (10 cores, 32 GiB, macOS 26.6.2, Node 24.24.0). The [driver](../bench/polyproctor-history.ts) took the twelve source patches above in both directions. Reverting a fix kept the test revision in the table. Applying it kept the parent's tests. Each baseline passed before the edit. An old assertion can legitimately fail under a new behavior, so the rows are classified by the edited control's outcome.

For this experiment the entire control is the same test panel used for mutation sampling (affected, blocks, comments, coverage, results and scope). Before `4695bce` there was no scope test file. These controls cover 86–121 tests and can include module load failures when a revert removes an export. They cannot establish recall for the rest of the repository. The broader 40-file study above answers a different question.

### What changed the order

Each row covers the same 24 edits. The candidate count is the sum of selected files across those edits. The other counts are edits with a matching file, a mixed tie, a change to scheduled starts or a better first-failure rank. There were 13 failing and 11 passing controls per row.

| Polyproctor state | Candidates | Matched files | Edits with matches | Mixed ties | Order changed | Better rank |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| No prior record | 143 | 43 | 22 | 22 | 22 | 12 |
| Coverage map, no learned unit times | 92 | 44 | 22 | 4 | 4 | 2 |
| Coverage and learned unit times | 92 | 44 | 22 | 0 | 0 | 0 |

70 of 72 comparisons had multiple candidates. Neither arm missed a failure or produced an extra one. The sequential and one-core optimized planners agreed on which edits changed order. With no prior record, polyproctor ran the whole panel. In four-core optimized **plans** for that state, 19 edits had mixed ties and none changed the scheduled start groups.

With no prior record, 11 of the 13 failing edits produced an earlier **first observed failure** even after adding selection cost (median change −706 ms). None confirmed the failure sooner (median change +184 ms). For example, reverting `5b207be` moved the first failing file from second to first, but that file took longer to fail. The first observation came 1,048 ms later including selection.

With a coverage map and no learned unit times, both directions of `63c00a8` and `4695bce` changed order. After learning times, no ties remained. As an offline check, moving all detecting files to the front while preserving order inside each group would improve rank in 7 of 13 failing learned cases. This estimates rank only. It ignores the duration of each file, and the smoke-test counterexample above still applies.

### When the first failure and the verdict disagree

We repeated the two failing edits that changed order with a coverage map. Each row summarizes [six additional pairs](benchmarks/polyproctor-repeats-2026-12-23.jsonl), three in each arm order. The control ran once per row. All four rows reproduced the control failures. Negative times mean earlier results with evidence. The first observation includes selection. Ready and on demand measure the confirmed verdict. Times are median paired changes in ms, followed by the mean and sample standard deviation for the on-demand verdict.

| Reverted fix | Cores | First rank | First observation | Ready | On demand | On demand, mean ± SD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `63c00a8` | 1 | 5 → 1 | −1,378 | +32.5 | +221.5 | +217.0 ± 54.1 |
| `4695bce` | 1 | 6 → 3 | −303.5 | +5.5 | +235.5 | +233.7 ± 10.9 |
| `63c00a8` | 4 | 1 → 1 | +192.5 | −17 | +171.5 | +167.3 ± 42.2 |
| `4695bce` | 4 | 1 → 1 | +229 | +163 | +395.5 | +393.8 ± 19.0 |

The initial one-core `63c00a8` pair saved 129 ms on demand. None of the six repeats saved time. The suite allows one retry. A failed test can be visible early, but the [executor](https://github.com/mizchi/polyproctor/blob/a6fe90107be767cb7fe95ed0a68517c75efdc407/src/executor.ts#L729-L762) starts retries after the batch ends.

**Batch membership matters even when ranks stay fixed.** At four cores, `4695bce` started all six files together. The [planner](https://github.com/mizchi/polyproctor/blob/a6fe90107be767cb7fe95ed0a68517c75efdc407/src/planner.ts#L290-L306) can break a tie before dividing work into batches. In the final batches there were zero mixed ties. The failing `scope.test.ts` shared a batch with coverage and results without hints, and with affected and blocks with hints. In [six more instrumented pairs](benchmarks/polyproctor-batches-2026-12-23.jsonl) its retry started 156–184 ms later (median +171 ms). The ready verdict moved by +169.5 ms. This is a cost even with the report already available.

### Reproduction

Use a full polyproctor checkout at the revision above with its locked dependencies installed. Run from mutator on Node 24+. The [main observations](benchmarks/polyproctor-history-2026-12-23.jsonl) contain one pair per edit and state, including all zero-effect rows.

```sh
node bench/polyproctor-history.ts ../polyproctor --history recorded > recorded.jsonl
node bench/polyproctor-history.ts ../polyproctor --history empty > empty.jsonl
for cores in 1 4; do
  node bench/polyproctor-history.ts ../polyproctor --history coverage --direction revert \
    --cores "$cores" --rounds 6 63c00a8 4695bce > "repeats-$cores.jsonl"
done
```

Each command makes disposable Git repositories, copies the current Vitest shim and temp-directory cleanup, and splits the jsdom directive inside a historical test string as in §102. It builds before timing. The baseline mutator run samples one mutant per changed TypeScript line with one worker and a 25 s budget. The 44 snapshot runs reported 3.5–17.0 s each (median 7.4 s), outside the timed path. The JavaScript-only edit `9d80bc3` used static selection. Separate invocations sample independently, so the detecting files can differ. The two recorded states share the same selection bytes.

The driver checks that the coverage map and learned history are unchanged across each pair and alternates the first arm. Times include startup. For a failure use `verdictMs` after retries, for a pass use `wallMs`. Ready time is `hint.totalMs - selectionMs`. On-demand time is `hint.totalMs`, which adds a separately timed CLI invocation after a warm-up. Differences are computed per pair before taking the median. The empty-state rows also contain the first observation (`firstFailureMs`, from batch execution start) and the four-core plan (`coldPlan`).

The initial observations and repeats predate the batch diagnostic. The last six pairs use the four-core command above with `4695bce` only. For changed batches the driver joins each tagged KPI to its actual run by start time and records the batch end and retry start in `retries`.

## Replaying a real change

Use a disposable checkout with a learned ppr baseline and a compatible mutator snapshot. Apply one edit, leaving the baseline tests in place. From the edited checkout, generate the report with the baseline mutation settings. Use an absolute path to the candidate ppr when testing changes to ppr itself.

```sh
# Example for a project with proctor.config.json and a suite named js.
pnpm exec mutator select-tests --since HEAD --format json > .proctor/mutator.json &&
  node ../mutator/bench/polyproctor-replay.ts ../polyproctor/bin/ppr.mjs \
    js=.proctor/mutator.json --config proctor.config.json --cores 4
```

The [replay script](../bench/polyproctor-replay.ts) reads the report once and gives every hinted plan and run the same temporary copy. Replacing the original file during a trial cannot change its input. It compares `plan --affected --json` with and without hints, checking file identities, individual test filters, risk and whether the edit touches each unit. It compares the scheduled starts with one worker and with the optimized planner. Concurrent units share a rank. A tie can change the order inside a batch while leaving those ranks unchanged.

Add `--run` to execute a full control and both optimized filtered plans. These runs use `--no-learn --no-record` and still append tagged KPI records. Use `--hint-first` on alternate edits. Supply the measured cost of generating the report with `--selection-ms N` (default 0 for a report already on hand). A failed run uses the time to the first confirmed failure. A passing run uses the time to the end.

To reuse a full control from the same edited tree, run it with a unique `PPR_KPI_TAG` and pass that value as `--reference-tag TAG`. Use `--baseline-tag TAG` for the run before the edit to identify pre-existing failures. Keep both in the same ppr state directory. The default config for replaying polyproctor itself is `proctor.self.json`.

Replay rejects a trial when a suite ran whole units and reported no tests, even if another suite reported failures. Tagged controls must include an empty `silentSuites` array. Regenerate older controls with the current ppr. For live runs with older ppr, replay checks the CLI diagnostic.

### Measurement record

Each invocation writes one JSON line. The script sets `PPR_KPI_TAG` to `mutator:<trial>:<arm>` to join a run to polyproctor's [KPI record](https://github.com/mizchi/polyproctor/blob/78bbdb27625a34e4ef064ee1d7f053bbd33083a4/docs/kpi.md). A control must run the whole suite. Budgeted, scoped, resumed or stopped runs can omit failures.

| Field | Definition |
| --- | --- |
| `trial`, `reference` | Unique comparison ID and optional tag of a previous full control. |
| `basis` | `snapshot`, `static` or `legacy`. Even a report with detections can have zero matching files. |
| `sequential`, `optimized` | Per-strategy counts and changes to planned starts. |
| `full`, `plain`, `hint` | With `--run`, the full control and filtered runs without and with evidence. |
| `selectionMs` | Process start through report availability. Record generation even when the result is empty. |
| `matchedUnits` | Distinct selected suite and file pairs that have a detection. |
| `mixedTies` | Number of groups in the chosen batches with equal primary sort keys and both detecting and other files. Use the same worker count and comparison as the planner. |
| `planChanged` | Compare the final sequence of scheduled start groups against the plain arm. Order within a simultaneous start group is immaterial. |
| `batchChange` | When batch membership or worker counts differ, report each arm's groups of suite and file pairs. Ignore permutations within a batch and the order of the batches. |
| `totalMs` | `startupMs + verdictMs` on failure or `startupMs + wallMs` on success, plus `selectionMs` for the hinted arm. With no selected units, the plain arm costs zero and the hinted arm costs `selectionMs`. |

The script reports `missed` and `extra` test identities separately. A matching exit code alone can hide a missed failure.

### Exact edits and other languages

The benchmark reconstructs the baseline mutants, joins by key, scope ID and scope hash, and compares each applied edit with the entire current file. Its single detecting file caught both mutations. This lets the harness gate the existing flag. A general producer must join each matching mutant to its own detecting files. Matching one mutant must never credit every detector in the function. A missing base, unrelated second edit or ambiguous identity leaves the match unknown.

Keep this experiment inside mutator. Polyproctor needs only the unit identity and positive evidence. A cargo-mutants result with only a package verdict cannot identify a test file. Go coverage alone records execution. Require a producer to demonstrate attribution to a scheduled unit before adding a second input format or choosing a shared implementation language.
