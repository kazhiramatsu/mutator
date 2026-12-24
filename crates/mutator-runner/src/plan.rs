//! Each workspace verdict is one aggregate for reuse. Keep named killers
//! as evidence for scheduling, separate from the suite fingerprint.
use crate::{Candidate, Outcome, Row, Verdict};
use anyhow::{Result, ensure};
use mutator_core::{Aggregate, reusable_aggregates};
use std::collections::BTreeMap;

pub fn plan_rows<'a, 'b>(
    selected: &[&'a Candidate],
    outcomes: &BTreeMap<String, Verdict>,
    stamp: impl Fn(&Candidate) -> &'b str,
) -> Result<Vec<Row<'a>>> {
    let mut rows = Vec::with_capacity(selected.len());
    let mut aggregates = Vec::with_capacity(if outcomes.is_empty() {
        0
    } else {
        selected.len()
    });
    for c in selected {
        let cached = outcomes.get(&c.id);
        if let Some(v) = cached {
            ensure!(
                matches!(v.outcome, Outcome::CaughtMutant | Outcome::MissedMutant),
                "invalid cached outcome for {}",
                c.name
            );
        }
        if !outcomes.is_empty() {
            aggregates.push(Aggregate {
                file: &c.file,
                scope_id: c.scope_id(),
                stamp: stamp(c),
                previous: cached.map(|v| v.stamp.as_str()),
            });
        }
        let prior_killers = cached
            .filter(|v| v.outcome == Outcome::CaughtMutant)
            .map(|v| v.killed_by.clone())
            .unwrap_or_default();
        rows.push(Row {
            id: &c.id,
            name: &c.name,
            covered_by: None,
            decision: "run",
            outcome: cached.map(|v| v.outcome),
            killed_by: vec![],
            prior_killers,
            nextest_filters: vec![],
        });
    }
    if outcomes.is_empty() {
        return Ok(rows);
    }
    for (row, reuse) in rows.iter_mut().zip(reusable_aggregates(&aggregates)) {
        if reuse {
            row.decision = "reuse";
            row.killed_by.clone_from(&row.prior_killers);
        } else {
            row.outcome = None;
        }
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Function, Position, Span};

    fn site(id: &str, file: &str, scope: &str) -> Candidate {
        let span = || Span {
            start: Position { line: 1, column: 1 },
            end: Position { line: 1, column: 2 },
        };
        Candidate {
            id: id.into(),
            file: file.into(),
            name: id.into(),
            package: String::new(),
            genre: String::new(),
            replacement: String::new(),
            span: span(),
            function: Some(Function {
                function_name: scope.into(),
                span: span(),
            }),
        }
    }

    #[test]
    fn reuse_preserves_scope_invalidation_and_prior_killers() {
        let sites = [
            site("a", "f", "s"),
            site("b", "f", "s"),
            site("c", "g", "s"),
            site("d", "g", "other"),
            site("e", "g", "other"),
        ];
        let selected = sites.iter().collect::<Vec<_>>();
        let caught = || Verdict {
            stamp: "old".into(),
            outcome: Outcome::CaughtMutant,
            killed_by: vec!["test".into()],
        };
        let mut outcomes = BTreeMap::from([
            ("a".into(), caught()),
            ("b".into(), caught()),
            ("c".into(), caught()),
            (
                "d".into(),
                Verdict {
                    stamp: "old".into(),
                    outcome: Outcome::MissedMutant,
                    killed_by: vec![],
                },
            ),
        ]);
        let rows = plan_rows(&selected, &outcomes, |c| {
            if c.id == "b" { "changed" } else { "old" }
        })
        .unwrap();
        assert_eq!(
            rows.iter().map(|r| r.decision).collect::<Vec<_>>(),
            ["run", "run", "reuse", "reuse", "run"]
        );
        assert!(rows[1].killed_by.is_empty());
        assert_eq!(rows[1].prior_killers, ["test"]);
        assert_eq!(rows[2].killed_by, ["test"]);
        assert_eq!(rows[3].outcome, Some(Outcome::MissedMutant));
        let unchanged = plan_rows(&selected, &outcomes, |_| "old").unwrap();
        assert_eq!(unchanged.iter().filter(|r| r.outcome.is_some()).count(), 4);
        for invalid in [Outcome::Timeout, Outcome::Unviable] {
            outcomes.get_mut("c").unwrap().outcome = invalid;
            assert!(plan_rows(&selected, &outcomes, |_| "old").is_err());
        }
    }
}
