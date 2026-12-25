//! Development bridge for the TypeScript parity tests. One JSON request per process.
use mutator_core::diff::{
    FileDiff, Range, SelectMode, changed_lines, line_ranges, parse_unified_diff, selected,
};
use mutator_core::{
    Coverage, Mutant, PlanInput, Snapshot, merge_coverage, plan, plan_with_related,
};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::io;

#[derive(Deserialize)]
struct Spanned {
    range: Range,
}

#[derive(Deserialize)]
struct Candidate {
    file: String,
    range: Range,
    scope: Spanned,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Request {
    Parse {
        text: String,
    },
    Lines {
        file: FileDiff,
    },
    Ranges {
        source: String,
        lines: Vec<usize>,
    },
    Select {
        mutants: Vec<Candidate>,
        changed: HashMap<String, Vec<Range>>,
        mode: SelectMode,
    },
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
        Request::Parse { text } => serde_json::to_writer(out, &parse_unified_diff(&text)),
        Request::Lines { file } => serde_json::to_writer(out, &changed_lines(&file)),
        Request::Ranges { source, lines } => {
            serde_json::to_writer(out, &line_ranges(&source, &lines))
        }
        Request::Select {
            mutants,
            changed,
            mode,
        } => {
            let indices: Vec<_> = mutants
                .iter()
                .enumerate()
                .filter_map(|(i, m)| {
                    selected(mode, m.range, m.scope.range, changed.get(&m.file)?).then_some(i)
                })
                .collect();
            serde_json::to_writer(out, &indices)
        }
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
