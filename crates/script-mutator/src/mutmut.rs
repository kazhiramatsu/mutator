use super::{Batch, Record, Runner, baseline, checked};
use anyhow::Result;
use mutator_runner::{Language, read};
use std::{fs, num::NonZeroUsize, path::Path, process::Command};

pub(super) struct Mutmut;

fn python() -> Command {
    let mut cmd = Command::new("python3");
    cmd.args(["-B", "-c", include_str!("mutmut_bridge.py")]);
    cmd
}

impl Runner for Mutmut {
    fn language(&self) -> Language<'_> {
        super::language::PYTHON
    }
    fn name(&self) -> &str {
        "mutmut"
    }
    fn generated(&self, path: &str) -> bool {
        path.split('/')
            .any(|part| matches!(part, "__pycache__" | ".pytest_cache"))
    }
    fn version(&self) -> Result<String> {
        read(python().arg("version"))
    }
    fn baseline(&self, _: &Path, _: bool) -> Result<bool> {
        baseline(python().arg("baseline"))
    }
    fn collect(
        &self,
        dir: &Path,
        jobs: NonZeroUsize,
        batch: Option<Batch<'_>>,
    ) -> Result<Vec<Record>> {
        let ids = batch.map(|batch| batch.ids);
        let request = dir.join("request.json");
        let output = dir.join(if ids.is_some() {
            "run.json"
        } else {
            "inventory.json"
        });
        fs::write(&request, serde_json::to_vec(&ids)?)?;
        checked(
            python()
                .arg("collect")
                .arg(request)
                .arg(&output)
                .arg(jobs.to_string()),
        )?;
        Ok(serde_json::from_slice(&fs::read(output)?)?)
    }
}
