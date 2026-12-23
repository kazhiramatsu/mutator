//! Each libtest case gets its own process and LLVM profile. A hit only says
//! that the function ran. It does not tell us which test killed a mutant.
use crate::{
    Candidate,
    inputs::{Inputs, digest},
    read,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Default, Serialize, Deserialize)]
pub struct Evidence {
    pub stamp: String,
    pub tests: Vec<String>,
}

#[derive(Default, Serialize, Deserialize)]
pub struct ProfileMap {
    pub evidence: BTreeMap<String, Evidence>,
    production: String,
    unobserved: String,
}

impl ProfileMap {
    pub fn requires_reset(&self, previous: &Self) -> bool {
        // Losing the last test for A must invalidate A, not every other
        // function. Changed code without a matching trace is different.
        self.production != previous.production && self.unobserved != previous.unobserved
    }
}

type Lines = BTreeMap<String, BTreeSet<usize>>;

#[derive(Debug)]
pub struct BaselineFailed;

impl std::fmt::Display for BaselineFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("unmutated test failed during coverage collection")
    }
}

impl std::error::Error for BaselineFailed {}

#[derive(Deserialize)]
struct Export {
    data: Vec<Unit>,
}
#[derive(Deserialize)]
struct Unit {
    files: Vec<File>,
}
#[derive(Deserialize)]
struct File {
    filename: PathBuf,
    // line, column, count, hasCount, isRegionEntry, isGapRegion
    segments: Vec<(usize, usize, u64, bool, bool, bool)>,
}

fn lines(text: &str, root: &Path) -> Result<Lines> {
    let export: Export = serde_json::from_str(text)?;
    let mut hits = Lines::new();
    for file in export.data.into_iter().flat_map(|u| u.files) {
        let Ok(path) = file.filename.canonicalize() else {
            continue;
        };
        let Ok(relative) = path.strip_prefix(root) else {
            continue;
        };
        let target = hits
            .entry(relative.to_string_lossy().replace('\\', "/"))
            .or_default();
        for (line, _, count, counted, _, gap) in file.segments {
            if counted && !gap && count > 0 {
                target.insert(line);
            }
        }
    }
    Ok(hits)
}

struct Tools {
    cov: PathBuf,
    profdata: PathBuf,
}

impl Tools {
    fn find() -> Result<Self> {
        let lib =
            PathBuf::from(read(Command::new("rustc").args(["--print", "target-libdir"]))?.trim());
        let bin = lib
            .parent()
            .context("invalid rustc target directory")?
            .join("bin");
        let tool = |key: &str, name: &str| {
            if let Some(path) = env::var_os(key) {
                return PathBuf::from(path);
            }
            let name = format!("{name}{}", env::consts::EXE_SUFFIX);
            let bundled = bin.join(&name);
            if bundled.is_file() {
                return bundled;
            }
            #[cfg(target_os = "macos")]
            if let Ok(prefix) = read(Command::new("brew").args(["--prefix", "llvm"])) {
                let path = Path::new(prefix.trim()).join("bin").join(&name);
                if path.is_file() {
                    return path;
                }
            }
            PathBuf::from(name)
        };
        Ok(Self {
            cov: tool("LLVM_COV", "llvm-cov"),
            profdata: tool("LLVM_PROFDATA", "llvm-profdata"),
        })
    }

    fn measure(
        &self,
        binary: &Path,
        cwd: &Path,
        name: &str,
        root: &Path,
        tmp: &Path,
    ) -> Result<Option<Lines>> {
        let case = tempfile::tempdir_in(tmp)?;
        let raw = case.path().join("case.profraw");
        let profile = case.path().join("case.profdata");
        let output = Command::new(binary)
            .current_dir(cwd)
            .env("LLVM_PROFILE_FILE", &raw)
            .args(["--exact", name, "--test-threads=1", "--color=never"])
            .output()?;
        if !output.status.success() {
            eprint!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return Err(BaselineFailed.into());
        }
        let output = String::from_utf8_lossy(&output.stdout);
        if output.contains("0 passed; 0 failed; 1 ignored") {
            return Ok(None);
        }
        ensure!(
            output.contains("test result: ok. 1 passed; 0 failed;"),
            "cannot verify single test {name}"
        );
        read(
            Command::new(&self.profdata)
                .args(["merge", "-sparse"])
                .arg(raw)
                .arg("-o")
                .arg(&profile),
        )
        .context("install llvm-tools-preview or set LLVM_PROFDATA")?;
        let json = read(
            Command::new(&self.cov)
                .args(["export", "--skip-functions", "--instr-profile"])
                .arg(profile)
                .arg(binary),
        )
        .context("install llvm-tools-preview or set LLVM_COV")?;
        Ok(Some(lines(&json, root)?))
    }
}

#[derive(Deserialize)]
struct Artifact {
    executable: Option<PathBuf>,
    manifest_path: PathBuf,
    target: Target,
    profile: Profile,
}
#[derive(Deserialize)]
struct Target {
    src_path: PathBuf,
    name: String,
}
#[derive(Deserialize)]
struct Profile {
    test: bool,
}

fn collect() -> Result<BTreeMap<String, Lines>> {
    let root = env::current_dir()?.canonicalize()?;
    let tools = Tools::find()?;
    let output = root.join("target/mutator");
    fs::create_dir_all(&output)?;
    let tmp = tempfile::tempdir_in(&output)?;
    let discard = tmp.path().join("setup-%p-%m.profraw");
    let mut cmd = Command::new("cargo");
    cmd.args([
        "test",
        "--workspace",
        "--no-run",
        "--message-format=json-render-diagnostics",
        "--target-dir",
    ])
    .arg(output.join("instrumented"))
    // Compiler caches can remap a subset of paths to a synthetic root
    // on cache hits. Profiles must refer to this checkout.
    .env("RUSTC_WRAPPER", "")
    .env("LLVM_PROFILE_FILE", &discard);
    if let Ok(flags) = env::var("CARGO_ENCODED_RUSTFLAGS") {
        cmd.env(
            "CARGO_ENCODED_RUSTFLAGS",
            format!("{flags}\x1f-Cinstrument-coverage").trim_start_matches('\x1f'),
        );
    } else {
        cmd.env(
            "RUSTFLAGS",
            format!(
                "{} -Cinstrument-coverage",
                env::var("RUSTFLAGS").unwrap_or_default()
            ),
        );
    }
    let artifacts = read(&mut cmd)?;
    let mut tests = BTreeMap::new();
    for line in artifacts.lines().filter(|s| s.starts_with('{')) {
        let value: serde_json::Value = serde_json::from_str(line)?;
        if value["reason"] != "compiler-artifact" {
            continue;
        }
        let artifact: Artifact = serde_json::from_value(value)?;
        let Some(binary) = artifact.executable.filter(|_| artifact.profile.test) else {
            continue;
        };
        let cwd = artifact
            .manifest_path
            .parent()
            .context("missing package path")?;
        let src = artifact
            .target
            .src_path
            .strip_prefix(&root)?
            .to_string_lossy()
            .replace('\\', "/");
        let listing = read(
            Command::new(&binary)
                .current_dir(cwd)
                .env("LLVM_PROFILE_FILE", &discard)
                .args(["--list", "--format", "terse"]),
        )?;
        for line in listing.lines().filter(|s| !s.is_empty()) {
            let name = line
                .strip_suffix(": test")
                .or_else(|| line.strip_suffix(": benchmark"))
                .context("expected libtest --list output")?;
            let id = format!("{src}::{}::{name}", artifact.target.name);
            if let Some(hits) = tools
                .measure(&binary, cwd, name, &root, tmp.path())
                .with_context(|| format!("profiling {id}"))?
            {
                ensure!(tests.insert(id, hits).is_none(), "ambiguous test identity");
            }
        }
    }
    Ok(tests)
}

fn touches(hits: &Lines, file: &str, first: usize, last: usize) -> bool {
    hits.get(file)
        .is_some_and(|lines| lines.range(first..=last).next().is_some())
}

// Include every body a test traversed in its fingerprint. If it covers A
// and B, an edit to A can change its ability to catch a mutant in B.
fn summarize(
    inputs: &Inputs,
    candidates: &[Candidate],
    tests: BTreeMap<String, Lines>,
) -> ProfileMap {
    let mut unseen = Vec::new();
    let mut production = Vec::new();
    let mut dependencies = BTreeMap::<&str, Vec<_>>::new();
    let mut recognized = BTreeSet::new();
    for (file, bodies) in &inputs.bodies {
        for body in bodies {
            if !body.test {
                production.push((file, &body.hash));
            }
            let mut seen = false;
            for (test, hits) in &tests {
                if touches(hits, file, body.first, body.last) {
                    seen = true;
                    dependencies
                        .entry(test)
                        .or_default()
                        .push((file, &body.hash));
                    if body.test {
                        recognized.insert(test);
                    }
                }
            }
            if !seen && !body.test {
                unseen.push((file, &body.hash));
            }
        }
    }
    // Unmapped test harnesses cannot justify selective reuse.
    let global = if recognized.len() == tests.len() {
        inputs.global.clone()
    } else {
        inputs.tree.clone()
    };
    let fingerprints: BTreeMap<_, _> = dependencies
        .into_iter()
        .map(|(id, hashes)| (id, digest(&hashes)))
        .collect();
    let evidence = candidates
        .iter()
        .map(|c| {
            let scope = c.scope();
            let hits: BTreeMap<_, _> = tests
                .iter()
                .filter(|(_, lines)| touches(lines, &c.file, scope.start, scope.end - 1))
                .map(|(id, _)| (id.clone(), fingerprints.get(id.as_str())))
                .collect();
            let stamp = if hits.is_empty() {
                inputs.tree.clone()
            } else {
                digest(&(&global, &hits))
            };
            (
                c.id.clone(),
                Evidence {
                    stamp,
                    tests: hits.into_keys().collect(),
                },
            )
        })
        .collect();
    ProfileMap {
        evidence,
        production: digest(&production),
        unobserved: digest(&unseen),
    }
}

pub fn measure(inputs: &Inputs, candidates: &[Candidate]) -> Result<ProfileMap> {
    let tests = collect().context("collecting per-test coverage")?;
    eprintln!("profiled {} tests", tests.len());
    Ok(summarize(inputs, candidates, tests))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inputs::Body;
    use serde_json::json;

    fn profile(changed: &str, connected: bool, mapped: bool) -> ProfileMap {
        let body = |n: usize, name: &str| Body {
            first: n,
            last: n,
            hash: name.into(),
            test: n == 4,
        };
        let file = "src/lib.rs".to_string();
        let inputs = Inputs {
            tree: changed.into(),
            exact: String::new(),
            global: "unchanged".into(),
            bodies: BTreeMap::from([(
                file.clone(),
                vec![body(1, "a"), body(2, changed), body(4, "case")],
            )]),
        };
        let pos = json!({"line":1,"column":1});
        let mut candidate: Candidate = serde_json::from_value(json!({
            "package":"demo","file":file,"name":"a","genre":"FnValue","replacement":"0",
            "span":{"start":pos,"end":pos}
        }))
        .unwrap();
        candidate.id = "a".into();
        let mut hits = BTreeSet::from([1]);
        if connected {
            hits.insert(2);
        }
        if mapped {
            hits.insert(4);
        }
        let tests = BTreeMap::from([("case".into(), Lines::from([(file, hits)]))]);
        summarize(&inputs, &[candidate], tests)
    }

    #[test]
    fn another_body_traversed_by_the_same_test_invalidates_the_verdict() {
        let before = profile("old", true, true);
        let after = profile("new", true, true);
        assert_ne!(before.evidence["a"].stamp, after.evidence["a"].stamp);
        assert!(!after.requires_reset(&before));
    }

    #[test]
    fn unobserved_code_and_unmapped_tests_do_not_allow_cross_edit_reuse() {
        assert!(profile("new", false, true).requires_reset(&profile("old", false, true)));
        assert_ne!(
            profile("old", false, false).evidence["a"].stamp,
            profile("new", false, false).evidence["a"].stamp
        );
    }
}
