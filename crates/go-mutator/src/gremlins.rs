//! Gremlins owns discovery and execution. Only the IDs in the shared
//! planner's pending set may contribute a verdict.
use crate::{Args, inventory::Inventory, runner::Events};
use anyhow::{Context, Result, bail, ensure};
use mutator_runner::{Candidate, Function, Outcome, Position, Span, digest};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    schemata: bool,
    test_selection: bool,
    batches: usize,
    rechecked: usize,
}

pub struct Backend {
    binary: PathBuf,
    config: String,
    module: String,
    pub stats: Stats,
}

#[derive(Deserialize)]
struct Report {
    schema_version: u32,
    go_module: String,
    mutants_total: usize,
    files: Vec<File>,
    verdict: Verdict,
    config: BTreeMap<String, serde_json::Value>,
}
#[derive(Deserialize)]
struct Verdict {
    #[serde(default)]
    exit_code: i32,
    tested: usize,
}
#[derive(Deserialize)]
struct File {
    file_name: String,
    mutations: Vec<Mutation>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
enum Status {
    Runnable,
    Skipped,
    Killed,
    Lived,
    #[serde(rename = "NOT COVERED")]
    NotCovered,
    #[serde(rename = "NOT VIABLE")]
    NotViable,
    #[serde(rename = "TIMED OUT", alias = "RUN TIMED OUT")]
    Timeout,
}

#[derive(Deserialize)]
struct Mutation {
    id: String,
    package: String,
    #[serde(default)]
    function: String,
    #[serde(rename = "type")]
    kind: String,
    status: Status,
    line: usize,
    column: usize,
    end_line: usize,
    end_column: usize,
    #[serde(default)]
    killed_by: Vec<String>,
}

impl Mutation {
    fn span(&self) -> Span {
        Span {
            start: Position {
                line: self.line,
                column: self.column,
            },
            end: Position {
                line: self.end_line,
                column: self.end_column,
            },
        }
    }

    fn candidate(self, file: &str, inv: &Inventory) -> Result<Option<Candidate>> {
        if self.status == Status::Skipped {
            return Ok(None);
        }
        ensure!(
            matches!(self.status, Status::NotCovered | Status::Runnable),
            "unexpected discovery status: {:?}",
            self.status
        );
        let Some(pkg) = inv.packages.get(&self.package) else {
            return Ok(None);
        };
        let path = Path::new(file);
        let Some(name) = path.file_name() else {
            bail!("missing Gremlins source file")
        };
        // Gremlins also walks files excluded by the active Go build tags.
        let source = pkg.dir.join(name);
        if source.strip_prefix(".").unwrap_or(&source) != path
            || !pkg.sources().any(|f| f.as_str() == name)
        {
            return Ok(None);
        }
        ensure!(
            self.line > 0
                && self.column > 0
                && self.end_column > 0
                && (self.end_line, self.end_column) > (self.line, self.column)
                && self.id.starts_with(&format!("{file}:"))
                && !self.id.contains(','),
            "invalid or ambiguous Gremlins mutation: {}",
            self.id
        );
        let mut scope = self.span();
        if let Some(s) = pkg
            .scopes
            .as_ref()
            .and_then(|map| map.get(file))
            .and_then(|scopes| {
                scopes.iter().find(|s| {
                    (s.start.line, s.start.column) <= (self.line, self.column)
                        && (self.end_line, self.end_column) <= (s.end.line, s.end.column)
                })
            })
        {
            scope.start.line = s.start.line;
            scope.start.column = s.start.column;
            scope.end.line = s.end.line;
            scope.end.column = s.end.column;
        }
        Ok(Some(Candidate {
            name: format!("{file}:{}:{}: {}", self.line, self.column, self.id),
            span: self.span(),
            id: self.id,
            file: file.into(),
            package: self.package,
            genre: self.kind,
            replacement: String::new(),
            function: Some(Function {
                function_name: self.function,
                span: scope,
            }),
        }))
    }
}

fn command(binary: &Path, args: &Args) -> Command {
    let mut cmd = Command::new(binary);
    cmd.args([
        "unleash",
        "--output=-",
        "--ci-output=",
        "--cache-dir=",
        "--diff=",
        "--coverage-profile-out=",
        "--integration=false",
        "--cross-package",
        "--tags=",
    ])
    .arg(format!("--timeout-min={}s", args.timeout))
    .arg(format!("--timeout-max={}s", args.timeout));
    if let Some(j) = args.jobs {
        cmd.arg(format!("--workers={j}"));
    }
    cmd
}

fn invoke(cmd: &mut Command) -> Result<Report> {
    let out = cmd.output().context("running gremlins unleash")?;
    let code = out.status.code().context("Gremlins interrupted")?;
    ensure!(
        matches!(code, 0 | 13..=16),
        "Gremlins exited with {code}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let report: Report = serde_json::from_slice(&out.stdout)
        .context("invalid Gremlins report (expected v0.10.1 schema 1)")?;
    ensure!(
        report.schema_version == 1
            && report.verdict.exit_code == code
            && report.mutants_total
                == report
                    .files
                    .iter()
                    .map(|f| f.mutations.len())
                    .sum::<usize>(),
        "inconsistent Gremlins report"
    );
    Ok(report)
}

type ResultRow = (Outcome, Vec<String>);

enum Pass {
    Planned,
    FullSuite,
    Individual,
}

impl Backend {
    pub fn discover(args: &Args, inv: &mut Inventory) -> Result<Self> {
        let binary = env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .map(|dir| dir.join(format!("gremlins{}", env::consts::EXE_SUFFIX)))
            .find(|p| p.is_file())
            .context("install gremlins v0.10.1 on PATH to use --runner gremlins")?
            .canonicalize()?;
        // Even --dry-run would run tests for coverage. A header-only profile
        // disables that step. Its coverage and verdicts are never used.
        let profile = tempfile::NamedTempFile::new()?;
        fs::write(profile.path(), "mode: set\n")?;
        let mut report = invoke(
            command(&binary, args)
                .args([
                    "--dry-run",
                    "--mutant=",
                    "--test-selection=false",
                    "--schemata=false",
                    "--coverage-elapsed=1ms",
                    "--coverage-profile",
                ])
                .arg(profile.path()),
        )?;
        ensure!(
            report.verdict.exit_code == 0 && report.verdict.tested == 0,
            "expected discovery without mutation tests"
        );
        report.config.remove("unleash.coverage-profile");
        let mut sites = BTreeMap::new();
        for file in report.files {
            for mutation in file.mutations {
                if let Some(c) = mutation.candidate(&file.file_name, inv)? {
                    ensure!(
                        sites.insert(c.id.clone(), c).is_none(),
                        "duplicate Gremlins ID"
                    );
                }
            }
        }
        inv.candidates = sites.into_values().collect();
        inv.candidates.sort_by(|a, b| {
            (&a.file, a.span.start.line, a.span.start.column).cmp(&(
                &b.file,
                b.span.start.line,
                b.span.start.column,
            ))
        });
        Ok(Self {
            binary,
            config: digest(&report.config),
            module: report.go_module,
            stats: Stats {
                schemata: args.switch,
                test_selection: args.test_selection,
                batches: 0,
                rechecked: 0,
            },
        })
    }

    pub fn fingerprint(&self) -> Result<String> {
        // go install builds can all report "version dev".
        Ok(digest(&(
            "gremlins-v1",
            &self.config,
            blake3::hash(&fs::read(&self.binary)?).to_hex().as_str(),
        )))
    }

    fn batch(
        &mut self,
        args: &Args,
        sites: &[&Candidate],
        pass: Pass,
    ) -> Result<BTreeMap<String, Mutation>> {
        let schemata = args.switch && !matches!(pass, Pass::Individual);
        let selection = args.test_selection && matches!(pass, Pass::Planned);
        let ids = sites
            .iter()
            .map(|c| c.id.as_str())
            .collect::<Vec<_>>()
            .join(",");
        self.stats.batches += 1;
        let report = invoke(
            command(&self.binary, args)
                .args(["--dry-run=false", "--coverage-profile="])
                .arg(format!("--schemata={schemata}"))
                .arg(format!("--test-selection={selection}"))
                .arg("--mutant")
                .arg(ids),
        )?;
        ensure!(
            report.go_module == self.module,
            "Gremlins module changed during execution"
        );
        validate(report, sites)
    }

    pub fn evaluate(
        &mut self,
        args: &Args,
        pending: &[&Candidate],
        base: &Events,
    ) -> Result<Vec<ResultRow>> {
        // Gremlins names tests as import/path.Test, go-mutator uses import/path::Test.
        let passed: BTreeMap<_, _> = base
            .passed
            .iter()
            .map(|id| (id.replacen("::", ".", 1), id))
            .collect();
        ensure!(
            passed.len() == base.passed.len(),
            "ambiguous Gremlins test names"
        );
        let mut results = Vec::with_capacity(pending.len());
        let mut rest = pending;
        // Keep --mutant bounded on large modules. Every batch is checked
        // against its own exact set of IDs, including the retry batch.
        while !rest.is_empty() {
            let mut size = 0;
            let count = rest
                .iter()
                .take_while(|c| {
                    size += c.id.len() + 1;
                    size <= 16000
                })
                .count();
            ensure!(count > 0, "Gremlins mutation ID exceeds command size limit");
            let (sites, remaining) = rest.split_at(count);
            rest = remaining;
            let mut outcomes = self.batch(args, sites, Pass::Planned)?;
            if args.test_selection {
                let retry: Vec<_> = sites
                    .iter()
                    .copied()
                    .filter(|c| {
                        matches!(outcomes[&c.id].status, Status::Lived | Status::NotCovered)
                    })
                    .collect();
                if !retry.is_empty() {
                    self.stats.rechecked += retry.len();
                    outcomes.extend(self.batch(args, &retry, Pass::FullSuite)?);
                }
            }
            // A panic in init can kill a test binary before any named test
            // starts. Require an independent, unfiltered single-edit kill.
            let unnamed: Vec<_> = sites
                .iter()
                .copied()
                .filter(|c| {
                    let m = &outcomes[&c.id];
                    m.status == Status::Killed && m.killed_by.is_empty()
                })
                .collect();
            if !unnamed.is_empty() {
                self.stats.rechecked += unnamed.len();
                let confirmed = self.batch(args, &unnamed, Pass::Individual)?;
                for m in confirmed.values() {
                    ensure!(
                        m.status == Status::Killed,
                        "unconfirmed Gremlins kill: {}",
                        m.id
                    );
                }
                outcomes.extend(confirmed);
            }
            for c in sites {
                let m = &outcomes[&c.id];
                let mut killers = Vec::new();
                let outcome = match m.status {
                    Status::Killed => {
                        killers.extend(
                            m.killed_by
                                .iter()
                                .filter_map(|id| passed.get(id).copied())
                                .cloned(),
                        );
                        killers.sort();
                        killers.dedup();
                        ensure!(
                            m.killed_by.is_empty() || !killers.is_empty(),
                            "Gremlins kill without a passing baseline test: {}",
                            c.id
                        );
                        Outcome::CaughtMutant
                    }
                    Status::Lived => Outcome::MissedMutant,
                    Status::NotViable => Outcome::Unviable,
                    Status::Timeout => Outcome::Timeout,
                    other => bail!("no verified verdict for {} ({other:?})", c.id),
                };
                results.push((outcome, killers));
            }
        }
        Ok(results)
    }
}

fn validate(report: Report, sites: &[&Candidate]) -> Result<BTreeMap<String, Mutation>> {
    let expected: BTreeMap<_, _> = sites.iter().map(|c| (c.id.as_str(), *c)).collect();
    let mut results = BTreeMap::new();
    let mut exit = 0;
    let mut tested = 0;
    for file in report.files {
        for m in file.mutations {
            let c = expected
                .get(m.id.as_str())
                .context("unexpected Gremlins ID")?;
            ensure!(
                file.file_name == c.file
                    && m.package == c.package
                    && m.kind == c.genre
                    && (m.line, m.column, m.end_line, m.end_column)
                        == (
                            c.span.start.line,
                            c.span.start.column,
                            c.span.end.line,
                            c.span.end.column
                        ),
                "Gremlins mutation changed: {}",
                m.id
            );
            let status = match m.status {
                Status::Killed => 0,
                Status::Lived => 13,
                Status::NotCovered => 14,
                Status::Timeout => 15,
                Status::NotViable => 16,
                other => bail!("unsupported Gremlins result: {other:?}"),
            };
            if m.status != Status::NotCovered {
                tested += 1;
            }
            // A timeout takes priority even over NOT VIABLE (16).
            if status == 15 || exit != 15 && status > exit {
                exit = status;
            }
            ensure!(
                results.insert(m.id.clone(), m).is_none(),
                "duplicate Gremlins result"
            );
        }
    }
    ensure!(
        results.len() == sites.len()
            && tested == report.verdict.tested
            && exit == report.verdict.exit_code,
        "incomplete or inconsistent Gremlins batch"
    );
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reject_mismatched_or_incomplete_results_before_caching() {
        let row = json!({
            "id":"x.go:F:ARITHMETIC_BASE#1", "package":"example", "type":"ARITHMETIC_BASE",
            "status":"LIVED", "line":2, "column":6, "end_line":2, "end_column":7
        });
        let original: Mutation = serde_json::from_value(row.clone()).unwrap();
        let site = Candidate {
            span: original.span(),
            id: original.id,
            package: original.package,
            genre: original.kind,
            file: "x.go".into(),
            function: None,
            name: String::new(),
            replacement: String::new(),
        };
        let check = |rows: Vec<serde_json::Value>, tested, exit| {
            let report = json!({
                "schema_version":1, "go_module":"example", "mutants_total":rows.len(),
                "files":[{"file_name":"x.go", "mutations":rows}],
                "verdict":{"exit_code":exit, "tested":tested}, "config":{}
            });
            serde_json::from_value(report).is_ok_and(|report| validate(report, &[&site]).is_ok())
        };
        assert!(check(vec![row.clone()], 1, 13));
        assert!(!check(vec![], 0, 0));
        assert!(!check(vec![row.clone(), row.clone()], 2, 13));
        assert!(!check(vec![row.clone()], 1, 0));
        for (key, value) in [
            ("id", json!("another")),
            ("line", json!(4)),
            ("status", json!("FLAKY")),
        ] {
            let mut changed = row.clone();
            changed[key] = value;
            assert!(!check(vec![changed], 1, 13));
        }
        assert!(!check(vec![row], 0, 13));
    }
}
