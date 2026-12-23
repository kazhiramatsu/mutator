//! Select Rust mutants with mutator-core. cargo-mutants owns generation and execution.
#![forbid(unsafe_code)]
mod cache;
mod changes;
mod coverage;
mod inputs;
mod runner;

use anyhow::{Context, Result, ensure};
use clap::{Parser, ValueEnum};
use mutator_core::diff::SelectMode;
use runner::{Candidate, Outcome};
use serde::Serialize;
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
    /// Parallel jobs passed to cargo-mutants.
    #[arg(short = 'j', long)]
    jobs: Option<std::num::NonZeroUsize>,
}

fn read(command: &mut Command) -> Result<String> {
    let output = command
        .output()
        .with_context(|| format!("running {command:?}"))?;
    ensure!(
        output.status.success(),
        "{command:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(String::from_utf8(output.stdout)?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row<'a> {
    id: &'a str,
    name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    covered_by: Option<Vec<String>>,
    decision: &'static str,
    outcome: Option<Outcome>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    total: usize,
    selected: usize,
    run: usize,
    reused: usize,
    missed: usize,
    coverage_pending: bool,
    full_reason: Option<String>,
    mutants: Vec<Row<'a>>,
}

fn execute(args: Args) -> Result<u8> {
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
    let candidates = runner::list()?;
    let changes = if args.all {
        changes::Changes::full("--all")
    } else if let Some(text) = patch {
        match changes::Changes::patch(&text, &candidates) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("invalid diff: {e:#}");
                return Ok(5);
            }
        }
    } else {
        changes::Changes::since(args.since.as_deref().unwrap_or("HEAD"), &candidates)?
    };
    let selected: Vec<&Candidate> = candidates
        .iter()
        .filter(|c| changes.matches(c, mode))
        .collect();
    let mut cache = cache::Cache::load(
        args.cache_key.as_deref(),
        args.coverage,
        args.list || selected.is_empty(),
        &candidates,
    )?;
    if cache.pending && !selected.is_empty() {
        eprintln!("coverage pending: preview is conservative until the tests have been profiled");
    }
    let mut rows = cache.plan(&selected)?;
    let names: Vec<_> = rows
        .iter()
        .filter(|r| r.outcome.is_none())
        .map(|r| r.name)
        .collect();
    let mut code = 0;
    if let Some(reason) = &changes.reason
        && (!args.json || !args.list)
    {
        eprintln!("full workspace: {reason}");
    }
    if !args.list && !names.is_empty() {
        let (exit, outcomes) = runner::run(&names, candidates.len(), args.jobs)?;
        if !matches!(exit, 0 | 2 | 3) {
            return Ok(exit);
        }
        code = exit;
        for row in &mut rows {
            if let Some(&value) = outcomes.get(row.name) {
                row.outcome = Some(value);
                cache.record(row.id, value);
            }
        }
    } else if cache.measured {
        // New test inputs still have to pass the ordinary workspace baseline.
        if !Command::new("cargo")
            .args(["test", "--workspace"])
            .stdout(std::io::stderr())
            .status()?
            .success()
        {
            return Ok(4);
        }
    }
    if !args.list
        && (cache.measured || !names.is_empty())
        && let Some(key) = &args.cache_key
    {
        cache.save(key)?;
    }
    let missed = rows
        .iter()
        .filter(|r| r.outcome == Some(Outcome::MissedMutant))
        .count();
    let report = Report {
        total: candidates.len(),
        selected: selected.len(),
        run: names.len(),
        reused: selected.len() - names.len(),
        missed,
        coverage_pending: cache.pending && !selected.is_empty(),
        full_reason: changes.reason,
        mutants: rows,
    };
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
        }
        eprintln!(
            "selected {}/{} mutants, {} to run, {} reused, {} missed",
            report.selected, report.total, report.run, report.reused, report.missed
        );
    }
    Ok(if !args.list && code == 0 && missed > 0 {
        2
    } else {
        code
    })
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
