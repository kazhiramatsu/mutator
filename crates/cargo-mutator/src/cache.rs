//! cargo-mutants reports one aggregate verdict. Its unit of reuse is the
//! workspace suite with the fingerprint of the cases covering this function.
use crate::{
    Candidate, Outcome,
    coverage::{self, ProfileMap},
    inputs,
};
use anyhow::{Context, Result, ensure};
use mutator_runner::Verdict;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, path::Path};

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
}

impl mutator_adapter::History for Cache {
    fn outcomes(&self) -> &BTreeMap<String, Verdict> {
        &self.store.outcomes
    }
    fn stamp(&self, site: &Candidate) -> &str {
        self.store.stamp(&site.id)
    }
    fn coverage(&self, id: &str) -> Option<&[String]> {
        self.store
            .profile
            .evidence
            .get(id)
            .map(|e| e.tests.as_slice())
    }
    fn coverage_pending(&self) -> bool {
        self.pending
    }
    fn needs_baseline(&self) -> bool {
        self.measured
    }
}
