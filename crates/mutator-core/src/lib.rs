#![doc = include_str!("../README.md")]
#![forbid(unsafe_code)]

pub mod diff;
mod model;
mod planner;
pub use model::*;
pub use planner::{Aggregate, plan, plan_with_related, reusable_aggregates};

use std::collections::{HashMap, HashSet};

impl MutantResult {
    fn matches(&self, mutant: &Mutant) -> bool {
        self.file == mutant.file && self.scope_hash == mutant.scope.hash
    }
}

fn by_key(snapshot: &Snapshot) -> HashMap<&str, (usize, &MutantResult)> {
    snapshot
        .results
        .iter()
        .enumerate()
        .map(|(i, r)| (r.key.as_str(), (i, r)))
        .collect()
}

fn unique<'a>(ids: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut seen = HashSet::new();
    ids.filter(|&id| seen.insert(id)).collect()
}

/// Keep unchanged hits for tests that were not remeasured, then append fresh
/// hits. The caller validates the snapshot and removes deleted tests first.
/// Includes empty rows and excludes ignored mutants. The resulting map can
/// be assigned directly to `PlanInput::coverage`.
pub fn merge_coverage(
    previous: Option<&Snapshot>,
    recollected: &Coverage,
    recollected_tests: &[String],
    mutants: &[Mutant],
) -> Coverage {
    let old = previous.map(by_key).unwrap_or_default();
    let measured: HashSet<_> = recollected_tests.iter().collect();
    mutants
        .iter()
        .filter(|m| m.ignored.is_none())
        .map(|m| {
            let kept = old
                .get(m.key.as_str())
                .filter(|(_, r)| r.matches(m))
                .into_iter()
                .flat_map(|(_, r)| &r.covered_by)
                .filter(|id| !measured.contains(id));
            let fresh = recollected.get(&m.key).into_iter().flatten();
            let mut seen = HashSet::new();
            let hits = kept
                .chain(fresh)
                .filter(|t| seen.insert(*t))
                .cloned()
                .collect();
            (m.key.clone(), hits)
        })
        .collect()
}
