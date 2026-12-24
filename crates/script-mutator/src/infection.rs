use super::{Record, Runner, baseline, checked};
use anyhow::{Result, ensure};
use mutator_runner::{Language, read};
use std::{fs, num::NonZeroUsize, path::Path, process::Command};

pub(super) struct Infection;

impl Runner for Infection {
    const LANGUAGE: Language = Language::Php;
    const NAME: &str = "infection";
    const NEEDS_COVERAGE: bool = true;
    // Each ID is a separate --id=<32 hex digits> command line argument.
    const BATCH_SIZE: usize = 512;

    fn version() -> Result<String> {
        read(Command::new("php").args(["-r",r#"require 'vendor/autoload.php';
            echo PHP_BINARY, PHP_VERSION, Composer\InstalledVersions::getVersion('infection/infection'),
                Composer\InstalledVersions::getVersion('phpunit/phpunit');"#]))
    }

    fn baseline(dir: &Path) -> Result<bool> {
        let mut cmd = Command::new("php");
        cmd.env("XDEBUG_MODE", "coverage")
            .args([
                "vendor/bin/phpunit",
                "--do-not-cache-result",
                "--fail-on-empty-test-suite",
                "--coverage-xml",
            ])
            .arg(dir.join("coverage-xml"))
            .arg("--log-junit")
            .arg(dir.join("junit.xml"));
        let passed = baseline(&mut cmd)?;
        ensure!(
            !passed
                || (dir.join("coverage-xml/index.xml").is_file()
                    && dir.join("junit.xml").is_file()),
            "missing PHPUnit coverage; configure <source> and enable Xdebug or PCOV"
        );
        Ok(passed)
    }

    fn collect(dir: &Path, jobs: NonZeroUsize, ids: Option<&[&str]>) -> Result<Vec<Record>> {
        // All batches consume the one verified PHPUnit run from this invocation.
        let report = tempfile::NamedTempFile::new_in(dir)?;
        let mut cmd = Command::new("php");
        cmd.env("XDEBUG_MODE", "off")
            .args([
                "vendor/bin/infection",
                "--no-interaction",
                "--no-progress",
                "--no-ansi",
                "--min-msi=0",
                "--min-covered-msi=0",
                "--logger-github=false",
                "--log-verbosity=all",
                "--with-uncovered",
                "--skip-initial-tests",
                "--coverage",
            ])
            .arg(dir)
            .arg("--threads")
            .arg(jobs.to_string())
            .arg("--logger-json")
            .arg(report.path());
        if let Some(ids) = ids {
            for id in ids {
                cmd.arg(format!("--id={id}"));
            }
        } else {
            cmd.arg("--dry-run");
        }
        checked(&mut cmd)?;
        let script = dir.join("infection.php");
        fs::write(&script, include_str!("infection_bridge.php"))?;
        let output = tempfile::NamedTempFile::new_in(dir)?;
        checked(
            Command::new("php")
                .arg(script)
                .arg(report.path())
                .arg(output.path())
                .arg(if ids.is_some() { "execute" } else { "discover" }),
        )?;
        Ok(serde_json::from_slice(&fs::read(output.path())?)?)
    }
}
