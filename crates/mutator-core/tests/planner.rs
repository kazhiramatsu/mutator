use mutator_core::{Decision, PlanInput, merge_coverage, plan, plan_with_related};
use serde_json::json;

fn input() -> PlanInput {
    serde_json::from_value(json!({
        "toolVersion": "v", "envHash": "e", "staticKeys": [],
        "mutants": [{"key":"m", "file":"f", "scope":{"id":"s","hash":"h"}}],
        "tests": [
            {"id":"a", "fingerprint":"1", "durationMs":2.0},
            {"id":"b", "fingerprint":"1", "durationMs":1.0}
        ],
        "previous": {
            "toolVersion": "v", "envHash": "e",
            "tests": [
                {"id":"a", "fingerprint":"1", "durationMs":2.0},
                {"id":"b", "fingerprint":"1", "durationMs":1.0}
            ],
            "results": [
                {"key":"m", "file":"f", "scopeId":"s", "scopeHash":"h",
                 "status":"Killed", "killedBy":["a"], "coveredBy":["a","b"], "matrix":true}
            ]
        }
    }))
    .unwrap()
}

#[test]
fn stale_matrix_loses_completeness_but_keeps_a_named_kill() {
    let mut data = input();
    assert_eq!(
        plan(&data),
        [Decision::Reuse {
            previous_index: 0,
            drop_matrix: false
        }]
    );
    data.tests[1].fingerprint = "2".into();
    assert_eq!(
        plan(&data),
        [Decision::Reuse {
            previous_index: 0,
            drop_matrix: true
        }]
    );
    data.kill_matrix = true;
    assert_eq!(
        plan(&data),
        [Decision::Run {
            tests: vec!["a", "b"],
            is_static: false,
            timeout_ms: 5005.0
        }]
    );
}

#[test]
fn mismatched_snapshot_cannot_supply_killers_or_coverage() {
    let mut data = input();
    data.env_hash = "changed".into();
    assert_eq!(
        plan(&data),
        [Decision::Run {
            tests: vec!["b", "a"],
            is_static: false,
            timeout_ms: 5005.0
        }]
    );
    data.coverage = Some(Default::default());
    assert_eq!(plan(&data), [Decision::NoCoverage]);
}

#[test]
fn only_scope_changes_are_filtered_by_the_relation() {
    let mut data = input();
    data.affected.scopes.insert("f#s".into());
    assert!(matches!(plan(&data)[0], Decision::Run { .. }));
    assert!(matches!(
        plan_with_related(&data, &|_, _| false)[0],
        Decision::Reuse { .. }
    ));
    data.affected.tests.insert("a".into());
    assert!(matches!(
        plan_with_related(&data, &|_, _| false)[0],
        Decision::Run { .. }
    ));
}

#[test]
fn coverage_replaces_remeasured_hits_and_deduplicates_in_encounter_order() {
    let mut data = input();
    let fresh = [("m".into(), vec!["c".into(), "b".into(), "c".into()])].into();
    let merge =
        |p: &PlanInput| merge_coverage(p.previous.as_ref(), &fresh, &["a".into()], &p.mutants);
    assert_eq!(merge(&data)["m"], ["b", "c"]);
    data.mutants[0].scope.hash = "changed".into();
    let merged = merge(&data);
    assert_eq!(merged["m"], ["c", "b"]);
    data.coverage = Some(merged);
    assert_eq!(
        plan(&data),
        [Decision::Run {
            tests: vec!["b", "c"],
            is_static: false,
            timeout_ms: 5002.0
        }]
    );
}
