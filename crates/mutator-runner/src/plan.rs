//! Each workspace verdict is one aggregate for reuse. Keep named killers
//! as evidence for scheduling, separate from the suite fingerprint.
use crate::{Candidate, Outcome, Row, Verdict};
use anyhow::{Result, bail};
use mutator_core::{
    Decision, Mutant, MutantResult, PlanInput, Scope, Snapshot, Status, TestInfo, plan,
};
use std::collections::BTreeMap;

const VERSION: &str = "workspace-v1";

pub fn plan_rows<'a, 'b>(
    selected: &[&'a Candidate],
    outcomes: &BTreeMap<String, Verdict>,
    stamp: impl Fn(&Candidate) -> &'b str,
) -> Result<Vec<Row<'a>>> {
    let mut mutants = Vec::new();
    let mut results = Vec::new();
    let mut tests = Vec::new();
    let mut previous_tests = Vec::new();
    let mut coverage = mutator_core::Coverage::new();
    for c in selected {
        // No individual case is claimed as a killer. Changing any member
        // of this aggregate invalidates both caught and missed verdicts.
        let suite = format!("workspace/{}", c.id);
        let unit = |stamp: &str| TestInfo {
            id: suite.clone(),
            fingerprint: stamp.into(),
            duration_ms: 0.0,
        };
        let stamp = stamp(c);
        tests.push(unit(stamp));
        coverage.insert(c.id.clone(), vec![suite.clone()]);
        let scope = Scope {
            id: c.scope_id().into(),
            hash: stamp.into(),
        };
        if let Some(v) = outcomes.get(&c.id) {
            let (status, killed_by) = match v.outcome {
                Outcome::CaughtMutant => (Status::Killed, vec![suite.clone()]),
                Outcome::MissedMutant => (Status::Survived, vec![]),
                _ => bail!("invalid cached outcome for {}", c.name),
            };
            previous_tests.push(unit(&v.stamp));
            results.push(MutantResult {
                key: c.id.clone(),
                file: c.file.clone(),
                scope_id: scope.id.clone(),
                scope_hash: v.stamp.clone(),
                status,
                killed_by,
                covered_by: vec![suite],
                attribution: None,
                matrix: false,
            });
        }
        mutants.push(Mutant {
            key: c.id.clone(),
            file: c.file.clone(),
            scope,
            ignored: None,
            weak: false,
        });
    }
    let input = PlanInput {
        mutants,
        tests,
        coverage: Some(coverage),
        previous: Some(Snapshot {
            tool_version: VERSION.into(),
            env_hash: VERSION.into(),
            tests: previous_tests,
            results,
        }),
        static_keys: Default::default(),
        static_tests: Default::default(),
        infection: None,
        tool_version: VERSION.into(),
        env_hash: VERSION.into(),
        options: Default::default(),
        affected: Default::default(),
        kill_matrix: false,
    };
    plan(&input)
        .into_iter()
        .zip(selected)
        .map(|(decision, c)| {
            let (decision, outcome) = match decision {
                Decision::Reuse { .. } => ("reuse", Some(outcomes[&c.id].outcome)),
                Decision::Run { .. } => ("run", None),
                _ => bail!("unexpected plan for {}", c.name),
            };
            let previous = outcomes
                .get(&c.id)
                .filter(|v| v.outcome == Outcome::CaughtMutant)
                .map(|v| v.killed_by.clone())
                .unwrap_or_default();
            Ok(Row {
                id: &c.id,
                name: &c.name,
                covered_by: None,
                decision,
                outcome,
                killed_by: if outcome.is_some() {
                    previous.clone()
                } else {
                    vec![]
                },
                prior_killers: previous,
                nextest_filters: vec![],
            })
        })
        .collect()
}
