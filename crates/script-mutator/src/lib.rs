//! Git selection and verdict reuse for runners with native mutation IDs.
#![forbid(unsafe_code)]
mod cache;
mod infection;
mod mutmut;

use anyhow::{Context, Result, ensure};
use clap::{Parser, ValueEnum};
use mutator_core::diff::SelectMode;
use mutator_runner::{
    Candidate, Function, Language, Outcome, Position, Report, Span, changes::Changes, plan_rows,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    num::NonZeroUsize,
    path::{Component, Path, PathBuf},
    process::{Command, ExitCode},
};

#[derive(Clone, Copy, ValueEnum)]
enum Scope {
    Function,
    Node,
}

#[derive(Parser)]
#[command(
    version,
    about = "Run native mutations on changed functions from the project root"
)]
struct Args {
    /// Compare the working tree with the merge base of REV and HEAD (default HEAD).
    #[arg(long, value_name="REV", conflicts_with_all=["all","diff"])]
    since: Option<String>,
    /// Validate a project-relative unified diff against the working tree.
    #[arg(long, conflicts_with = "all")]
    diff: Option<PathBuf>,
    /// Select all native mutations.
    #[arg(long)]
    all: bool,
    #[arg(long, value_enum, default_value = "function")]
    scope: Scope,
    /// Preview IDs without running mutants. Cold Infection discovery runs PHPUnit for coverage.
    #[arg(long)]
    list: bool,
    /// Enable exact workspace reuse. Rotate KEY for external inputs.
    #[arg(long, value_name="KEY",value_parser=clap::builder::NonEmptyStringValueParser::new())]
    cache_key: Option<String>,
    /// Maximum number of concurrent mutation workers.
    #[arg(short = 'j', long, default_value = "2")]
    jobs: NonZeroUsize,
    /// Emit one JSON report.
    #[arg(long)]
    json: bool,
}

// Source lines and function bounds are one-based and inclusive.
#[derive(Deserialize, Serialize, PartialEq, Eq)]
struct Site {
    id: String,
    file: String,
    line: usize,
    end: usize,
    scope: [usize; 2],
    operator: String,
}

#[derive(Deserialize)]
struct Record {
    #[serde(flatten)]
    site: Site,
    outcome: Option<Outcome>,
}

impl Site {
    fn candidate(&self) -> Result<Candidate> {
        let [first, last] = self.scope;
        ensure!(
            !self.id.is_empty()
                && !self.file.is_empty()
                && Path::new(&self.file)
                    .components()
                    .all(|c| matches!(c, Component::Normal(_)))
                && first > 0
                && first <= self.line
                && self.line <= self.end
                && self.end <= last,
            "invalid mutation location for {}",
            self.id
        );
        let span = |a, b| Span {
            start: Position { line: a, column: 1 },
            end: Position { line: b, column: 1 },
        };
        Ok(Candidate {
            id: self.id.clone(),
            name: format!(
                "{}:{}: {} ({})",
                self.file, self.line, self.operator, self.id
            ),
            file: self.file.clone(),
            package: String::new(),
            genre: self.operator.clone(),
            replacement: String::new(),
            span: span(self.line, self.end),
            function: Some(Function {
                function_name: format!("{}:{first}-{last}", self.file),
                span: span(first, last),
            }),
        })
    }
}

trait Runner {
    const LANGUAGE: Language;
    const NAME: &'static str;
    const NEEDS_COVERAGE: bool;
    const BATCH_SIZE: usize = usize::MAX;
    fn version() -> Result<String>;
    fn baseline(dir: &Path) -> Result<bool>;
    // None discovers the inventory. Some must execute exactly those IDs.
    fn collect(dir: &Path, jobs: NonZeroUsize, ids: Option<&[&str]>) -> Result<Vec<Record>>;
}

fn baseline(cmd: &mut Command) -> Result<bool> {
    let output = cmd
        .output()
        .with_context(|| format!("starting {:?}", cmd.get_program()))?;
    if !output.status.success() {
        eprintln!(
            "original tests failed\n{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    Ok(output.status.success())
}

fn checked(cmd: &mut Command) -> Result<()> {
    let out = cmd
        .output()
        .with_context(|| format!("starting {:?}", cmd.get_program()))?;
    ensure!(
        out.status.success(),
        "{:?} failed ({}):\n{}{}",
        cmd.get_program(),
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(())
}

fn verify(
    sites: &BTreeMap<&str, &Site>,
    ids: &[&str],
    results: Vec<Record>,
) -> Result<Vec<Outcome>> {
    let mut found = BTreeMap::new();
    for Record { site, outcome } in results {
        ensure!(
            sites.get(site.id.as_str()).copied() == Some(&site),
            "unexpected or changed mutation {}",
            site.id
        );
        let value = outcome.context("missing mutation outcome")?;
        ensure!(
            found.insert(site.id, value).is_none(),
            "duplicate mutation outcome"
        );
    }
    ensure!(found.len() == ids.len(), "incomplete mutation batch");
    ids.iter()
        .map(|id| {
            found
                .remove(*id)
                .with_context(|| format!("missing mutation {id}"))
        })
        .collect()
}

fn execute<R: Runner>(args: Args) -> Result<u8> {
    let patch = args.diff.as_ref().map(fs::read_to_string).transpose()?;
    let tmp = tempfile::tempdir()?;
    let dir = tmp.path();
    let (cache, mut store) = cache::load::<R>(&args)?;
    let cold = store.sites.is_empty();
    let measured = cold && R::NEEDS_COVERAGE;
    if measured && !R::baseline(dir)? {
        return Ok(4);
    }
    if cold {
        for row in R::collect(dir, args.jobs, None)? {
            ensure!(
                row.outcome.is_none(),
                "discovery returned an execution result"
            );
            store.sites.push(row.site);
        }
        store
            .sites
            .sort_by(|a, b| (&a.file, a.line, &a.id).cmp(&(&b.file, b.line, &b.id)));
    }
    let sites = &store.sites;
    let by_id: BTreeMap<_, _> = sites.iter().map(|s| (s.id.as_str(), s)).collect();
    ensure!(by_id.len() == sites.len(), "duplicate {} IDs", R::NAME);
    let candidates = sites
        .iter()
        .map(Site::candidate)
        .collect::<Result<Vec<_>>>()?;
    let changes = if args.all {
        Changes::full("--all")
    } else if let Some(patch) = patch {
        match Changes::patch(&patch, &candidates, R::LANGUAGE) {
            Ok(changes) => changes,
            Err(e) => {
                eprintln!("invalid diff: {e:#}");
                return Ok(5);
            }
        }
    } else {
        Changes::since(
            args.since.as_deref().unwrap_or("HEAD"),
            &candidates,
            R::LANGUAGE,
        )?
    };
    let mode = match args.scope {
        Scope::Function => SelectMode::Scope,
        Scope::Node => SelectMode::Node,
    };
    let selected: Vec<_> = candidates
        .iter()
        .filter(|c| changes.matches(c, mode))
        .collect();
    let mut rows = plan_rows(&selected, &store.outcomes, |_| &store.stamp)?;
    let pending = rows.iter().filter(|r| r.outcome.is_none()).count();
    if !args.list && pending > 0 {
        if !measured && !R::baseline(dir)? {
            return Ok(4);
        }
        let mut work: Vec<_> = rows.iter_mut().filter(|r| r.outcome.is_none()).collect();
        for chunk in work.chunks_mut(R::BATCH_SIZE) {
            let ids: Vec<_> = chunk.iter().map(|r| r.id).collect();
            let records = R::collect(dir, args.jobs, Some(&ids))?;
            let results = verify(&by_id, &ids, records)?;
            for (row, outcome) in chunk.iter_mut().zip(results) {
                row.outcome = Some(outcome);
            }
        }
        if let Some(cache) = cache {
            cache.save::<R>(&args, &mut store, &rows)?;
        }
    }
    let missed = rows
        .iter()
        .filter(|r| r.outcome == Some(Outcome::MissedMutant))
        .count();
    let timeout = rows.iter().any(|r| r.outcome == Some(Outcome::Timeout));
    let report = Report {
        total: candidates.len(),
        selected: rows.len(),
        run: pending,
        reused: rows.len() - pending,
        missed,
        coverage_pending: false,
        full_reason: changes.reason,
        switching: None,
        mutants: rows,
    };
    if args.json {
        println!("{}", serde_json::to_string(&report)?);
    } else {
        for row in &report.mutants {
            println!(
                "{} {} {}",
                row.decision,
                row.name,
                row.outcome.map_or(String::new(), |o| format!("{o:?}"))
            );
        }
        eprintln!(
            "selected {}/{} mutants, {} to run, {} reused, {} missed",
            report.selected, report.total, pending, report.reused, missed
        );
    }
    Ok(if args.list {
        0
    } else if timeout {
        3
    } else if missed > 0 {
        2
    } else {
        0
    })
}

fn run<R: Runner>() -> ExitCode {
    let args = match Args::try_parse() {
        Ok(args) => args,
        Err(e) if e.exit_code() == 0 => e.exit(),
        Err(e) => {
            eprint!("{e}");
            return ExitCode::FAILURE;
        }
    };
    match execute::<R>(args) {
        Ok(code) => ExitCode::from(code),
        Err(e) => {
            eprintln!("{}: {e:#}", R::NAME);
            ExitCode::FAILURE
        }
    }
}

pub fn python() -> std::process::ExitCode {
    run::<mutmut::Mutmut>()
}
pub fn php() -> std::process::ExitCode {
    run::<infection::Infection>()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str, line: usize) -> Record {
        Record {
            site: Site {
                id: id.to_owned(),
                file: "calc.py".into(),
                line,
                end: line,
                scope: [1, 4],
                operator: "mutmut".into(),
            },
            outcome: Some(Outcome::CaughtMutant),
        }
    }

    #[test]
    fn outcomes_must_match_the_requested_subset_once_at_the_discovered_location() {
        let a = record("a", 2);
        let b = record("b", 3);
        let sites = BTreeMap::from([("a", &a.site), ("b", &b.site)]);
        for invalid in [
            vec![],
            vec![record("a", 3)],
            vec![record("b", 3)],
            vec![record("a", 2), record("a", 2)],
            vec![Record {
                outcome: None,
                ..record("a", 2)
            }],
        ] {
            assert!(verify(&sites, &["a"], invalid).is_err());
        }
        let reversed = vec![
            Record {
                outcome: Some(Outcome::MissedMutant),
                ..record("b", 3)
            },
            record("a", 2),
        ];
        assert_eq!(
            verify(&sites, &["a", "b"], reversed).unwrap(),
            [Outcome::CaughtMutant, Outcome::MissedMutant]
        );
    }
}
