//! Python import hooks and PHP autoloaders can load arbitrary project inputs.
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
    pub outcomes: BTreeMap<String, Verdict>,
}

pub(super) struct Cache {
    path: PathBuf,
}

fn fingerprint<R: Runner>(args: &Args) -> Result<String> {
    let mut inputs = BTreeMap::new();
    for file in workspace_files(R::LANGUAGE)? {
        if file.starts_with(".mutator/")
            || file.split('/').any(|p| {
                matches!(
                    p,
                    "__pycache__" | ".pytest_cache" | ".phpunit.cache" | ".phpunit.result.cache"
                )
            })
        {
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
        R::NAME,
        std::env::current_dir()?,
        R::version()?,
        &args.cache_key,
        args.jobs,
        inputs,
    )))
}

pub(super) fn load<R: Runner>(args: &Args) -> Result<(Option<Cache>, Store)> {
    if args.cache_key.is_none() {
        return Ok((None, Store::default()));
    }
    let stamp = fingerprint::<R>(args)?;
    let path = Path::new(".mutator").join(format!("{}-v1.json", R::NAME));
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
    pub fn save<R: Runner>(&self, args: &Args, store: &mut Store, rows: &[Row<'_>]) -> Result<()> {
        ensure!(
            fingerprint::<R>(args)? == store.stamp,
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
