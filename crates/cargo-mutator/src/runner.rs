use crate::read;
use anyhow::{Context, Result, bail, ensure};
use mutator_core::diff::Range;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    num::NonZeroUsize,
    process::Command,
};

#[derive(Deserialize)]
struct Position {
    line: usize,
}

#[derive(Deserialize)]
struct Span {
    start: Position,
    end: Position,
}

impl Span {
    // cargo-mutants intersects inclusive source lines. Half-open line intervals
    // avoid conflating its columns with JavaScript's UTF-16 offsets.
    fn lines(&self) -> Range {
        Range {
            start: self.start.line,
            end: self.end.line + 1,
        }
    }
}

#[derive(Deserialize)]
struct Function {
    function_name: String,
    span: Span,
}

#[derive(Deserialize)]
pub struct Candidate {
    pub name: String,
    pub file: String,
    span: Span,
    function: Option<Function>,
}

impl Candidate {
    pub fn node(&self) -> Range {
        self.span.lines()
    }
    pub fn scope(&self) -> Range {
        self.function
            .as_ref()
            .map_or_else(|| self.node(), |f| f.span.lines())
    }
    pub fn scope_id(&self) -> &str {
        self.function
            .as_ref()
            .map_or(&self.name, |f| &f.function_name)
    }
}

fn command(filter: Option<&str>) -> Command {
    let mut cmd = Command::new("cargo");
    cmd.args([
        "mutants",
        "--workspace",
        "--test-workspace",
        "true",
        "--colors",
        "never",
        "--line-col",
        "true",
    ]);
    if let Some(re) = filter {
        cmd.arg("--re").arg(re);
    }
    cmd
}

pub fn list() -> Result<Vec<Candidate>> {
    list_filtered(None)
}

fn list_filtered(filter: Option<&str>) -> Result<Vec<Candidate>> {
    let text = read(command(filter).args(["--list", "--json"]))?;
    let candidates: Vec<Candidate> =
        serde_json::from_str(&text).context("reading cargo mutants --list --json")?;
    let mut seen = HashSet::new();
    for c in &candidates {
        ensure!(
            seen.insert(&c.name),
            "ambiguous cargo-mutants name: {}",
            c.name
        );
    }
    Ok(candidates)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum Outcome {
    CaughtMutant,
    MissedMutant,
    Unviable,
    Timeout,
}

#[derive(Deserialize)]
struct Outcomes {
    outcomes: Vec<Record>,
}
#[derive(Deserialize)]
struct Record {
    scenario: Scenario,
    summary: String,
}
#[derive(Deserialize)]
enum Scenario {
    Baseline,
    Mutant { name: String },
}

fn checked_results(text: &str, expected: &[&str], exit: u8) -> Result<HashMap<String, Outcome>> {
    let records: Outcomes = serde_json::from_str(text)?;
    let mut baseline = false;
    let mut rows = HashMap::new();
    let names: HashSet<_> = expected.iter().copied().collect();
    for record in records.outcomes {
        match record.scenario {
            Scenario::Baseline => {
                ensure!(!baseline && record.summary == "Success", "invalid baseline");
                baseline = true;
            }
            Scenario::Mutant { name } => {
                ensure!(names.contains(name.as_str()), "unexpected mutant {name}");
                let outcome = match record.summary.as_str() {
                    "CaughtMutant" => Outcome::CaughtMutant,
                    "MissedMutant" => Outcome::MissedMutant,
                    "Unviable" => Outcome::Unviable,
                    "Timeout" => Outcome::Timeout,
                    other => bail!("unsupported outcome {other} for {name}"),
                };
                ensure!(
                    rows.insert(name, outcome).is_none(),
                    "duplicate mutant result"
                );
            }
        }
    }
    ensure!(
        baseline && rows.len() == expected.len(),
        "incomplete cargo-mutants run: {} of {} results",
        rows.len(),
        expected.len()
    );
    let expected_exit = rows
        .values()
        .map(|outcome| match outcome {
            Outcome::Timeout => 3,
            Outcome::MissedMutant => 2,
            _ => 0,
        })
        .max()
        .unwrap_or(0);
    ensure!(
        exit == expected_exit,
        "cargo-mutants exit {exit} disagrees with outcomes (expected {expected_exit})"
    );
    Ok(rows)
}

pub fn run(
    names: &[&str],
    total: usize,
    jobs: Option<NonZeroUsize>,
) -> Result<(u8, HashMap<String, Outcome>)> {
    let mut results = HashMap::new();
    let mut exit = 0;
    // A missing output file must never be mistaken for a previous run's verdicts.
    fs::create_dir_all("target/mutator")?;
    let run_dir = tempfile::Builder::new()
        .prefix("run-")
        .tempdir_in("target/mutator")?
        .keep();
    eprintln!("cargo-mutants output: {}", run_dir.display());
    // Bound each argument, including escaped punctuation and Unicode, on large diffs.
    let mut rest = names;
    let mut batch = 0;
    while !rest.is_empty() {
        let (count, filter) = if names.len() == total {
            (total, None)
        } else {
            let mut size = 0;
            let count = rest
                .iter()
                .take_while(|name| {
                    size += 2 * name.len() + 1;
                    size <= 16000
                })
                .count()
                .max(1);
            let alternatives = rest[..count]
                .iter()
                .map(|s| regex::escape(s))
                .collect::<Vec<_>>()
                .join("|");
            (count, Some(format!(r"\A(?:{alternatives})\z")))
        };
        let (requested, remaining) = rest.split_at(count);
        rest = remaining;
        // Local cargo-mutants configuration can interact with --re. Check
        // the effective filter before spending time on the wrong mutants.
        if filter.is_some() {
            let filtered = list_filtered(filter.as_deref())?;
            let expected: HashSet<_> = requested.iter().copied().collect();
            ensure!(
                filtered.len() == requested.len()
                    && filtered.iter().all(|c| expected.contains(c.name.as_str())),
                "cargo-mutants filter did not select the requested mutants"
            );
        }
        let mut cmd = command(filter.as_deref());
        batch += 1;
        let dir = run_dir.join(format!("batch-{batch}"));
        fs::create_dir(&dir)?;
        cmd.arg("--output").arg(&dir);
        if let Some(n) = jobs {
            cmd.arg("-j").arg(n.to_string());
        }
        let code = cmd
            .stdout(std::io::stderr())
            .status()
            .context("running cargo mutants")?
            .code()
            .and_then(|c| u8::try_from(c).ok())
            .unwrap_or(1);
        if !matches!(code, 0 | 2 | 3) {
            return Ok((code, HashMap::new()));
        }
        exit = exit.max(code);
        let text = fs::read_to_string(dir.join("mutants.out/outcomes.json"))?;
        results.extend(checked_results(&text, requested, code)?);
    }
    Ok((exit, results))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reject_unverified_verdicts() {
        let baseline = json!({"scenario":"Baseline","summary":"Success"});
        let caught = json!({"scenario":{"Mutant":{"name":"a"}},"summary":"CaughtMutant"});
        let invalid = [
            json!([caught]),
            json!([baseline]),
            json!([baseline, baseline, caught]),
            json!([baseline, caught, caught]),
            json!([baseline, {"scenario":{"Mutant":{"name":"other"}},"summary":"CaughtMutant"}]),
            json!([{"scenario":"Baseline","summary":"Failure"},caught]),
            json!([baseline, {"scenario":{"Mutant":{"name":"a"}},"summary":"Unknown"}]),
        ];
        for records in invalid {
            let text = json!({"outcomes":records}).to_string();
            assert!(checked_results(&text, &["a"], 0).is_err(), "{text}");
        }
    }

    #[test]
    fn require_timeout_exit_even_with_misses() {
        let text = json!({"outcomes":[
            {"scenario":"Baseline","summary":"Success"},
            {"scenario":{"Mutant":{"name":"a"}},"summary":"Timeout"},
            {"scenario":{"Mutant":{"name":"b"}},"summary":"MissedMutant"},
            {"scenario":{"Mutant":{"name":"c"}},"summary":"Unviable"}
        ]})
        .to_string();
        let names = &["a", "b", "c"];
        assert!(checked_results(&text, names, 2).is_err());
        let results = checked_results(&text, names, 3).unwrap();
        assert_eq!(results["a"], Outcome::Timeout);
        assert_eq!(results["b"], Outcome::MissedMutant);
        assert_eq!(results["c"], Outcome::Unviable);
    }
}
