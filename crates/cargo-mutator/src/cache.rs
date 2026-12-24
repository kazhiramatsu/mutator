//! cargo-mutants reports one aggregate verdict. Its unit of reuse is the
//! workspace suite with the fingerprint of the cases covering this function.
use crate::{
    Candidate, Outcome, Row,
    coverage::{self, ProfileMap},
    inputs,
};
use anyhow::{Context, Result, bail, ensure};
use mutator_core::{
    Decision, Mutant, MutantResult, PlanInput, Scope, Snapshot, Status, TestInfo, plan,
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, path::Path};

const VERSION: &str = "cargo-mutator-v2";

#[derive(Serialize, Deserialize)]
struct Verdict {
    stamp: String,
    outcome: Outcome,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    killed_by: Vec<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct Store {
    tree: String,
    profile: ProfileMap,
    outcomes: BTreeMap<String, Verdict>,
}

impl Store {
    fn stamp(&self, id: &str) -> &str {
        self.profile
            .evidence
            .get(id)
            .map_or(&self.tree, |e| &e.stamp)
    }
}

#[derive(Default)]
pub struct Cache {
    store: Store,
    exact: String,
    pub measured: bool,
    pub pending: bool,
    mode: Mode,
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    #[default]
    Workspace,
    Coverage,
    Nextest,
    Switch,
    SwitchCoverage,
    SwitchNextest,
}

impl Mode {
    fn file(self) -> &'static str {
        match self {
            Self::Workspace => "target/mutator/verdicts-v2.json",
            Self::Coverage => "target/mutator/coverage-v2.json",
            Self::Nextest => "target/mutator/nextest-v1.json",
            Self::Switch => "target/mutator/switch-v1.json",
            Self::SwitchCoverage => "target/mutator/switch-coverage-v1.json",
            Self::SwitchNextest => "target/mutator/switch-nextest-v1.json",
        }
    }
    fn coverage(self) -> bool {
        !matches!(self, Self::Workspace | Self::Switch)
    }
    fn snapshot(self, key: &str) -> Result<inputs::Inputs> {
        if !matches!(self, Self::Workspace | Self::Coverage) {
            let version =
                crate::read(std::process::Command::new("cargo").args(["nextest", "--version"]));
            let version = if matches!(self, Self::Switch | Self::SwitchCoverage) {
                version.unwrap_or_default()
            } else {
                version?
            };
            let tag = if self == Self::Nextest {
                "nextest-v1"
            } else {
                self.file()
            };
            return inputs::snapshot(&inputs::digest(&(tag, key, version)), self.coverage());
        }
        inputs::snapshot(key, self.coverage())
    }
}

impl Cache {
    pub fn load(
        key: Option<&str>,
        mode: Mode,
        preview: bool,
        candidates: &[Candidate],
    ) -> Result<Self> {
        let Some(key) = key else {
            return Ok(Self::default());
        };
        let coverage = mode.coverage();
        let inputs = mode.snapshot(key)?;
        let path = Path::new(mode.file());
        let mut store: Store = if path.try_exists()? {
            serde_json::from_slice(&fs::read(path)?).context("invalid cargo-mutator cache")?
        } else {
            Store::default()
        };
        let changed = store.tree != inputs.tree;
        if changed {
            if coverage && !preview {
                let profile = coverage::measure(&inputs, candidates)?;
                if profile.requires_reset(&store.profile) {
                    store.outcomes.clear();
                }
                store.profile = profile;
            } else {
                store.profile = ProfileMap::default();
            }
            store.tree = inputs.tree;
        }
        Ok(Self {
            store,
            exact: inputs.exact,
            measured: coverage && changed && !preview,
            pending: coverage && changed && preview,
            mode,
        })
    }

    pub fn save(&mut self, key: &str) -> Result<()> {
        ensure!(
            self.mode.snapshot(key)?.exact == self.exact,
            "inputs changed during mutation testing; discarding results"
        );
        let mut results = std::mem::take(&mut self.store.outcomes);
        results.retain(|id, v| v.stamp == self.store.stamp(id));
        self.store.outcomes = results;
        let mut tmp = tempfile::NamedTempFile::new_in("target/mutator")?;
        serde_json::to_writer(&mut tmp, &self.store)?;
        tmp.persist(self.mode.file())?;
        Ok(())
    }

    pub fn record(&mut self, id: &str, outcome: Outcome, killed_by: &[String]) {
        if matches!(outcome, Outcome::CaughtMutant | Outcome::MissedMutant) {
            self.store.outcomes.insert(
                id.into(),
                Verdict {
                    stamp: self.store.stamp(id).into(),
                    outcome,
                    killed_by: killed_by.to_vec(),
                },
            );
        } else {
            self.store.outcomes.remove(id);
        }
    }

    pub fn plan<'a>(&self, selected: &[&'a Candidate]) -> Result<Vec<Row<'a>>> {
        let mut mutants = Vec::new();
        let mut results = Vec::new();
        let mut tests = Vec::new();
        let mut previous_tests = Vec::new();
        let mut coverage = mutator_core::Coverage::new();
        for c in selected {
            // No individual case is claimed as a killer. Changing any member
            // of this aggregate invalidates both caught and missed verdicts.
            let suite = format!("workspace/{}", c.id);
            let unit = |stamp: &str| TestInfo {
                id: suite.clone(),
                fingerprint: stamp.into(),
                duration_ms: 0.0,
            };
            let stamp = self.store.stamp(&c.id);
            tests.push(unit(stamp));
            coverage.insert(c.id.clone(), vec![suite.clone()]);
            let scope = Scope {
                id: c.scope_id().into(),
                hash: stamp.into(),
            };
            if let Some(v) = self.store.outcomes.get(&c.id) {
                let (status, killed_by) = match v.outcome {
                    Outcome::CaughtMutant => (Status::Killed, vec![suite.clone()]),
                    Outcome::MissedMutant => (Status::Survived, vec![]),
                    _ => bail!("invalid cached outcome for {}", c.name),
                };
                previous_tests.push(unit(&v.stamp));
                results.push(MutantResult {
                    key: c.id.clone(),
                    file: c.file.clone(),
                    scope_id: scope.id.clone(),
                    scope_hash: v.stamp.clone(),
                    status,
                    killed_by,
                    covered_by: vec![suite],
                    attribution: None,
                    matrix: false,
                });
            }
            mutants.push(Mutant {
                key: c.id.clone(),
                file: c.file.clone(),
                scope,
                ignored: None,
                weak: false,
            });
        }
        let input = PlanInput {
            mutants,
            tests,
            coverage: Some(coverage),
            previous: Some(Snapshot {
                tool_version: VERSION.into(),
                env_hash: VERSION.into(),
                tests: previous_tests,
                results,
            }),
            static_keys: Default::default(),
            static_tests: Default::default(),
            infection: None,
            tool_version: VERSION.into(),
            env_hash: VERSION.into(),
            options: Default::default(),
            affected: Default::default(),
            kill_matrix: false,
        };
        plan(&input)
            .into_iter()
            .zip(selected)
            .map(|(decision, c)| {
                let (decision, outcome) = match decision {
                    Decision::Reuse { .. } => ("reuse", Some(self.store.outcomes[&c.id].outcome)),
                    Decision::Run { .. } => ("run", None),
                    _ => bail!("unexpected plan for {}", c.name),
                };
                let previous = self
                    .store
                    .outcomes
                    .get(&c.id)
                    .filter(|v| v.outcome == Outcome::CaughtMutant)
                    .map(|v| v.killed_by.clone())
                    .unwrap_or_default();
                Ok(Row {
                    id: &c.id,
                    name: &c.name,
                    covered_by: self
                        .store
                        .profile
                        .evidence
                        .get(&c.id)
                        .map(|e| e.tests.clone()),
                    decision,
                    outcome,
                    killed_by: if outcome.is_some() {
                        previous.clone()
                    } else {
                        vec![]
                    },
                    prior_killers: previous,
                    nextest_filters: vec![],
                })
            })
            .collect()
    }
}
