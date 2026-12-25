//! Git selection and verdict reuse for runners with native mutation IDs.
#![forbid(unsafe_code)]
mod cache;
mod external;
pub use external::external;
mod infection;
mod language;
mod mutmut;

use anyhow::{Context, Result, ensure};
use clap::{Parser, ValueEnum};
use mutator_adapter::{Abort, Adapter, History, Observation, Options, Selection};
use mutator_core::diff::SelectMode;
use mutator_runner::{Candidate, Function, Language, Outcome, Position, Report, Row, Span};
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
    /// Preview IDs without running mutants. Cold discovery may run the original tests for coverage.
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
    #[serde(rename = "coveredBy")]
    covered_by: Option<Vec<String>>,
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

#[derive(Clone, Copy, Serialize)]
struct Batch<'a> {
    ids: &'a [&'a str],
    inventory: &'a [Site],
}

trait Runner {
    fn language(&self) -> Language<'_>;
    fn name(&self) -> &str;
    fn baseline_before_discovery(&self) -> bool {
        false
    }
    fn generated(&self, _path: &str) -> bool {
        false
    }
    fn batch_size(&self) -> usize {
        usize::MAX
    }
    fn version(&self) -> Result<String>;
    fn baseline(&self, dir: &Path, discovery_pending: bool) -> Result<bool>;
    fn collect(
        &self,
        dir: &Path,
        jobs: NonZeroUsize,
        batch: Option<Batch<'_>>,
    ) -> Result<Vec<Record>>;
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
    for Record {
        site,
        outcome,
        covered_by,
    } in results
    {
        ensure!(
            covered_by.is_none(),
            "coverage is only valid during discovery"
        );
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

struct Project<'a> {
    args: Args,
    runner: &'a dyn Runner,
    cache: Option<cache::Cache>,
    store: cache::Store,
    tmp: tempfile::TempDir,
    measured: bool,
}

impl Adapter for Project<'_> {
    type Inventory = Vec<Candidate>;
    type Baseline = ();

    fn language(&self) -> Language<'_> {
        self.runner.language()
    }

    fn discover(&mut self) -> Result<Self::Inventory> {
        // Fingerprinting can load the project's autoloader. Wait until the
        // driver has checked an external patch before consulting the cache.
        (self.cache, self.store) = cache::load(&self.args, self.runner)?;
        if self.store.sites.is_empty() {
            // Some runners require a green suite or coverage to enumerate IDs.
            if self.runner.baseline_before_discovery() {
                self.baseline(true)?;
            }
            for row in self.runner.collect(self.tmp.path(), self.args.jobs, None)? {
                ensure!(
                    row.outcome.is_none(),
                    "discovery returned an execution result"
                );
                if let Some(tests) = row.covered_by {
                    self.store.coverage.insert(row.site.id.clone(), tests);
                }
                self.store.sites.push(row.site);
            }
            self.store
                .sites
                .sort_by(|a, b| (&a.file, a.line, &a.id).cmp(&(&b.file, b.line, &b.id)));
        }
        self.store.sites.iter().map(Site::candidate).collect()
    }

    fn fingerprint(&mut self, _: &Self::Inventory, _: bool) -> Result<&dyn History> {
        // Exact workspace matching also guards the inventory loaded before discovery.
        Ok(&self.store)
    }

    fn baseline(&mut self, _: bool) -> Result<()> {
        if !self.measured
            && !self
                .runner
                .baseline(self.tmp.path(), self.store.sites.is_empty())?
        {
            return Err(Abort(4).into());
        }
        self.measured = true;
        Ok(())
    }

    fn execute(
        &mut self,
        _: &Self::Inventory,
        (): (),
        pending: &[&Candidate],
        _: &[Row<'_>],
    ) -> Result<Vec<Observation>> {
        let inventory = &self.store.sites;
        let sites = inventory.iter().map(|s| (s.id.as_str(), s)).collect();
        let mut observations = Vec::with_capacity(pending.len());
        for chunk in pending.chunks(self.runner.batch_size()) {
            let ids: Vec<_> = chunk.iter().map(|c| c.id.as_str()).collect();
            let records = self.runner.collect(
                self.tmp.path(),
                self.args.jobs,
                Some(Batch {
                    ids: &ids,
                    inventory,
                }),
            )?;
            let results = verify(&sites, &ids, records)?;
            observations.extend(
                ids.into_iter()
                    .zip(results)
                    .map(|(id, outcome)| Observation {
                        id: id.into(),
                        outcome,
                        killed_by: vec![],
                    }),
            );
        }
        Ok(observations)
    }

    fn save(&mut self, _: &Self::Inventory, rows: &[Row<'_>]) -> Result<()> {
        if let Some(cache) = &self.cache {
            cache.save(&self.args, self.runner, &mut self.store, rows)?;
        }
        Ok(())
    }

    fn emit(&mut self, report: Report<'_>) -> Result<()> {
        if self.args.json {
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
                report.selected, report.total, report.run, report.reused, report.missed
            );
        }
        Ok(())
    }
}

fn execute(args: Args, runner: &dyn Runner) -> Result<u8> {
    let patch = args.diff.as_ref().map(fs::read_to_string).transpose()?;
    let opts = Options {
        selection: Selection::new(args.all, patch, args.since.clone()),
        scope: match args.scope {
            Scope::Function => SelectMode::Scope,
            Scope::Node => SelectMode::Node,
        },
        preview: args.list,
    };
    let mut project = Project {
        args,
        runner,
        cache: None,
        store: cache::Store::default(),
        tmp: tempfile::tempdir()?,
        measured: false,
    };
    mutator_adapter::run(&mut project, opts)
}

fn run<T: Parser>(name: &str, start: impl FnOnce(T) -> Result<u8>) -> ExitCode {
    let args = match T::try_parse() {
        Ok(args) => args,
        Err(e) if e.exit_code() == 0 => e.exit(),
        Err(e) => {
            eprint!("{e}");
            return ExitCode::FAILURE;
        }
    };
    match start(args) {
        Ok(code) => ExitCode::from(code),
        Err(e) => {
            eprintln!("{name}: {e:#}");
            ExitCode::FAILURE
        }
    }
}

pub fn python() -> std::process::ExitCode {
    run(mutmut::Mutmut.name(), |args| execute(args, &mutmut::Mutmut))
}
pub fn php() -> std::process::ExitCode {
    run(infection::Infection.name(), |args| {
        execute(args, &infection::Infection)
    })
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
            covered_by: None,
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
