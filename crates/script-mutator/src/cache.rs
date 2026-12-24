//! Script runners can load arbitrary project inputs.
//! Reuse only on an exact workspace match, never on just a matching mutant ID.
use super::{Args, Runner, Site};
use anyhow::{Result, ensure};
use mutator_runner::{Outcome, Row, Verdict, digest, workspace_files};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Store {
    pub stamp: String,
    pub sites: Vec<Site>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub coverage: BTreeMap<String, Vec<String>>,
    pub outcomes: BTreeMap<String, Verdict>,
}

pub(super) struct Cache {
    path: PathBuf,
}

fn fingerprint(args: &Args, runner: &dyn Runner) -> Result<String> {
    let mut inputs = BTreeMap::new();
    for file in workspace_files(runner.language())? {
        if file.starts_with(".mutator/") || runner.generated(&file) {
            continue;
        }
        let path = Path::new(&file);
        if !path.try_exists()? {
            continue;
        }
        ensure!(
            path.is_file() && !path.is_symlink(),
            "unsupported cache input: {file}"
        );
        inputs.insert(file.clone(), blake3::hash(&fs::read(path)?).to_string());
    }
    Ok(digest(&(
        "scripts-v1",
        runner.name(),
        std::env::current_dir()?,
        runner.version()?,
        &args.cache_key,
        args.jobs,
        inputs,
    )))
}

pub(super) fn load(args: &Args, runner: &dyn Runner) -> Result<(Option<Cache>, Store)> {
    if args.cache_key.is_none() {
        return Ok((None, Store::default()));
    }
    let stamp = fingerprint(args, runner)?;
    let path = Path::new(".mutator").join(format!("{}-v1.json", runner.name()));
    let store: Store = if path.try_exists()? {
        serde_json::from_slice(&fs::read(&path)?)?
    } else {
        Store::default()
    };
    let current = if store.stamp == stamp && !store.sites.is_empty() {
        store
    } else {
        Store {
            stamp,
            ..Store::default()
        }
    };
    Ok((Some(Cache { path }), current))
}

impl Cache {
    pub fn save(
        &self,
        args: &Args,
        runner: &dyn Runner,
        store: &mut Store,
        rows: &[Row<'_>],
    ) -> Result<()> {
        ensure!(
            fingerprint(args, runner)? == store.stamp,
            "inputs changed during mutation testing; discarding results"
        );
        for row in rows {
            if let Some(outcome @ (Outcome::CaughtMutant | Outcome::MissedMutant)) = row.outcome {
                store.outcomes.insert(
                    row.id.into(),
                    Verdict {
                        stamp: store.stamp.clone(),
                        outcome,
                        killed_by: vec![],
                    },
                );
            }
        }
        fs::create_dir_all(".mutator")?;
        let mut tmp = tempfile::NamedTempFile::new_in(".mutator")?;
        serde_json::to_writer(&mut tmp, &store)?;
        tmp.persist(&self.path)?;
        Ok(())
    }
}

impl mutator_adapter::History for Store {
    fn outcomes(&self) -> &BTreeMap<String, Verdict> {
        &self.outcomes
    }
    fn coverage(&self, id: &str) -> Option<&[String]> {
        self.coverage.get(id).map(Vec::as_slice)
    }
    fn stamp(&self, _: &mutator_runner::Candidate) -> &str {
        &self.stamp
    }
}
