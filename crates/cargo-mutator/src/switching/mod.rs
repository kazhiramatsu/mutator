//! Build a temporary workspace once, then run each variant in fresh nextest
//! processes. Only a witnessed test failure can bypass cargo-mutants.
mod instrument;

use crate::{
    Candidate, Outcome, inputs,
    nextest::{self, Catalog, Filter},
    read,
    runner::Run,
};
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Component, Path},
    process::Command,
};
use tempfile::TempDir;

#[derive(Default, Serialize)]
pub struct Stats {
    pub builds: usize,
    pub instrumented: usize,
    pub confirmed: usize,
    pub fallback: usize,
}

pub struct Engine {
    dir: TempDir,
    ids: BTreeMap<String, String>,
    pub catalog: Catalog,
    pub all: Filter,
}

fn copy_workspace(
    root: &Path,
    candidates: &[&Candidate],
    names: &[&str],
) -> Result<BTreeMap<String, String>> {
    for config in [".cargo/mutants.toml", ".config/nextest.toml"] {
        ensure!(
            !Path::new(config).try_exists()?,
            "custom {config} is unsupported"
        );
    }
    let pending: HashSet<_> = names.iter().copied().collect();
    let mut files = BTreeMap::<&str, Vec<_>>::new();
    for &c in candidates {
        if pending.contains(c.name.as_str()) {
            files.entry(&c.file).or_default().push(c);
        }
    }
    let mut ids = BTreeMap::new();
    let cwd = std::env::current_dir()?.canonicalize()?;
    for name in inputs::workspace_files()? {
        let path = Path::new(&name);
        ensure!(
            path.components().all(|c| matches!(c, Component::Normal(_))),
            "invalid workspace path: {name}"
        );
        if path.starts_with("target") || !path.try_exists()? {
            continue;
        }
        ensure!(
            path.is_file() && path.canonicalize()? == cwd.join(path),
            "unsupported workspace entry: {name}"
        );
        let dest = root.join(path);
        fs::create_dir_all(dest.parent().context("missing workspace parent")?)?;
        if let Some(sites) = files.get(name.as_str())
            && let Some(text) = instrument::rewrite(&fs::read_to_string(path)?, sites, &mut ids)
        {
            fs::write(dest, text)?;
        } else {
            fs::copy(path, dest)?;
        }
    }
    ensure!(!ids.is_empty(), "no eligible mutations");
    Ok(ids)
}

fn cargo(root: &Path) -> Command {
    let mut cmd = Command::new("cargo");
    cmd.current_dir(root)
        .env("CARGO_TARGET_DIR", root.join("target"))
        .env_remove("CARGO_BUILD_BUILD_DIR")
        .env_remove("CARGO_MUTATOR_ACTIVE")
        .env("INSTA_UPDATE", "no");
    cmd
}

fn prebuilt(root: &Path, action: &str) -> Command {
    let mut cmd = cargo(root);
    cmd.args([
        "nextest",
        action,
        "--binaries-metadata=target/binaries.json",
        "--cargo-metadata=target/metadata.json",
    ]);
    cmd
}

fn tests(root: &Path) -> Command {
    let mut cmd = prebuilt(root, "run");
    cmd.env("NEXTEST_EXPERIMENTAL_LIBTEST_JSON", "1").args([
        "--config-file=target/switch.toml",
        "--message-format=libtest-json-plus",
        "--no-tests=fail",
        "--no-fail-fast",
        "--retries=0",
        "--failure-output=never",
        "--status-level=none",
    ]);
    cmd
}

impl Engine {
    pub fn prepare(candidates: &[&Candidate], names: &[&str], stats: &mut Stats) -> Result<Self> {
        let dir = tempfile::Builder::new()
            .prefix("cargo-mutator-")
            .tempdir()?;
        let root = dir.path().canonicalize()?;
        let ids = copy_workspace(&root, candidates, names)?;
        stats.instrumented = ids.len();
        let meta = read(cargo(&root).args(["metadata", "--format-version=1"]))?;
        stats.builds += 1;
        let binaries = read(cargo(&root).args([
            "nextest",
            "list",
            "--workspace",
            "--list-type=binaries-only",
            "--message-format=json",
        ]))?;
        let target = root.join("target");
        fs::create_dir_all(&target)?;
        fs::write(target.join("metadata.json"), &meta)?;
        fs::write(target.join("binaries.json"), binaries)?;
        fs::write(
            target.join("switch.toml"),
            "[profile.default]\nslow-timeout = { period = \"20s\", terminate-after = 1 }\n",
        )?;
        let inventory = read(prebuilt(&root, "list").arg("--message-format=json"))?;
        let catalog = nextest::catalog(&root, &meta, &inventory)?;
        let all = Filter::all(&catalog)?;
        ensure!(
            all.passed(&read(&mut tests(&root))?),
            "incomplete switched baseline"
        );
        Ok(Self {
            dir,
            ids,
            catalog,
            all,
        })
    }

    pub fn supports(&self, name: &str) -> bool {
        self.ids.contains_key(name)
    }

    pub fn run(&self, names: &[&str], filter: &Filter) -> Run {
        let mut run = Run::default();
        for &name in names {
            let Some(id) = self.ids.get(name) else {
                continue;
            };
            let mut cmd = tests(self.dir.path());
            if !filter.expression.is_empty() {
                cmd.arg("--filterset").arg(&filter.expression);
            }
            if let Ok(output) = cmd.env("CARGO_MUTATOR_ACTIVE", id).output()
                && output.status.code() == Some(100)
                && let Ok(log) = std::str::from_utf8(&output.stdout)
                && let Some(killers) = filter.switched_killers(log, id)
            {
                run.outcomes.insert(name.into(), Outcome::CaughtMutant);
                run.killers.insert(name.into(), killers);
            }
        }
        run
    }
}
