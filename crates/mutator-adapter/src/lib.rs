//! Common lifecycle for native mutation runners. A batch is committed only
//! after the driver reconciles its entire result set against the pending IDs.
#![forbid(unsafe_code)]

use anyhow::{Result, ensure};
use mutator_core::diff::SelectMode;
use mutator_runner::{
    Candidate, Language, Outcome, Report, Row, Verdict,
    changes::{Changes, Patch},
    plan_rows,
};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fmt,
};

pub enum Selection {
    All,
    Patch(String),
    Since(String),
}

impl Selection {
    pub fn new(all: bool, patch: Option<String>, since: Option<String>) -> Self {
        if all {
            Self::All
        } else if let Some(text) = patch {
            Self::Patch(text)
        } else {
            Self::Since(since.unwrap_or_else(|| "HEAD".into()))
        }
    }
}

pub struct Options {
    pub selection: Selection,
    pub scope: SelectMode,
    pub preview: bool,
}

/// A runner's failure or failed baseline must never be turned into a verdict.
#[derive(Debug)]
pub struct Abort(pub u8);
impl fmt::Display for Abort {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "runner exited with {}", self.0)
    }
}
impl std::error::Error for Abort {}

/// An adapter may have a workspace, package, or per-mutation fingerprint.
pub trait History {
    fn outcomes(&self) -> &BTreeMap<String, Verdict>;
    fn stamp(&self, site: &Candidate) -> &str;
    fn coverage(&self, _id: &str) -> Option<&[String]> {
        None
    }
    fn coverage_pending(&self) -> bool {
        false
    }
    /// Also check the unmutated suite if the plan is entirely reusable.
    fn needs_baseline(&self) -> bool {
        false
    }
}

pub struct Observation {
    pub id: String,
    pub outcome: Outcome,
    pub killed_by: Vec<String>,
}

pub trait Adapter {
    type Inventory: AsRef<[Candidate]>;
    type Baseline;

    fn language(&self) -> Language<'_>;
    fn discover(&mut self) -> Result<Self::Inventory>;
    /// Load history and profile if necessary. Preview must not collect new profiles.
    fn fingerprint(&mut self, inventory: &Self::Inventory, preview: bool) -> Result<&dyn History>;
    fn baseline(&mut self, pending: bool) -> Result<Self::Baseline>;
    /// Only pending IDs may produce observations. Rows carry scheduling evidence.
    fn execute(
        &mut self,
        inventory: &Self::Inventory,
        base: Self::Baseline,
        pending: &[&Candidate],
        rows: &[Row<'_>],
    ) -> Result<Vec<Observation>>;
    fn save(&mut self, inventory: &Self::Inventory, rows: &[Row<'_>]) -> Result<()>;
    fn emit(&mut self, report: Report<'_>) -> Result<()>;
}

fn reconcile(rows: &mut [Row<'_>], values: Vec<Observation>) -> Result<()> {
    let mut by_id = HashMap::with_capacity(values.len());
    for value in values {
        ensure!(
            value.outcome == Outcome::CaughtMutant || value.killed_by.is_empty(),
            "unexpected killer for {}",
            value.id
        );
        ensure!(
            by_id
                .insert(value.id, (value.outcome, value.killed_by))
                .is_none(),
            "duplicate mutation result"
        );
    }
    let mut pending = rows.iter().filter(|row| row.outcome.is_none());
    ensure!(
        by_id.len() == pending.clone().count() && pending.all(|row| by_id.contains_key(row.id)),
        "runner returned a different set of mutation IDs than requested"
    );
    for row in rows.iter_mut().filter(|row| row.outcome.is_none()) {
        let (outcome, killed_by) = by_id.remove(row.id).expect("validated pending ID");
        row.outcome = Some(outcome);
        row.killed_by = killed_by;
    }
    Ok(())
}

pub fn run(adapter: &mut impl Adapter, opts: Options) -> Result<u8> {
    match drive(adapter, opts) {
        Err(e) if e.is::<Abort>() => Ok(e.downcast::<Abort>()?.0),
        result => result,
    }
}

fn drive(adapter: &mut impl Adapter, opts: Options) -> Result<u8> {
    let (inventory, changes) = match opts.selection {
        Selection::All => (adapter.discover()?, Changes::full("--all")),
        Selection::Since(rev) => {
            let inventory = adapter.discover()?;
            let changes = Changes::since(&rev, inventory.as_ref(), adapter.language())?;
            (inventory, changes)
        }
        Selection::Patch(text) => {
            let invalid = |e: anyhow::Error| {
                eprintln!("invalid diff: {e:#}");
                Abort(5)
            };
            // Discovery can run the original suite (e.g. PHPUnit). Reject stale
            // inputs first, then check again when matching the discovered scopes.
            let patch = Patch::preflight(&text, adapter.language()).map_err(invalid)?;
            let inventory = adapter.discover()?;
            let changes = patch
                .select(inventory.as_ref(), adapter.language())
                .map_err(invalid)?;
            (inventory, changes)
        }
    };
    let sites = inventory.as_ref();
    let mut ids = HashSet::with_capacity(sites.len());
    for site in sites {
        ensure!(
            !site.id.is_empty() && ids.insert(&site.id),
            "empty or duplicate mutation ID: {}",
            site.id
        );
    }
    drop(ids);
    let selected: Vec<_> = sites
        .iter()
        .filter(|c| changes.matches(c, opts.scope))
        .collect();
    let history = adapter.fingerprint(&inventory, opts.preview || selected.is_empty())?;
    let mut rows = plan_rows(&selected, history.outcomes(), |c| history.stamp(c))?;
    for row in &mut rows {
        row.covered_by = history.coverage(row.id).map(<[String]>::to_vec);
    }
    let pending: Vec<_> = selected
        .iter()
        .zip(&rows)
        .filter(|(_, row)| row.outcome.is_none())
        .map(|(&c, _)| c)
        .collect();
    let coverage_pending = history.coverage_pending() && !selected.is_empty();
    if !opts.preview && !selected.is_empty() && (!pending.is_empty() || history.needs_baseline()) {
        let baseline = adapter.baseline(!pending.is_empty())?;
        if !pending.is_empty() {
            let values = adapter.execute(&inventory, baseline, &pending, &rows)?;
            reconcile(&mut rows, values)?;
        }
        adapter.save(&inventory, &rows)?;
    }
    let missed = rows
        .iter()
        .filter(|r| r.outcome == Some(Outcome::MissedMutant))
        .count();
    let timeout = rows.iter().any(|r| r.outcome == Some(Outcome::Timeout));
    adapter.emit(Report {
        total: sites.len(),
        selected: selected.len(),
        run: pending.len(),
        reused: selected.len() - pending.len(),
        missed,
        coverage_pending,
        full_reason: changes.reason,
        switching: None,
        mutants: rows,
    })?;
    Ok(if opts.preview {
        0
    } else if timeout {
        3
    } else if missed > 0 {
        2
    } else {
        0
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &'static str, outcome: Option<Outcome>) -> Row<'static> {
        Row {
            id,
            name: id,
            outcome,
            covered_by: None,
            killed_by: vec![],
            prior_killers: vec![],
            nextest_filters: vec![],
            decision: if outcome.is_some() { "reuse" } else { "run" },
        }
    }

    fn observed(id: &str, outcome: Outcome) -> Observation {
        Observation {
            id: id.into(),
            outcome,
            killed_by: vec![],
        }
    }

    #[test]
    fn matches_by_id_and_preserves_reused_verdicts() {
        let mut rows = [
            row("a", None),
            row("cached", Some(Outcome::MissedMutant)),
            row("b", None),
        ];
        let mut caught = observed("b", Outcome::CaughtMutant);
        caught.killed_by.push("test".into());
        reconcile(&mut rows, vec![caught, observed("a", Outcome::Timeout)]).unwrap();
        assert_eq!(rows[0].outcome, Some(Outcome::Timeout));
        assert_eq!(rows[1].outcome, Some(Outcome::MissedMutant));
        assert_eq!(rows[2].outcome, Some(Outcome::CaughtMutant));
        assert_eq!(rows[2].killed_by, ["test"]);
    }

    #[test]
    fn rejects_entire_invalid_batch_without_assigning_partial_verdicts() {
        let a = || observed("a", Outcome::CaughtMutant);
        let b = || observed("b", Outcome::Unviable);
        let mut invalid = b();
        invalid.killed_by.push("test".into());
        for values in [
            vec![a()],
            vec![a(), a()],
            vec![a(), invalid],
            vec![a(), observed("cached", Outcome::CaughtMutant)],
            vec![a(), b(), observed("other", Outcome::Timeout)],
        ] {
            let mut rows = [
                row("a", None),
                row("cached", Some(Outcome::MissedMutant)),
                row("b", None),
            ];
            assert!(reconcile(&mut rows, values).is_err());
            assert!(rows[0].outcome.is_none() && rows[2].outcome.is_none());
            assert_eq!(rows[1].outcome, Some(Outcome::MissedMutant));
        }
    }
}
