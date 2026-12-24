//! Try previously observed killers, then other covering tests. A filtered
//! pass is inconclusive: only an ordinary workspace run can report a miss.
use crate::{
    Outcome, Row, read,
    runner::{self, Record, Run, Scenario, Tool},
    switching::Engine,
};
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    env,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Deserialize)]
struct Metadata {
    packages: Vec<Package>,
}
#[derive(Deserialize)]
struct Package {
    id: String,
    targets: Vec<Target>,
}
#[derive(Deserialize)]
struct Target {
    name: String,
    kind: Vec<String>,
    src_path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Inventory {
    rust_suites: BTreeMap<String, Suite>,
}
#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Suite {
    package_id: String,
    package_name: String,
    binary_name: String,
    kind: String,
    testcases: BTreeMap<String, Case>,
}
#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Case {
    ignored: bool,
    filter_match: Match,
}
#[derive(Deserialize)]
struct Match {
    status: String,
}

pub struct Test {
    predicate: String,
    event: String,
}
pub type Catalog = BTreeMap<String, Test>;

fn simple(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || "_:-.".contains(c))
}

// Coverage IDs carry a source path. Nextest filtersets use binary IDs, and
// its JSON events use package::target$case. Never match a bare test name.
fn discover() -> Result<Catalog> {
    let root = env::current_dir()?.canonicalize()?;
    let meta = read(Command::new("cargo").args(["metadata", "--format-version=1", "--no-deps"]))?;
    let inventory = read(Command::new("cargo").args([
        "nextest",
        "list",
        "--workspace",
        "--message-format=json",
    ]))?;
    catalog(&root, &meta, &inventory)
}

pub fn catalog(root: &Path, meta: &str, inventory: &str) -> Result<Catalog> {
    let meta: Metadata = serde_json::from_str(meta)?;
    let inventory: Inventory = serde_json::from_str(inventory)?;
    let mut catalog = Catalog::new();
    let mut ambiguous = BTreeSet::new();
    for (binary, suite) in inventory.rust_suites {
        let Some(package) = meta.packages.iter().find(|p| p.id == suite.package_id) else {
            continue;
        };
        let Some(target) = package
            .targets
            .iter()
            .find(|t| t.name == suite.binary_name && t.kind.contains(&suite.kind))
        else {
            continue;
        };
        let Ok(src) = target.src_path.strip_prefix(root) else {
            continue;
        };
        let src = src.to_string_lossy().replace('\\', "/");
        for (name, case) in suite.testcases {
            if case.ignored
                || case.filter_match.status != "matches"
                || !simple(&binary)
                || !simple(&name)
            {
                continue;
            }
            let id = format!("{src}::{}::{name}", target.name);
            let test = Test {
                predicate: format!("(binary_id(={binary}) & test(={name}))"),
                event: format!("{}::{}${name}", suite.package_name, target.name),
            };
            if catalog.insert(id.clone(), test).is_some() {
                ambiguous.insert(id);
            }
        }
    }
    catalog.retain(|id, _| !ambiguous.contains(id));
    Ok(catalog)
}

pub struct Filter {
    pub expression: String,
    events: BTreeMap<String, String>,
}

impl Filter {
    pub fn all(catalog: &Catalog) -> Result<Self> {
        let events: BTreeMap<_, _> = catalog
            .iter()
            .map(|(id, t)| (t.event.clone(), id.clone()))
            .collect();
        ensure!(
            !events.is_empty() && events.len() == catalog.len(),
            "missing or ambiguous nextest cases"
        );
        Ok(Self {
            expression: String::new(),
            events,
        })
    }

    fn new(tests: &[String], catalog: &Catalog) -> Option<Self> {
        let mut parts = Vec::new();
        let mut events = BTreeMap::new();
        for id in tests {
            let test = catalog.get(id)?;
            parts.push(test.predicate.as_str());
            if events.insert(test.event.clone(), id.clone()).is_some() {
                return None;
            }
        }
        let expression = parts.join(" | ");
        if parts.is_empty() || expression.len() > 16000 {
            return None;
        }
        Some(Self { expression, events })
    }

    pub fn configure(&self, cmd: &mut Command) {
        cmd.env("NEXTEST_EXPERIMENTAL_LIBTEST_JSON", "1")
            .arg("--test-tool=nextest")
            .arg(format!("--cargo-test-arg=--filterset={}", self.expression))
            .args([
                "--cargo-test-arg=--message-format=libtest-json-plus",
                "--cargo-test-arg=--no-tests=fail",
                "--cargo-test-arg=--failure-output=never",
                "--cargo-test-arg=--success-output=never",
                "--cargo-test-arg=--status-level=none",
                "--cargo-test-arg=--retries=0",
                // Complete each selected group so a parallel failure cannot
                // cancel another case between its start and terminal events.
                "--cargo-test-arg=--no-fail-fast",
            ]);
    }

    fn events(&self, log: &str, terminal: &str) -> Option<BTreeSet<String>> {
        self.verified(log, terminal, None)
    }

    fn verified(
        &self,
        log: &str,
        terminal: &str,
        marker: Option<&str>,
    ) -> Option<BTreeSet<String>> {
        let mut started = BTreeSet::new();
        let mut completed = BTreeSet::new();
        let mut results = BTreeSet::new();
        for line in log.lines().filter(|l| l.starts_with('{')) {
            let event: Value = serde_json::from_str(line).ok()?;
            if event["type"] != "test" {
                continue;
            }
            let id = self.events.get(event["name"].as_str()?)?;
            match event["event"].as_str()? {
                "started" if !completed.contains(id) && started.insert(id) => (),
                status @ ("ok" | "failed") if started.remove(id) => {
                    completed.insert(id);
                    if event.get("reason").is_some() {
                        return None;
                    }
                    if status == terminal {
                        if let Some(marker) = marker
                            && !event["stdout"].as_str()?.lines().any(|line| line == marker)
                        {
                            continue;
                        }
                        results.insert(id.clone());
                    } else if terminal == "ok" {
                        return None;
                    }
                }
                _ => return None,
            }
        }
        (started.is_empty() && completed.len() == self.events.len()).then_some(results)
    }

    pub fn passed(&self, log: &str) -> bool {
        self.events(log, "ok").is_some()
    }

    pub fn switched_killers(&self, log: &str, id: &str) -> Option<Vec<String>> {
        let ids = self.verified(log, "failed", Some(&format!("cargo-mutator:{id}")))?;
        (!ids.is_empty()).then(|| ids.into_iter().collect())
    }

    pub fn attribution(&self, dir: &Path, records: &[Record]) -> HashMap<String, Vec<String>> {
        // The aggregate result set and exit code are checked by runner first.
        let mut killers = HashMap::new();
        let baseline = records
            .iter()
            .find(|r| matches!(r.scenario, Scenario::Baseline))
            .and_then(|r| r.log(dir))
            .is_some_and(|text| self.passed(&text));
        if !baseline {
            eprintln!(
                "nextest baseline could not confirm the selected tests; checking with cargo test"
            );
            return killers;
        }
        for record in records.iter().filter(|r| r.summary == "CaughtMutant") {
            // Exit 100 means a test failed. Other nextest errors are not kills.
            if record.test_failed_with(100)
                && let Scenario::Mutant { name } = &record.scenario
                && let Some(ids) = record
                    .log(dir)
                    .and_then(|text| self.events(&text, "failed"))
                && !ids.is_empty()
            {
                killers.insert(name.clone(), ids.into_iter().collect());
            }
        }
        killers
    }
}

pub type Batches = BTreeMap<String, Vec<Vec<String>>>;

pub fn run(
    rows: &[Row<'_>],
    total: usize,
    jobs: Option<NonZeroUsize>,
    engine: Option<&Engine>,
    filters: &mut Batches,
) -> Result<Run> {
    let native;
    let catalog = if let Some(engine) = engine {
        &engine.catalog
    } else {
        native = discover()?;
        &native
    };
    let mut result = Run::default();
    for priority in [true, false] {
        let mut groups = BTreeMap::<Vec<String>, Vec<usize>>::new();
        for (i, row) in rows.iter().enumerate() {
            if row.outcome.is_some()
                || result.outcomes.contains_key(row.name)
                || engine.is_some_and(|e| !e.supports(row.name))
            {
                continue;
            }
            let Some(covered) = &row.covered_by else {
                continue;
            };
            let tests: Vec<_> = covered
                .iter()
                .filter(|id| {
                    if priority {
                        row.prior_killers.contains(id)
                    } else {
                        !filters
                            .get(row.id)
                            .is_some_and(|batches| batches.iter().any(|batch| batch.contains(id)))
                    }
                })
                .cloned()
                .collect();
            if !tests.is_empty() {
                groups.entry(tests).or_default().push(i);
            }
        }
        for (tests, indices) in groups {
            let Some(filter) = Filter::new(&tests, catalog) else {
                continue;
            };
            let names: Vec<_> = indices.iter().map(|&i| rows[i].name).collect();
            let run = if let Some(engine) = engine {
                engine.run(&names, &filter)
            } else {
                runner::run(&names, total, jobs, Tool::Nextest(&filter))?
            };
            if !matches!(run.exit, 0 | 2 | 3) {
                return Ok(run);
            }
            for &i in &indices {
                filters
                    .entry(rows[i].id.to_owned())
                    .or_default()
                    .push(tests.clone());
            }
            for (name, &outcome) in &run.outcomes {
                if outcome == Outcome::Timeout {
                    result.outcomes.insert(name.clone(), outcome);
                    result.exit = 3;
                }
            }
            for (name, ids) in run.killers {
                ensure!(
                    run.outcomes.get(&name) == Some(&Outcome::CaughtMutant),
                    "unverified test failure"
                );
                result.outcomes.insert(name.clone(), Outcome::CaughtMutant);
                result.killers.insert(name, ids);
            }
        }
    }
    confirm(result, rows, total, jobs)
}

pub fn confirm(
    mut result: Run,
    rows: &[Row<'_>],
    total: usize,
    jobs: Option<NonZeroUsize>,
) -> Result<Run> {
    let remaining: Vec<_> = rows
        .iter()
        .filter(|r| r.outcome.is_none() && !result.outcomes.contains_key(r.name))
        .map(|r| r.name)
        .collect();
    if !remaining.is_empty() {
        eprintln!("confirming {} mutants with cargo test", remaining.len());
        let full = runner::run(&remaining, total, jobs, Tool::Cargo)?;
        if !matches!(full.exit, 0 | 2 | 3) {
            return Ok(full);
        }
        result.exit = result.exit.max(full.exit);
        result.outcomes.extend(full.outcomes);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn filter() -> Filter {
        Filter {
            expression: String::new(),
            events: BTreeMap::from([("demo::first$probe".into(), "first.rs::first::probe".into())]),
        }
    }

    fn event(status: &str) -> String {
        json!({"type":"test","event":status,"name":"demo::first$probe"}).to_string()
    }

    #[test]
    fn switched_failures_need_matching_activation_and_a_complete_test_run() {
        let mut failed = serde_json::from_str::<Value>(&event("failed")).unwrap();
        let log = |failed: &Value| format!("{}\n{failed}", event("started"));
        assert!(filter().switched_killers(&log(&failed), "id").is_none());
        failed["stdout"] = json!("cargo-mutator:id\npanic");
        let failure = log(&failed);
        assert_eq!(
            filter().switched_killers(&failure, "id").unwrap(),
            ["first.rs::first::probe"]
        );
        assert!(filter().switched_killers(&failure, "other").is_none());
        failed["reason"] = json!("time limit exceeded");
        assert!(filter().switched_killers(&log(&failed), "id").is_none());
        assert!(filter().events(&log(&failed), "failed").is_none());
        let mut two = filter();
        two.events.insert(
            "demo::second$probe".into(),
            "second.rs::second::probe".into(),
        );
        assert!(two.switched_killers(&failure, "id").is_none());
    }

    #[test]
    fn incomplete_ambiguous_or_unexpected_events_cannot_prove_a_kill() {
        let start = event("started");
        let fail = event("failed");
        let ok = event("ok");
        for log in [
            fail.clone(),
            format!("{start}\n{fail}\n{start}\n{ok}"),
            format!("{start}\n{fail}\n{fail}"),
            format!("{start}\n{}", fail.replace("first", "other")),
            format!("{start}\n{fail}\n{{"),
            format!("{start}\n{fail}\n{}", start.replace("first", "other")),
        ] {
            assert!(filter().events(&log, "failed").is_none(), "{log}");
        }
        assert!(
            filter()
                .events(&format!("{start}\n{ok}"), "failed")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn require_passing_baseline_and_nextest_test_failure_exit() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        std::fs::create_dir(dir.join("log")).unwrap();
        let base = dir.join("log/base.log");
        std::fs::write(
            dir.join("log/test.log"),
            format!("{}\n{}", event("started"), event("failed")),
        )
        .unwrap();
        let records = |code| {
            serde_json::from_value::<Vec<Record>>(json!([
            {"scenario":"Baseline","summary":"Success","log_path":"log/base.log"},
            {"scenario":{"Mutant":{"name":"m"}},"summary":"CaughtMutant","log_path":"log/test.log",
            "phase_results":[{"phase":"Test","process_status":{"Failure":code}}]}
        ])).unwrap()
        };
        assert!(filter().attribution(dir, &records(100)).is_empty());
        std::fs::write(&base, format!("{}\n{}", event("started"), event("ok"))).unwrap();
        assert!(filter().attribution(dir, &records(4)).is_empty());
        assert_eq!(
            filter().attribution(dir, &records(100))["m"],
            ["first.rs::first::probe"]
        );
    }

    #[test]
    fn unknown_and_ambiguous_cases_cannot_be_selected_by_name() {
        let make = || Test {
            predicate: "binary_id(=x) & test(=a)".into(),
            event: "x::x$a".into(),
        };
        let catalog = Catalog::from([("a".into(), make()), ("b".into(), make())]);
        assert!(Filter::new(&[], &catalog).is_none());
        assert!(Filter::new(&["missing".into()], &catalog).is_none());
        assert!(Filter::new(&["a".into(), "b".into()], &catalog).is_none());
        assert!(!simple("test) | all("));
    }
}
