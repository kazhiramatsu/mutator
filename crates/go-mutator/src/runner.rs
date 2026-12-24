//! Accept only named failures from a passing baseline. A switched pass
//! always goes through a second, single-edit go test run.
use crate::{Args, inventory::Inventory, overlay::Overlay};
use anyhow::{Context, Result, ensure};
use mutator_runner::{Candidate, Outcome, SwitchStats, read};
use serde::Deserialize;
use std::{
    collections::BTreeSet,
    path::PathBuf,
    process::{Command, Output},
    time::{Duration, Instant},
};

type Names = BTreeSet<String>;

pub const GUARD: &str = "--guard-go-test";
const DEADLINE: &str = "go-mutator: test binary deadline exceeded";

// Both go test -exec and test2json can launch this wrapper. Own the actual
// test process so a stalled init() cannot outlive a terminated event reader.
pub fn guard() -> Result<u8> {
    let mut args = std::env::args_os().skip(2);
    let seconds = args.next().context("missing deadline")?;
    let limit = Duration::from_secs(seconds.to_str().context("invalid deadline")?.parse()?);
    let mut child = Command::new(args.next().context("missing test binary")?)
        .args(args)
        .spawn()?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(if status.success() { 0 } else { 1 });
        }
        let remaining = limit.saturating_sub(start.elapsed());
        if remaining.is_zero() {
            child.kill()?;
            child.wait()?;
            eprintln!("\n{DEADLINE}");
            return Ok(1);
        }
        std::thread::sleep(remaining.min(Duration::from_millis(5)));
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct Event {
    action: String,
    package: String,
    test: String,
    output: String,
    failed_build: String,
}

#[derive(Default)]
pub struct Events {
    pub(crate) passed: Names,
    failed: Names,
    activated: Names,
    packages: Names,
    failed_packages: Names,
    timeout: bool,
    unviable: bool,
    success: bool,
}

impl Events {
    fn parse(out: &Output, active: Option<&str>) -> Result<Self> {
        let mut events = Self {
            success: out.status.success(),
            ..Self::default()
        };
        let mut running = Names::new();
        let marker = active.map(|s| format!("go-mutator:{s}"));
        for line in std::str::from_utf8(&out.stdout)?.lines() {
            let event: Event = serde_json::from_str(line).context("invalid go test event")?;
            events.unviable |= event.action == "build-fail" || !event.failed_build.is_empty();
            if event.action == "output"
                && (event.output.starts_with("panic: test timed out after ")
                    || event.output.trim_end() == DEADLINE)
            {
                events.timeout = true;
            }
            if event.test.is_empty() {
                if matches!(event.action.as_str(), "pass" | "fail" | "skip") {
                    if event.action == "fail" {
                        events.failed_packages.insert(event.package.clone());
                    }
                    ensure!(
                        events.packages.insert(event.package),
                        "duplicate package result"
                    );
                }
                continue;
            }
            let id = format!("{}::{}", event.package, event.test);
            match event.action.as_str() {
                "run" => {
                    running.insert(id);
                }
                "pass" if running.remove(&id) => {
                    events.passed.insert(id);
                }
                "fail" if running.remove(&id) => {
                    events.failed.insert(id);
                }
                "output"
                    if running.contains(&id)
                        && marker.as_deref() == Some(event.output.trim_end()) =>
                {
                    events.activated.insert(id);
                }
                _ => (),
            }
        }
        Ok(events)
    }

    pub fn valid(&self) -> bool {
        self.success
            && !self.timeout
            && !self.unviable
            && !self.packages.is_empty()
            && self.failed_packages.is_empty()
            && self.failed.is_empty()
    }

    fn verdict(&self, base: &Self) -> Result<(Outcome, Vec<String>)> {
        if !self.success && self.unviable {
            return Ok((Outcome::Unviable, vec![]));
        }
        if !self.success && self.timeout {
            return Ok((Outcome::Timeout, vec![]));
        }
        ensure!(
            self.packages == base.packages,
            "incomplete go test package results"
        );
        if self.valid() {
            return Ok((Outcome::MissedMutant, vec![]));
        }
        let killers: Vec<_> = self.failed.intersection(&base.passed).cloned().collect();
        ensure!(
            !self.success
                && !killers.is_empty()
                && self
                    .failed_packages
                    .iter()
                    .all(|p| killers.iter().any(|k| k.starts_with(&format!("{p}::")))),
            "go test failed without a verified test failure"
        );
        Ok((Outcome::CaughtMutant, killers))
    }
}

fn go_test(args: &Args) -> Command {
    let mut cmd = Command::new("go");
    cmd.arg("test").env_remove("GO_MUTATOR_ACTIVE");
    if let Some(j) = args.jobs {
        cmd.arg(format!("-p={j}"));
    }
    cmd
}

pub fn test(args: &Args, overlay: Option<&Overlay>) -> Result<Events> {
    let mut cmd = go_test(args);
    if let Some(o) = overlay {
        cmd.arg("-overlay").arg(o.manifest()?);
    }
    let exe = std::env::current_exe()?;
    let path = exe.to_str().context("non-UTF8 executable path")?;
    // Go splits -exec into quoted fields without invoking a shell.
    let quote = if path.contains('\'') { '"' } else { '\'' };
    ensure!(
        !path.contains(quote),
        "cannot quote executable path for go test"
    );
    let out = cmd
        .arg(format!(
            "-exec={quote}{path}{quote} {GUARD} {}",
            args.timeout
        ))
        .args(["-json", "-count=1"])
        .arg(format!("-timeout={}s", args.timeout))
        .arg("./...")
        .output()?;
    let events = Events::parse(&out, None)?;
    if !events.valid() && (overlay.is_none() || events.failed.is_empty() && !events.unviable) {
        eprintln!(
            "{}{}",
            String::from_utf8_lossy(&out.stderr),
            String::from_utf8_lossy(&out.stdout)
        );
    }
    Ok(events)
}

struct Binary {
    dir: PathBuf,
    path: PathBuf,
    package: String,
}

pub struct Engine {
    _dir: tempfile::TempDir,
    binaries: Vec<Binary>,
    ids: Names,
    tool: PathBuf,
    timeout: std::num::NonZeroUsize,
}

impl Engine {
    pub fn build(
        args: &Args,
        inv: &Inventory,
        pending: &[&Candidate],
        base: &Events,
        stats: &mut SwitchStats,
    ) -> Result<Self> {
        let (overlay, ids) = Overlay::switched(inv, pending)?;
        stats.instrumented = ids.len();
        let dir = tempfile::tempdir()?;
        let mut binaries = Vec::new();
        let mut paths = BTreeSet::new();
        for pkg in inv.packages.values().filter(|p| p.tests().next().is_some()) {
            let name = pkg
                .import_path
                .rsplit('/')
                .next()
                .context("invalid package name")?;
            let path = dir
                .path()
                .join(format!("{name}.test{}", std::env::consts::EXE_SUFFIX));
            ensure!(
                paths.insert(path.clone()),
                "duplicate package test binary: {name}"
            );
            binaries.push(Binary {
                package: pkg.import_path.clone(),
                dir: pkg.dir.clone(),
                path,
            });
        }
        ensure!(!binaries.is_empty(), "no test binaries");
        stats.builds += 1;
        read(
            go_test(args)
                .args(["-c", "-o"])
                .arg(dir.path())
                .arg("-overlay")
                .arg(overlay.manifest()?)
                .arg("./..."),
        )?;
        let tool = read(Command::new("go").args(["tool", "-n", "test2json"]))?;
        let engine = Self {
            _dir: dir,
            binaries,
            ids,
            tool: PathBuf::from(tool.trim()),
            timeout: args.timeout,
        };
        let mut passed = Names::new();
        for b in &engine.binaries {
            let result = engine.run(b, None, None)?;
            ensure!(
                result.valid(),
                "instrumented control failed for {}",
                b.package
            );
            passed.extend(result.passed);
        }
        ensure!(
            passed == base.passed,
            "instrumented control ran different tests"
        );
        Ok(engine)
    }

    fn run(&self, b: &Binary, id: Option<&str>, test: Option<&str>) -> Result<Events> {
        let mut cmd = Command::new(&self.tool);
        cmd.current_dir(&b.dir)
            .arg("-p")
            .arg(&b.package)
            .arg(std::env::current_exe()?)
            .arg(GUARD)
            .arg(self.timeout.to_string())
            .arg(&b.path)
            .arg("-test.v=test2json")
            .arg(format!("-test.timeout={}s", self.timeout))
            .env_remove("GO_MUTATOR_ACTIVE");
        if let Some(id) = id {
            cmd.env("GO_MUTATOR_ACTIVE", id);
        }
        if let Some(test) = test {
            let pattern = test
                .split('/')
                .map(|s| format!("^{}$", regex::escape(s)))
                .collect::<Vec<_>>()
                .join("/");
            cmd.arg(format!("-test.run={pattern}"));
        }
        Events::parse(
            &cmd.output()
                .with_context(|| format!("running {}", b.package))?,
            id,
        )
    }

    fn switched(&self, c: &Candidate, base: &Events) -> Option<(Outcome, Vec<String>)> {
        if !self.ids.contains(&c.id) {
            return None;
        }
        let mut killers = Vec::new();
        for b in &self.binaries {
            let result = self.run(b, Some(&c.id), None).ok()?;
            if result.timeout {
                return Some((Outcome::Timeout, vec![]));
            }
            if result.valid() {
                continue;
            }
            if result.success || result.unviable || !result.failed_packages.contains(&b.package) {
                return None;
            }
            let verified: Vec<_> = result
                .failed
                .intersection(&result.activated)
                .filter(|id| base.passed.contains(*id))
                .cloned()
                .collect();
            if verified.is_empty() {
                // An earlier passing test may have consumed the once-per-process
                // marker. Replay the deepest failing case in a fresh process.
                let failed = result
                    .failed
                    .intersection(&base.passed)
                    .max_by_key(|name| name.matches('/').count())?;
                let test = failed.strip_prefix(&format!("{}::", b.package))?;
                let retry = self.run(b, Some(&c.id), Some(test)).ok()?;
                if retry.timeout {
                    return Some((Outcome::Timeout, vec![]));
                }
                if retry.success
                    || !retry.failed_packages.contains(&b.package)
                    || !retry.failed.contains(failed)
                    || !retry.activated.contains(failed)
                {
                    return None;
                }
                killers.push(failed.clone());
            } else {
                killers.extend(verified);
            }
        }
        (!killers.is_empty()).then_some((Outcome::CaughtMutant, killers))
    }
}

pub fn evaluate(
    args: &Args,
    inv: &Inventory,
    pending: &[&Candidate],
    base: &Events,
    stats: &mut Option<SwitchStats>,
) -> Result<Vec<(Outcome, Vec<String>)>> {
    if pending.is_empty() {
        return Ok(vec![]);
    }
    let engine = stats.as_mut().and_then(|s| {
        Engine::build(args, inv, pending, base, s)
            .inspect_err(|e| eprintln!("switching unavailable, using individual overlays: {e:#}"))
            .ok()
    });
    let mut results = Vec::new();
    for &c in pending {
        if let Some(result) = engine.as_ref().and_then(|engine| engine.switched(c, base)) {
            if result.0 == Outcome::CaughtMutant
                && let Some(s) = stats
            {
                s.confirmed += 1;
            }
            results.push(result);
        } else {
            if let Some(s) = stats {
                s.fallback += 1;
            }
            let overlay = Overlay::single(inv, c)?;
            let result = test(args, Some(&overlay))?
                .verdict(base)
                .with_context(|| c.name.clone())?;
            results.push(result);
        }
    }
    Ok(results)
}
