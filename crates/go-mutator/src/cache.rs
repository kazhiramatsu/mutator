//! Fingerprint each package with the test packages that can import it.
//! Any non-Go input stays global. Only complete batches can update the cache.
use crate::{Args, gremlins::Backend, inventory::Inventory};
use anyhow::{Result, ensure};
use mutator_runner::{Outcome, Row, Verdict, digest, read, workspace_files};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
};

type Hashes = BTreeMap<String, String>;

fn snapshot(
    inv: &Inventory,
    key: &str,
    args: &Args,
    backend: Option<&Backend>,
) -> Result<(String, Hashes)> {
    let env = read(Command::new("go").args([
        "env",
        "-json",
        "GOVERSION",
        "GOOS",
        "GOARCH",
        "CGO_ENABLED",
        "GOFLAGS",
        "GOWORK",
        "GOEXPERIMENT",
    ]))?;
    let mut inputs = workspace_files(crate::language::LANGUAGE)?;
    inputs.insert("go.mod".into());
    inputs.insert("go.sum".into());
    let mut files = Hashes::new();
    let mut sources = Hashes::new();
    let mut tests = Hashes::new();
    let mut hash = |file: &str| -> Result<String> {
        let path = Path::new(file);
        let mode = mutator_runner::executable_bits(path)?;
        let value = digest(&(mode, blake3::hash(&fs::read(path)?).to_hex().as_str()));
        files.insert(file.into(), value.clone());
        Ok(value)
    };
    for (name, p) in &inv.packages {
        for (map, names) in [
            (&mut sources, p.sources().collect::<Vec<_>>()),
            (&mut tests, p.tests().collect::<Vec<_>>()),
        ] {
            let mut group = Hashes::new();
            for entry in names {
                let file = p.dir.join(entry).to_string_lossy().replace('\\', "/");
                let file = file.trim_start_matches("./");
                inputs.remove(file);
                group.insert(file.into(), hash(file)?);
            }
            map.insert(name.clone(), digest(&group));
        }
    }
    let mut extra = Hashes::new();
    for file in inputs {
        if !file.starts_with(".mutator/") && Path::new(&file).try_exists()? {
            extra.insert(file.clone(), hash(&file)?);
        }
    }
    let mut global = digest(&("go-v1", key, args.switch, args.timeout.get(), env, extra));
    if !args.wrapper.is_empty() {
        // Older entries included GOFLAGS but executed tests without the wrapper.
        global = digest(&(global, &args.wrapper));
    }
    if let Some(backend) = backend {
        global = digest(&(global, backend.fingerprint()?, args.test_selection));
    }
    let mut suites = BTreeMap::<&String, Hashes>::new();
    for (name, p) in inv
        .packages
        .iter()
        .filter(|(_, p)| p.tests().next().is_some())
    {
        let deps = inv.dependencies(p, true);
        let code: BTreeMap<_, _> = deps.iter().map(|&d| (d, &sources[d])).collect();
        let suite = digest(&(&tests[name], code));
        for dep in deps {
            suites
                .entry(dep)
                .or_default()
                .insert(name.clone(), suite.clone());
        }
    }
    let stamps: Hashes = inv
        .packages
        .iter()
        .map(|(pkg, p)| {
            // Even without a test suite, imports can change whether a mutant compiles.
            let code: BTreeMap<_, _> = inv
                .dependencies(p, false)
                .into_iter()
                .map(|d| (d, &sources[d]))
                .collect();
            (pkg.clone(), digest(&(&global, code, suites.get(pkg))))
        })
        .collect();
    Ok((digest(&(global, files)), stamps))
}

#[derive(Serialize, Deserialize, Default)]
pub struct Store {
    baseline: String,
    pub outcomes: BTreeMap<String, Verdict>,
}

#[derive(Default)]
pub struct Cache {
    pub store: Store,
    stamps: Hashes,
    exact: String,
    path: PathBuf,
}

impl Cache {
    pub fn load(inv: &Inventory, args: &Args, backend: Option<&Backend>) -> Result<Self> {
        let Some(key) = &args.cache_key else {
            return Ok(Self::default());
        };
        let (exact, stamps) = snapshot(inv, key, args, backend)?;
        let path = Path::new(".mutator").join(if backend.is_some() {
            if args.switch {
                "go-gremlins-switch-v1.json"
            } else {
                "go-gremlins-v1.json"
            }
        } else if args.switch {
            "go-switch-v1.json"
        } else {
            "go-v1.json"
        });
        let store = if path.try_exists()? {
            serde_json::from_slice(&fs::read(&path)?)?
        } else {
            Store::default()
        };
        Ok(Self {
            path,
            store,
            stamps,
            exact,
        })
    }

    pub fn stamp(&self, package: &str) -> &str {
        self.stamps.get(package).map_or("", String::as_str)
    }

    pub fn save(
        &mut self,
        inv: &Inventory,
        args: &Args,
        rows: &[Row<'_>],
        backend: Option<&Backend>,
    ) -> Result<()> {
        let Some(key) = &args.cache_key else {
            return Ok(());
        };
        ensure!(
            snapshot(inv, key, args, backend)?.0 == self.exact,
            "inputs changed during mutation testing; discarding results"
        );
        let stamps: BTreeMap<_, _> = inv
            .candidates
            .iter()
            .map(|c| (c.id.as_str(), self.stamps[&c.package].as_str()))
            .collect();
        self.store
            .outcomes
            .retain(|id, v| stamps.get(id.as_str()).copied() == Some(v.stamp.as_str()));
        for row in rows {
            if let Some(outcome @ (Outcome::CaughtMutant | Outcome::MissedMutant)) = row.outcome {
                self.store.outcomes.insert(
                    row.id.into(),
                    Verdict {
                        stamp: stamps[row.id].into(),
                        outcome,
                        killed_by: row.killed_by.clone(),
                    },
                );
            }
        }
        self.store.baseline.clone_from(&self.exact);
        mutator_runner::save_cache(&self.path, &self.store)
    }
}

impl mutator_adapter::History for Cache {
    fn outcomes(&self) -> &BTreeMap<String, Verdict> {
        &self.store.outcomes
    }
    fn stamp(&self, site: &mutator_runner::Candidate) -> &str {
        self.stamp(&site.package)
    }
    fn needs_baseline(&self) -> bool {
        self.store.baseline != self.exact
    }
}
