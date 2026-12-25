//! Run Go mutation tests from the module root using the shared Rust planner.
#![forbid(unsafe_code)]
mod cache;
mod gremlins;
mod guard;
mod inventory;
mod language;
mod overlay;
mod runner;

use anyhow::{Context, Result, ensure};
use clap::{Parser, ValueEnum};
use inventory::Inventory;
use mutator_adapter::{Abort, Adapter, History, Observation, Options, Selection};
use mutator_core::diff::SelectMode;
use mutator_runner::{Candidate, Language, Report, Row, SwitchStats, read};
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

#[derive(Clone, Copy, ValueEnum, PartialEq, Eq)]
enum Runner {
    Builtin,
    Gremlins,
}

#[derive(Parser)]
#[command(
    version,
    about = "Run mutation tests on changed Go functions in one module"
)]
struct Args {
    /// Effective -exec from the module's Go environment.
    #[arg(skip)]
    wrapper: String,
    /// Generate and test mutants with the built-in runner or Gremlins.
    #[arg(long, value_enum, default_value = "builtin")]
    runner: Runner,
    /// Use Gremlins' test map first. Recheck inconclusive results with all dependent tests.
    #[arg(long)]
    test_selection: bool,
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
    /// Build mutations together (Gremlins schemata or built-in Go overlays).
    #[arg(long)]
    switch: bool,
    /// Maximum time per test binary in seconds.
    #[arg(long, default_value = "30")]
    timeout: NonZeroUsize,
    /// Limit Go parallelism (-p) and Gremlins workers.
    #[arg(short = 'j', long)]
    jobs: Option<NonZeroUsize>,
}

fn execute(mut args: Args) -> Result<u8> {
    ensure!(
        !args.test_selection || args.runner == Runner::Gremlins,
        "--test-selection requires --runner gremlins"
    );
    let patch = args.diff.as_ref().map(fs::read_to_string).transpose()?;
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "UPPERCASE")]
    struct GoEnv {
        gomod: PathBuf,
        goflags: String,
    }
    let env: GoEnv = serde_json::from_str(&read(
        Command::new("go").args(["env", "-json", "GOMOD", "GOFLAGS"]),
    )?)?;
    args.wrapper = guard::wrapper(&env.goflags)?.to_owned();
    let manifest = env.gomod;
    ensure!(
        manifest.is_file() && manifest.ends_with("go.mod"),
        "run inside a Go module"
    );
    env::set_current_dir(manifest.parent().context("missing module root")?)?;
    let mode = match args.scope {
        Scope::Function => SelectMode::Scope,
        Scope::Node => SelectMode::Node,
    };
    let options = Options {
        selection: Selection::new(args.all, patch, args.since.take()),
        scope: mode,
        preview: args.list,
    };
    let switching = (args.switch && args.runner == Runner::Builtin).then(SwitchStats::default);
    mutator_adapter::run(
        &mut Go {
            args,
            gremlins: None,
            cache: cache::Cache::default(),
            switching,
        },
        options,
    )
}

struct Go {
    args: Args,
    gremlins: Option<gremlins::Backend>,
    cache: cache::Cache,
    switching: Option<SwitchStats>,
}
impl AsRef<[Candidate]> for Inventory {
    fn as_ref(&self) -> &[Candidate] {
        &self.candidates
    }
}
impl Adapter for Go {
    type Inventory = Inventory;
    type Baseline = runner::Events;
    fn language(&self) -> Language<'_> {
        language::LANGUAGE
    }
    fn discover(&mut self) -> Result<Inventory> {
        let mut inv = Inventory::load(&self.args)?;
        if self.args.runner == Runner::Gremlins {
            self.gremlins = Some(gremlins::Backend::discover(&self.args, &mut inv)?);
        }
        Ok(inv)
    }
    fn fingerprint(&mut self, inv: &Inventory, _: bool) -> Result<&dyn History> {
        self.cache = cache::Cache::load(inv, &self.args, self.gremlins.as_ref())?;
        Ok(&self.cache)
    }
    fn baseline(&mut self, _: bool) -> Result<Self::Baseline> {
        let base = runner::test(&self.args, None)?;
        if !base.valid() {
            eprintln!("unmutated go test failed");
            return Err(Abort(4).into());
        }
        Ok(base)
    }
    fn execute(
        &mut self,
        inv: &Inventory,
        base: Self::Baseline,
        pending: &[&Candidate],
        _: &[Row<'_>],
    ) -> Result<Vec<Observation>> {
        let results = if let Some(backend) = &mut self.gremlins {
            backend.evaluate(&self.args, pending, &base)?
        } else {
            runner::evaluate(&self.args, inv, pending, &base, &mut self.switching)?
        };
        ensure!(results.len() == pending.len(), "incomplete Go mutation run");
        Ok(pending
            .iter()
            .zip(results)
            .map(|(c, (outcome, killed_by))| Observation {
                id: c.id.clone(),
                outcome,
                killed_by,
            })
            .collect())
    }
    fn save(&mut self, inv: &Inventory, rows: &[Row<'_>]) -> Result<()> {
        self.cache
            .save(inv, &self.args, rows, self.gremlins.as_ref())
    }
    fn emit(&mut self, mut report: Report<'_>) -> Result<()> {
        let args = &self.args;
        report.switching = self.switching.take();
        if args.json {
            #[derive(serde::Serialize)]
            struct GoReport<'a> {
                #[serde(flatten)]
                report: Report<'a>,
                #[serde(skip_serializing_if = "Option::is_none")]
                gremlins: Option<gremlins::Stats>,
            }
            println!(
                "{}",
                serde_json::to_string(&GoReport {
                    report,
                    gremlins: self.gremlins.take().map(|b| b.stats)
                })?
            );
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
                report.selected, report.total, report.run, report.reused, report.missed
            );
        }
        Ok(())
    }
}

fn main() -> ExitCode {
    if env::args_os().nth(1).is_some_and(|arg| arg == guard::FLAG) {
        return match guard::run() {
            Ok(code) => ExitCode::from(code),
            Err(e) => {
                eprintln!("go-mutator: {e:#}");
                ExitCode::FAILURE
            }
        };
    }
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
