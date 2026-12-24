//! Select Rust mutants with mutator-core and execute cargo-mutants candidates.
#![forbid(unsafe_code)]
mod cache;
mod coverage;
mod inputs;
mod language;
mod nextest;
mod runner;
mod switching;

use anyhow::{Context, Result};
use clap::{Parser, ValueEnum};
use mutator_adapter::{Abort, Adapter, History, Observation, Options, Selection};
use mutator_core::diff::SelectMode;
use mutator_runner::{Candidate, Language, Outcome, Report, Row, read};
use std::{
    env, fs,
    path::PathBuf,
    process::{Command, ExitCode},
};

#[derive(Debug, Clone, Copy, ValueEnum)]
enum Scope {
    Function,
    Node,
}

#[derive(Parser)]
#[command(
    name = "cargo mutator",
    bin_name = "cargo mutator",
    version,
    about = "Run cargo-mutants on changed Rust functions using the mutator planner"
)]
struct Args {
    /// Compare the working tree to the merge base with this revision (defaults to HEAD).
    #[arg(long, conflicts_with_all = ["all","diff"])]
    since: Option<String>,
    /// Read a workspace-relative unified diff file and verify its new side.
    #[arg(long, conflicts_with = "all")]
    diff: Option<PathBuf>,
    /// Consider all mutants, without diff selection.
    #[arg(long)]
    all: bool,
    /// Match changed functions or individual mutation spans.
    #[arg(long, value_enum, default_value = "function")]
    scope: Scope,
    /// Plan without running a baseline or testing any mutants.
    #[arg(long)]
    list: bool,
    /// Emit one JSON report on stdout. Runner output goes to stderr.
    #[arg(long)]
    json: bool,
    /// Enable verdict reuse. Change this key when external test inputs change.
    #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
    cache_key: Option<String>,
    /// Measure individual libtest cases with LLVM to reuse unaffected results across edits.
    #[arg(long, requires = "cache_key")]
    coverage: bool,
    /// Enable coverage and run prior killers first with cargo-nextest. Confirm survivors with cargo test.
    #[arg(long, requires = "cache_key")]
    nextest: bool,
    /// Experimentally compile multiple mutants together and switch them at runtime with nextest.
    #[arg(long)]
    switch: bool,
    /// Parallel jobs passed to cargo-mutants.
    #[arg(short = 'j', long)]
    jobs: Option<std::num::NonZeroUsize>,
}

fn execute(mut args: Args) -> Result<u8> {
    let patch = args.diff.as_ref().map(fs::read_to_string).transpose()?;
    let manifest = read(Command::new("cargo").args([
        "locate-project",
        "--workspace",
        "--message-format",
        "plain",
    ]))?;
    let path = PathBuf::from(manifest.trim_end());
    env::set_current_dir(path.parent().context("missing workspace root")?)?;
    let mode = match args.scope {
        Scope::Function => SelectMode::Scope,
        Scope::Node => SelectMode::Node,
    };
    let options = Options {
        selection: Selection::new(args.all, patch, args.since.take()),
        scope: mode,
        preview: args.list,
    };
    let switching = args.switch.then(switching::Stats::default);
    mutator_adapter::run(
        &mut Cargo {
            args,
            switching,
            filters: nextest::Batches::default(),
            cache: cache::Cache::default(),
        },
        options,
    )
}

struct Cargo {
    args: Args,
    switching: Option<switching::Stats>,
    cache: cache::Cache,
    filters: nextest::Batches,
}

impl Adapter for Cargo {
    type Inventory = Vec<Candidate>;
    type Baseline = ();
    fn language(&self) -> Language<'_> {
        language::LANGUAGE
    }
    fn discover(&mut self) -> Result<Self::Inventory> {
        runner::list()
    }
    fn fingerprint(&mut self, candidates: &Self::Inventory, preview: bool) -> Result<&dyn History> {
        let args = &self.args;
        let mode = match (args.switch, args.nextest, args.coverage) {
            (true, true, _) => cache::Mode::SwitchNextest,
            (true, false, true) => cache::Mode::SwitchCoverage,
            (true, false, false) => cache::Mode::Switch,
            (false, true, _) => cache::Mode::Nextest,
            (false, false, true) => cache::Mode::Coverage,
            (false, false, false) => cache::Mode::Workspace,
        };

        self.cache = cache::Cache::load(args.cache_key.as_deref(), mode, preview, candidates)?;
        Ok(&self.cache)
    }
    fn baseline(&mut self, pending: bool) -> Result<()> {
        // cargo-mutants verifies its own baseline. A filtered nextest run cannot
        // check unrelated tests or doctests, nor can reusing all verdicts.
        if (!pending || self.args.nextest || self.args.switch)
            && !Command::new("cargo")
                .args(["test", "--workspace"])
                .stdout(std::io::stderr())
                .status()?
                .success()
        {
            return Err(Abort(4).into());
        }
        Ok(())
    }
    fn execute(
        &mut self,
        candidates: &Self::Inventory,
        (): (),
        pending: &[&Candidate],
        rows: &[Row<'_>],
    ) -> Result<Vec<Observation>> {
        let args = &self.args;
        let names: Vec<_> = pending.iter().map(|c| c.name.as_str()).collect();
        let engine = self.switching.as_mut().and_then(|stats| {
            switching::Engine::prepare(pending, stats)
                .inspect_err(|e| eprintln!("switching unavailable, using cargo-mutants: {e:#}"))
                .ok()
        });
        let mut run = if args.nextest {
            nextest::run(
                rows,
                candidates.len(),
                args.jobs,
                engine.as_ref(),
                &mut self.filters,
            )?
        } else if let Some(engine) = &engine {
            nextest::confirm(
                engine.run(&names, &engine.all),
                rows,
                candidates.len(),
                args.jobs,
            )?
        } else {
            runner::run(&names, candidates.len(), args.jobs, runner::Tool::Default)?
        };
        if !matches!(run.exit, 0 | 2 | 3) {
            return Err(Abort(run.exit).into());
        }
        if let Some(stats) = &mut self.switching {
            if engine.is_some() {
                stats.confirmed = run.killers.len();
            }
            stats.fallback = names.len() - stats.confirmed;
            eprintln!(
                "switching: {} build attempts, {} instrumented, {} confirmed, {} fallback",
                stats.builds, stats.instrumented, stats.confirmed, stats.fallback
            );
        }

        anyhow::ensure!(
            run.outcomes.len() == pending.len(),
            "incomplete cargo-mutants batch"
        );
        pending
            .iter()
            .map(|site| {
                Ok(Observation {
                    id: site.id.clone(),
                    outcome: run
                        .outcomes
                        .remove(&site.name)
                        .context("missing mutation verdict")?,
                    killed_by: run.killers.remove(&site.name).unwrap_or_default(),
                })
            })
            .collect()
    }
    fn save(&mut self, _: &Self::Inventory, rows: &[Row<'_>]) -> Result<()> {
        if let Some(key) = &self.args.cache_key {
            for row in rows.iter().filter(|row| row.decision == "run") {
                self.cache.record(
                    row.id,
                    row.outcome.context("missing mutation verdict")?,
                    &row.killed_by,
                );
            }
            self.cache.save(key)?;
        }
        Ok(())
    }
    fn emit(&mut self, mut report: Report<'_>) -> Result<()> {
        let args = &self.args;
        report.switching = self.switching.take();
        for row in &mut report.mutants {
            row.nextest_filters = self.filters.remove(row.id).unwrap_or_default();
        }
        if report.coverage_pending {
            eprintln!(
                "coverage pending: preview is conservative until the tests have been profiled"
            );
        }
        if let Some(reason) = &report.full_reason
            && (!args.json || !args.list)
        {
            eprintln!("full workspace: {reason}");
        }
        if args.json {
            println!("{}", serde_json::to_string(&report)?);
        } else {
            for row in report.mutants {
                if args.list || row.decision == "reuse" {
                    println!(
                        "{} {}{}",
                        row.decision,
                        row.name,
                        row.outcome.map_or(String::new(), |o| format!(" ({o:?})"))
                    );
                }
                if !row.killed_by.is_empty() {
                    println!("caught {} by {}", row.name, row.killed_by.join(", "));
                }
            }
            eprintln!(
                "selected {}/{} mutants, {} to run, {} reused, {} missed",
                report.selected, report.total, report.run, report.reused, report.missed
            );
        }
        Ok(())
    }
}

fn main() -> ExitCode {
    let mut argv = env::args_os();
    let bin = argv.next();
    let mut args = argv.peekable();
    if args.peek().is_some_and(|a| a == "mutator") {
        args.next();
    }
    let args = match Args::try_parse_from(bin.into_iter().chain(args)) {
        Ok(args) => args,
        Err(e) if e.exit_code() == 0 => e.exit(),
        Err(e) => {
            // Reserve exit 2 for missed mutants.
            eprint!("{e}");
            return ExitCode::FAILURE;
        }
    };
    match execute(args) {
        Ok(code) => ExitCode::from(code),
        Err(e) => {
            eprintln!("cargo mutator: {e:#}");
            if e.is::<coverage::BaselineFailed>() {
                ExitCode::from(4)
            } else {
                ExitCode::FAILURE
            }
        }
    }
}
