//! Development bridge for the TypeScript parity tests. One JSON request per process.
use mutator_core::{
    Coverage, Mutant, PlanInput, Snapshot, merge_coverage, plan, plan_with_related,
};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::io;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Request {
    Plan {
        input: Box<PlanInput>,
        related: Option<HashMap<String, HashSet<String>>>,
    },
    MergeCoverage {
        previous: Option<Snapshot>,
        recollected: Coverage,
        recollected_tests: Vec<String>,
        mutants: Vec<Mutant>,
    },
}

fn main() -> serde_json::Result<()> {
    let out = io::stdout().lock();
    match serde_json::from_reader(io::stdin().lock())? {
        Request::Plan { input, related } => {
            let decisions = match related {
                None => plan(&input),
                Some(edges) => plan_with_related(&input, &|a, b| {
                    edges.get(a).is_some_and(|targets| targets.contains(b))
                }),
            };
            serde_json::to_writer(out, &decisions)
        }
        Request::MergeCoverage {
            previous,
            recollected,
            recollected_tests,
            mutants,
        } => {
            let mut merged = merge_coverage(
                previous.as_ref(),
                &recollected,
                &recollected_tests,
                &mutants,
            );
            // JS Map iteration follows first insertion order.
            let rows: Vec<_> = mutants
                .iter()
                .filter(|m| m.ignored.is_none())
                .filter_map(|m| merged.remove_entry(&m.key))
                .collect();
            serde_json::to_writer(out, &rows)
        }
    }
}
