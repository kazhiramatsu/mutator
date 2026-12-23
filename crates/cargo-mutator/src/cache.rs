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
    coverage: bool,
}

fn file(coverage: bool) -> &'static str {
    if coverage {
        "target/mutator/coverage-v2.json"
    } else {
        "target/mutator/verdicts-v2.json"
    }
}

impl Cache {
    pub fn load(
        key: Option<&str>,
        coverage: bool,
        preview: bool,
        candidates: &[Candidate],
    ) -> Result<Self> {
        let Some(key) = key else {
            return Ok(Self::default());
        };
        let inputs = inputs::snapshot(key, coverage)?;
        let path = Path::new(file(coverage));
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
            coverage,
        })
    }

    pub fn save(&mut self, key: &str) -> Result<()> {
        ensure!(
            inputs::snapshot(key, self.coverage)?.exact == self.exact,
            "inputs changed during mutation testing; discarding results"
        );
        let mut results = std::mem::take(&mut self.store.outcomes);
        results.retain(|id, v| v.stamp == self.store.stamp(id));
        self.store.outcomes = results;
        let mut tmp = tempfile::NamedTempFile::new_in("target/mutator")?;
        serde_json::to_writer(&mut tmp, &self.store)?;
        tmp.persist(file(self.coverage))?;
        Ok(())
    }

    pub fn record(&mut self, id: &str, outcome: Outcome) {
        if matches!(outcome, Outcome::CaughtMutant | Outcome::MissedMutant) {
            self.store.outcomes.insert(
                id.into(),
                Verdict {
                    stamp: self.store.stamp(id).into(),
                    outcome,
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
                })
            })
            .collect()
    }
}
