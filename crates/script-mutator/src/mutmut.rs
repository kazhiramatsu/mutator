use super::{Record, Runner, baseline, checked};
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
    const LANGUAGE: Language = Language::Python;
    const NAME: &str = "mutmut";
    const NEEDS_COVERAGE: bool = false;
    fn version() -> Result<String> {
        read(python().arg("version"))
    }
    fn baseline(_: &Path) -> Result<bool> {
        baseline(python().arg("baseline"))
    }
    fn collect(dir: &Path, jobs: NonZeroUsize, ids: Option<&[&str]>) -> Result<Vec<Record>> {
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
