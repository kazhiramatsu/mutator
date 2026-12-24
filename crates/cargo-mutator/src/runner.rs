use crate::{nextest, read};
use anyhow::{Context, Result, bail, ensure};
use mutator_core::diff::Range;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Deserialize)]
pub struct Position {
    pub line: usize,
    pub column: usize,
}

#[derive(Deserialize)]
pub struct Span {
    pub start: Position,
    pub end: Position,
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
pub struct Function {
    function_name: String,
    pub span: Span,
}

#[derive(Deserialize)]
pub struct Candidate {
    #[serde(skip)]
    pub id: String,
    pub name: String,
    pub file: String,
    package: String,
    pub genre: String,
    pub replacement: String,
    pub span: Span,
    pub function: Option<Function>,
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
            .map_or(&self.id, |f| &f.function_name)
    }
}

// cargo-mutants uses current coordinates for --re. Keep those names for
// execution and use an occurrence number within the function for storage.
fn identify(candidates: &mut [Candidate]) -> Result<()> {
    let mut sites: Vec<_> = candidates.iter_mut().collect();
    sites.sort_by_key(|c| (c.span.start.line, c.span.start.column));
    let mut counts = HashMap::<_, usize>::new();
    for c in sites {
        let prefix = format!("{}:{}:{}: ", c.file, c.span.start.line, c.span.start.column);
        let description = c
            .name
            .strip_prefix(&prefix)
            .context("missing cargo-mutants location")?;
        let base = serde_json::to_string(&(
            &c.package,
            &c.file,
            c.function.as_ref().map(|f| &f.function_name),
            &c.genre,
            description,
            &c.replacement,
        ))?;
        let ordinal = counts.entry(base.clone()).or_default();
        c.id = format!("{}-{ordinal}", blake3::hash(base.as_bytes()).to_hex());
        *ordinal += 1;
    }
    Ok(())
}

fn command(filter: Option<&str>, diff: Option<&Path>) -> Command {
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
    if let Some(diff) = diff {
        cmd.arg("--in-diff").arg(diff);
    }
    cmd
}

pub fn list() -> Result<Vec<Candidate>> {
    list_filtered(None, None)
}

fn list_filtered(filter: Option<&str>, diff: Option<&Path>) -> Result<Vec<Candidate>> {
    let text = read(command(filter, diff).args(["--list", "--json"]))?;
    let mut candidates: Vec<Candidate> =
        serde_json::from_str(&text).context("reading cargo mutants --list --json")?;
    let mut seen = HashSet::new();
    for c in &candidates {
        ensure!(
            seen.insert(&c.name),
            "ambiguous cargo-mutants name: {}",
            c.name
        );
    }
    if filter.is_none() {
        identify(&mut candidates)?;
    }
    Ok(candidates)
}

// cargo-mutants 27.1.0 can emit StructField even when --re excludes it.
// Narrow the same regex to the requested lines, then verify the exact set again.
fn filtered_command(filter: Option<&str>, requested: &[&str], dir: &Path) -> Result<Command> {
    let Some(re) = filter else {
        return Ok(command(None, None));
    };
    let expected: HashSet<_> = requested.iter().copied().collect();
    let mut filtered = list_filtered(Some(re), None)?;
    let path = dir.join("selection.diff");
    let mut diff = None;
    if filtered
        .iter()
        .any(|c| c.genre == "StructField" && !expected.contains(c.name.as_str()))
    {
        let mut files = BTreeMap::<&str, BTreeSet<usize>>::new();
        for c in filtered
            .iter()
            .filter(|c| expected.contains(c.name.as_str()))
        {
            files.entry(&c.file).or_default().insert(c.span.start.line);
        }
        let mut patch = String::new();
        for (file, lines) in files {
            patch.push_str(&format!("--- a/{file}\n+++ b/{file}\n"));
            for (i, text) in fs::read_to_string(file)?.lines().enumerate() {
                let n = i + 1;
                if lines.contains(&n) {
                    patch.push_str(&format!("@@ -{n},1 +{n},1 @@\n-\n+{text}\n"));
                }
            }
        }
        fs::write(&path, patch)?;
        diff = Some(path.as_path());
        filtered = list_filtered(Some(re), diff)?;
    }
    ensure!(
        filtered.len() == requested.len()
            && filtered.iter().all(|c| expected.contains(c.name.as_str())),
        "cargo-mutants filter did not select the requested mutants"
    );
    Ok(command(Some(re), diff))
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
pub struct Record {
    pub scenario: Scenario,
    pub summary: String,
    log_path: Option<PathBuf>,
    #[serde(default)]
    phase_results: Vec<Phase>,
}

#[derive(Deserialize)]
struct Phase {
    phase: String,
    process_status: serde_json::Value,
}

impl Record {
    pub fn log(&self, dir: &Path) -> Option<String> {
        let path = self.log_path.as_ref()?;
        if path.parent() != Some(Path::new("log")) {
            return None;
        }
        fs::read_to_string(dir.join(path)).ok()
    }
    pub fn test_failed_with(&self, code: i32) -> bool {
        self.phase_results
            .iter()
            .any(|p| p.phase == "Test" && p.process_status["Failure"] == code)
    }
}

#[derive(Deserialize)]
pub enum Scenario {
    Baseline,
    Mutant { name: String },
}

fn checked_results(
    records: &[Record],
    expected: &[&str],
    exit: u8,
) -> Result<HashMap<String, Outcome>> {
    let mut baseline = false;
    let mut rows = HashMap::new();
    let names: HashSet<_> = expected.iter().copied().collect();
    for record in records {
        match &record.scenario {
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
                    rows.insert(name.clone(), outcome).is_none(),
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

pub enum Tool<'a> {
    Default,
    Cargo,
    Nextest(&'a nextest::Filter),
}

#[derive(Default)]
pub struct Run {
    pub exit: u8,
    pub outcomes: HashMap<String, Outcome>,
    pub killers: HashMap<String, Vec<String>>,
}

pub fn run(
    names: &[&str],
    total: usize,
    jobs: Option<NonZeroUsize>,
    tool: Tool<'_>,
) -> Result<Run> {
    let mut run = Run::default();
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
        batch += 1;
        let dir = run_dir.join(format!("batch-{batch}"));
        fs::create_dir(&dir)?;
        let mut cmd = filtered_command(filter.as_deref(), requested, &dir)?;
        match tool {
            Tool::Default => (),
            Tool::Cargo => {
                cmd.arg("--test-tool=cargo");
            }
            Tool::Nextest(selection) => selection.configure(&mut cmd),
        }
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
            return Ok(Run {
                exit: code,
                ..Run::default()
            });
        }
        run.exit = run.exit.max(code);
        let output = dir.join("mutants.out");
        let text = fs::read_to_string(output.join("outcomes.json"))?;
        let records = serde_json::from_str::<Outcomes>(&text)?.outcomes;
        run.outcomes
            .extend(checked_results(&records, requested, code)?);
        if let Tool::Nextest(selection) = tool {
            run.killers.extend(selection.attribution(&output, &records));
        }
    }
    Ok(run)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn repeated_operators_are_numbered_inside_each_function_in_source_order() {
        let operator = |function: &str, line: usize, column: usize| -> Candidate {
            let position = json!({"line":line, "column":column});
            let span = json!({"start":position,"end":position});
            serde_json::from_value(json!({
                "package":"demo", "file":"src/lib.rs",
                "name":format!("src/lib.rs:{line}:{column}: replace + with - in {function}"),
                "genre":"BinaryOperator", "replacement":"-", "span":span,
                "function":{"function_name":function,"span":span}
            }))
            .unwrap()
        };
        let mut original = [operator("f", 1, 3), operator("f", 1, 8)];
        let mut shifted = [
            operator("g", 1, 5),
            operator("f", 8, 1),
            operator("f", 7, 11),
        ];
        identify(&mut original).unwrap();
        identify(&mut shifted).unwrap();
        assert_ne!(original[0].id, original[1].id);
        assert_ne!(original[0].id, shifted[0].id);
        assert_eq!(original[0].id, shifted[2].id);
        assert_eq!(original[1].id, shifted[1].id);
    }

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
            let records = serde_json::from_value::<Vec<Record>>(records).unwrap();
            assert!(checked_results(&records, &["a"], 0).is_err());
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
        let records = serde_json::from_str::<Outcomes>(&text).unwrap().outcomes;
        assert!(checked_results(&records, names, 2).is_err());
        let results = checked_results(&records, names, 3).unwrap();
        assert_eq!(results["a"], Outcome::Timeout);
        assert_eq!(results["b"], Outcome::MissedMutant);
        assert_eq!(results["c"], Outcome::Unviable);
    }
}
