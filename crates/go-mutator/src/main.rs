//! Run Go mutation tests from the module root using the shared Rust planner.
#![forbid(unsafe_code)]
mod cache;
mod inventory;
mod overlay;
mod runner;

use anyhow::{Context, Result, ensure};
use clap::{Parser, ValueEnum};
use inventory::Inventory;
use mutator_core::diff::SelectMode;
use mutator_runner::{Language, Outcome, Report, SwitchStats, changes::Changes, plan_rows, read};
use std::{
    env, fs,
    num::NonZeroUsize,
    path::PathBuf,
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
    about = "Run mutation tests on changed Go functions in one module"
)]
struct Args {
    /// Compare with the merge base of this revision and HEAD (defaults to HEAD).
    #[arg(long,conflicts_with_all=["all","diff"])]
    since: Option<String>,
    /// Verify and use a unified diff relative to the module root.
    #[arg(long, conflicts_with = "all")]
    diff: Option<PathBuf>,
    /// Consider all mutations in the module.
    #[arg(long)]
    all: bool,
    /// Select the enclosing function or just the changed operator lines.
    #[arg(long, value_enum, default_value = "function")]
    scope: Scope,
    /// Preview the plan without building or running tests.
    #[arg(long)]
    list: bool,
    /// Emit a single JSON report.
    #[arg(long)]
    json: bool,
    /// Reuse verified results. Change this key for external inputs.
    #[arg(long,value_parser=clap::builder::NonEmptyStringValueParser::new())]
    cache_key: Option<String>,
    /// Build the mutations together and confirm survivors with individual overlays.
    #[arg(long)]
    switch: bool,
    /// Maximum time per test binary in seconds.
    #[arg(long, default_value = "30")]
    timeout: NonZeroUsize,
    /// Maximum parallel Go build and test processes (-p).
    #[arg(short = 'j', long)]
    jobs: Option<NonZeroUsize>,
}

fn execute(args: Args) -> Result<u8> {
    let patch = args.diff.as_ref().map(fs::read_to_string).transpose()?;
    let manifest = PathBuf::from(read(Command::new("go").args(["env", "GOMOD"]))?.trim_end());
    ensure!(
        manifest.is_file() && manifest.ends_with("go.mod"),
        "run inside a Go module"
    );
    env::set_current_dir(manifest.parent().context("missing module root")?)?;
    let inv = Inventory::load()?;
    let changes = if args.all {
        Changes::full("--all")
    } else if let Some(text) = patch {
        match Changes::patch(&text, &inv.candidates, Language::Go) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("invalid diff: {e:#}");
                return Ok(5);
            }
        }
    } else {
        Changes::since(
            args.since.as_deref().unwrap_or("HEAD"),
            &inv.candidates,
            Language::Go,
        )?
    };
    let mode = match args.scope {
        Scope::Function => SelectMode::Scope,
        Scope::Node => SelectMode::Node,
    };
    let selected: Vec<_> = inv
        .candidates
        .iter()
        .filter(|c| changes.matches(c, mode))
        .collect();
    let mut cache = cache::Cache::load(&inv, &args)?;
    let mut rows = plan_rows(&selected, &cache.store.outcomes, |c| {
        cache.stamp(&c.package)
    })?;
    let pending: Vec<_> = selected
        .iter()
        .zip(&rows)
        .filter(|(_, r)| r.outcome.is_none())
        .map(|(&c, _)| c)
        .collect();
    let mut switching = args.switch.then(SwitchStats::default);
    // A newly failing test can be independent of every selected mutant.
    if !args.list && !selected.is_empty() && (!pending.is_empty() || cache.needs_baseline()) {
        let base = runner::test(&args, None)?;
        if !base.valid() {
            eprintln!("unmutated go test failed");
            return Ok(4);
        }
        let results = runner::evaluate(&args, &inv, &pending, &base, &mut switching)?;
        ensure!(results.len() == pending.len(), "incomplete Go mutation run");
        for (row, (outcome, killers)) in
            rows.iter_mut().filter(|r| r.outcome.is_none()).zip(results)
        {
            row.outcome = Some(outcome);
            row.killed_by = killers;
        }
        cache.save(&inv, &args, &rows)?;
    }
    let missed = rows
        .iter()
        .filter(|r| r.outcome == Some(Outcome::MissedMutant))
        .count();
    let timeout = rows.iter().any(|r| r.outcome == Some(Outcome::Timeout));
    let report = Report {
        total: inv.candidates.len(),
        selected: selected.len(),
        run: pending.len(),
        reused: selected.len() - pending.len(),
        missed,
        coverage_pending: false,
        full_reason: changes.reason,
        switching,
        mutants: rows,
    };
    if args.json {
        println!("{}", serde_json::to_string(&report)?);
    } else {
        for row in report.mutants {
            println!(
                "{} {}{} {}",
                row.decision,
                row.name,
                row.outcome.map_or(String::new(), |v| format!(" ({v:?})")),
                row.killed_by.join(", ")
            );
        }
        eprintln!(
            "selected {}/{} mutants, {} to run, {} reused, {} missed",
            report.selected, report.total, report.run, report.reused, missed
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

fn main() -> ExitCode {
    let args = match Args::try_parse() {
        Ok(args) => args,
        Err(e) if e.exit_code() == 0 => e.exit(),
        Err(e) => {
            eprint!("{e}");
            return ExitCode::FAILURE;
        }
    };
    match execute(args) {
        Ok(code) => ExitCode::from(code),
        Err(e) => {
            eprintln!("go-mutator: {e:#}");
            ExitCode::FAILURE
        }
    }
}
