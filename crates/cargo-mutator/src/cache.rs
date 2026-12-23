//! cargo-mutants reports an aggregate verdict. Model one workspace test unit
//! internally, without inventing individual test IDs for external consumers.
use crate::{Candidate, Outcome, Row, changes::untracked, read};
use anyhow::{Context, Result, bail, ensure};
use mutator_core::{
    Decision, Mutant, MutantResult, PlanInput, Scope, Snapshot, Status, TestInfo, plan,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
    process::Command,
};

const FILE: &str = "target/mutator/verdicts.json";
const VERSION: &str = "cargo-mutator-v1";
const SUITE: &str = "cargo test --workspace";

#[derive(Serialize, Deserialize, Default)]
pub struct Cache {
    fingerprint: String,
    outcomes: BTreeMap<String, Outcome>,
}

fn fingerprint(key: &str) -> Result<String> {
    let mut hash = blake3::Hasher::new();
    let mut add = |bytes: &[u8]| {
        hash.update(&(bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
    };
    add(VERSION.as_bytes());
    add(key.as_bytes());
    add(read(Command::new("cargo").args(["mutants", "--version"]))?.as_bytes());
    add(read(Command::new("rustc").arg("-vV"))?.as_bytes());
    let tracked = read(Command::new("git").args(["ls-files", "--cached", "-z", "--", "."]))?;
    let mut files: BTreeSet<_> = tracked.split_terminator('\0').map(str::to_owned).collect();
    files.extend(untracked()?);
    files.insert("Cargo.lock".into());
    for name in files {
        add(name.as_bytes());
        let path = Path::new(&name);
        if !path.try_exists()? {
            add(b"deleted");
            continue;
        }
        ensure!(
            path.is_file() && !path.is_symlink(),
            "cannot cache symlink or submodule: {name}"
        );
        add(b"file");
        add(&fs::read(path)?);
    }
    Ok(hash.finalize().to_hex().to_string())
}

impl Cache {
    pub fn load(key: Option<&str>) -> Result<Self> {
        let Some(key) = key else {
            return Ok(Self::default());
        };
        let fingerprint = fingerprint(key)?;
        if Path::new(FILE).try_exists()? {
            let old: Self =
                serde_json::from_slice(&fs::read(FILE)?).context("invalid cargo-mutator cache")?;
            if old.fingerprint == fingerprint {
                return Ok(old);
            }
        }
        Ok(Self {
            fingerprint,
            outcomes: BTreeMap::new(),
        })
    }

    pub fn save(&self, key: &str) -> Result<()> {
        ensure!(
            fingerprint(key)? == self.fingerprint,
            "inputs changed during mutation testing; discarding results"
        );
        let mut tmp = tempfile::NamedTempFile::new_in("target/mutator")?;
        serde_json::to_writer(&mut tmp, self)?;
        tmp.persist(FILE)?;
        Ok(())
    }

    pub fn record(&mut self, name: &str, outcome: Outcome) {
        if matches!(outcome, Outcome::CaughtMutant | Outcome::MissedMutant) {
            self.outcomes.insert(name.into(), outcome);
        }
    }

    pub fn plan<'a>(&self, selected: &[&'a Candidate]) -> Result<Vec<Row<'a>>> {
        let suite = || TestInfo {
            id: SUITE.into(),
            fingerprint: self.fingerprint.clone(),
            duration_ms: 0.0,
        };
        let mut mutants = Vec::new();
        let mut results = Vec::new();
        for c in selected {
            let scope = Scope {
                id: c.scope_id().into(),
                hash: self.fingerprint.clone(),
            };
            if let Some(outcome) = self.outcomes.get(&c.name) {
                let (status, killed_by) = match outcome {
                    Outcome::CaughtMutant => (Status::Killed, vec![SUITE.into()]),
                    Outcome::MissedMutant => (Status::Survived, vec![]),
                    _ => bail!("invalid cached outcome for {}", c.name),
                };
                results.push(MutantResult {
                    key: c.name.clone(),
                    file: c.file.clone(),
                    scope_id: scope.id.clone(),
                    scope_hash: scope.hash.clone(),
                    status,
                    killed_by,
                    covered_by: vec![SUITE.into()],
                    attribution: None,
                    matrix: false,
                });
            }
            mutants.push(Mutant {
                key: c.name.clone(),
                file: c.file.clone(),
                scope,
                ignored: None,
                weak: false,
            });
        }
        let input = PlanInput {
            mutants,
            tests: vec![suite()],
            coverage: Some(
                selected
                    .iter()
                    .map(|c| (c.name.clone(), vec![SUITE.into()]))
                    .collect(),
            ),
            previous: Some(Snapshot {
                tool_version: VERSION.into(),
                env_hash: self.fingerprint.clone(),
                tests: vec![suite()],
                results,
            }),
            static_keys: Default::default(),
            static_tests: Default::default(),
            infection: None,
            tool_version: VERSION.into(),
            env_hash: self.fingerprint.clone(),
            options: Default::default(),
            affected: Default::default(),
            kill_matrix: false,
        };
        plan(&input)
            .into_iter()
            .zip(selected)
            .map(|(decision, c)| {
                let (decision, outcome) = match decision {
                    Decision::Reuse { .. } => ("reuse", Some(self.outcomes[&c.name])),
                    Decision::Run { .. } => ("run", None),
                    _ => bail!("unexpected plan for {}", c.name),
                };
                Ok(Row {
                    name: &c.name,
                    decision,
                    outcome,
                })
            })
            .collect()
    }
}
