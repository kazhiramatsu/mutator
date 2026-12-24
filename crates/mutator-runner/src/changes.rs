use crate::{Candidate, read};
use anyhow::{Context, Result, ensure};
use mutator_core::diff::{
    FileDiff, Range, SelectMode, changed_lines, parse_unified_diff, selected,
};
use std::{
    collections::HashMap,
    fs,
    path::{Component, Path},
    process::Command,
};

#[derive(Default)]
pub struct Changes {
    pub reason: Option<String>,
    ranges: HashMap<String, Vec<Range>>,
}

fn git(args: &[&str]) -> Result<String> {
    read(Command::new("git").args(args))
}

pub(crate) fn untracked(language: Language) -> Result<Vec<String>> {
    let names = git(&[
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ".",
    ])?;
    Ok(names
        .split_terminator('\0')
        .filter(|p| !p.starts_with(language.output()))
        .map(str::to_owned)
        .collect())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Language {
    Rust,
    Go,
    Python,
    Php,
}

impl Language {
    fn output(self) -> &'static str {
        match self {
            Self::Rust => "target/",
            Self::Go | Self::Python | Self::Php => ".mutator/",
        }
    }
    fn extension(self) -> &'static str {
        match self {
            Self::Rust => ".rs",
            Self::Go => ".go",
            Self::Python => ".py",
            Self::Php => ".php",
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Rust => "Rust",
            Self::Go => "Go",
            Self::Python => "Python",
            Self::Php => "PHP",
        }
    }
    fn global(self, path: &str) -> bool {
        if matches!(self, Self::Python | Self::Php) {
            let name = path.rsplit('/').next().unwrap_or(path);
            if path
                .split('/')
                .any(|p| matches!(p, "test" | "tests" | "Tests" | "fixtures"))
            {
                return true;
            }
            return if self == Self::Python {
                matches!(
                    name,
                    "conftest.py"
                        | "__init__.py"
                        | "pyproject.toml"
                        | "pytest.ini"
                        | "setup.cfg"
                        | "setup.py"
                        | "tox.ini"
                        | "uv.lock"
                        | "poetry.lock"
                        | "Pipfile.lock"
                        | "pdm.lock"
                ) || name.starts_with("requirements")
                    || name.starts_with("test_")
                    || name.ends_with("_test.py")
            } else {
                matches!(
                    name,
                    "composer.json"
                        | "composer.lock"
                        | "bootstrap.php"
                        | "phpunit.xml"
                        | "phpunit.xml.dist"
                        | "infection.json"
                        | "infection.json.dist"
                        | "infection.dist.json"
                ) || name.ends_with("Test.php")
            };
        }
        if self == Self::Go {
            return path.ends_with("_test.go")
                || path.split('/').any(|p| {
                    matches!(
                        p,
                        "go.mod" | "go.sum" | "go.work" | "go.work.sum" | "testdata" | "vendor"
                    )
                })
                || path.ends_with(".s")
                || path.ends_with(".c")
                || path.ends_with(".h");
        }
        let parts: Vec<_> = path.split('/').collect();
        matches!(
            parts.last().copied(),
            Some(
                "Cargo.toml"
                    | "Cargo.lock"
                    | "build.rs"
                    | "rust-toolchain"
                    | "rust-toolchain.toml"
                    | "tests.rs"
            )
        ) || parts.iter().any(|s| matches!(*s, ".cargo" | "tests"))
            || path.ends_with("_test.rs")
    }
}
fn check_path(path: &str) -> Result<()> {
    ensure!(
        !path.is_empty()
            && Path::new(path)
                .components()
                .all(|c| matches!(c, Component::Normal(_))),
        "expected workspace-relative path: {path}"
    );
    Ok(())
}

impl Changes {
    pub fn full(reason: &str) -> Self {
        Self {
            reason: Some(reason.into()),
            ..Self::default()
        }
    }

    pub fn since(revision: &str, candidates: &[Candidate], language: Language) -> Result<Self> {
        let reference = git(&[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{revision}^{{commit}}"),
        ])?;
        let base = git(&["merge-base", "HEAD", reference.trim()])?;
        let text = git(&[
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--relative",
            "-M",
            "--unified=3",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            base.trim(),
            "--",
            ".",
        ])?;
        let mut changes = Self::parse(&text, candidates, language, false)?;
        for path in untracked(language)? {
            if language.global(&path)
                || (path.ends_with(language.extension())
                    && !candidates.iter().any(|c| c.file == path))
            {
                changes.reason = Some(format!("new test or input: {path}"));
            } else if path.ends_with(language.extension()) {
                changes.ranges.insert(
                    path,
                    vec![Range {
                        start: 1,
                        end: usize::MAX,
                    }],
                );
            }
        }
        Ok(changes)
    }

    pub fn patch(text: &str, candidates: &[Candidate], language: Language) -> Result<Self> {
        Self::parse(text, candidates, language, true)
    }

    fn parse(
        text: &str,
        candidates: &[Candidate],
        language: Language,
        external: bool,
    ) -> Result<Self> {
        let files = parse_unified_diff(text);
        ensure!(
            text.trim().is_empty() || !files.is_empty(),
            "expected a unified diff"
        );
        let headers = text.lines().filter(|line| line.starts_with("@@")).count();
        ensure!(
            headers == files.iter().map(|file| file.hunks.len()).sum::<usize>(),
            "invalid hunk header"
        );
        let mut changes = Changes::default();
        for file in &files {
            if let Some(old) = &file.old_path {
                check_path(old)?;
                if old.ends_with(language.extension())
                    && !file
                        .new_path
                        .as_deref()
                        .is_some_and(|new| new.ends_with(language.extension()))
                {
                    if external && file.new_path.is_none() {
                        ensure!(
                            !Path::new(old).try_exists()?,
                            "deleted file still exists: {old}"
                        );
                    }
                    changes.reason = Some(format!("removed {} source: {old}", language.name()));
                    continue;
                }
            }
            let name = file
                .new_path
                .as_deref()
                .or(file.old_path.as_deref())
                .context("diff has no file name")?;
            check_path(name)?;
            if language.global(name) || file.old_path.as_deref().is_some_and(|p| language.global(p))
            {
                changes.reason = Some(format!("test or build input: {name}"));
            }
            if !name.ends_with(language.extension()) {
                continue;
            }
            if file.binary {
                changes.reason = Some(format!("binary {} source: {name}", language.name()));
                continue;
            }
            if file.hunks.is_empty() && file.old_path.as_deref() == Some(name) {
                ensure!(
                    !external,
                    "missing {} diff hunks for {name}",
                    language.name()
                );
                // Git can emit only mode headers for an unchanged file.
                continue;
            }
            ensure!(
                fs::canonicalize(name)?.starts_with(std::env::current_dir()?.canonicalize()?),
                "source outside workspace: {name}"
            );
            let source = fs::read_to_string(name).with_context(|| format!("reading {name}"))?;
            let scopes: Vec<_> = candidates
                .iter()
                .filter(|c| c.file == name)
                .map(Candidate::scope)
                .collect();
            if !verify(file, &source, name, &scopes)? {
                changes.reason = Some(format!("edit outside known mutation scopes: {name}"));
            }
            let ranges = changes.ranges.entry(name.into()).or_default();
            if file.old_path.as_deref() != Some(name) {
                ranges.push(Range {
                    start: 1,
                    end: usize::MAX,
                });
            } else {
                ranges.extend(changed_lines(file).into_iter().map(|start| Range {
                    start,
                    end: start + 1,
                }));
            }
        }
        Ok(changes)
    }

    pub fn matches(&self, c: &Candidate, mode: SelectMode) -> bool {
        self.reason.is_some()
            || self
                .ranges
                .get(&c.file)
                .is_some_and(|ranges| selected(mode, c.node(), c.scope(), ranges))
    }
}

/// Validate even when another file already requested the entire workspace.
/// With no test-level coverage, edits outside known functions (including
/// inline tests) cannot be safely narrowed to the edited lines.
fn verify(file: &FileDiff, source: &str, name: &str, scopes: &[Range]) -> Result<bool> {
    let lines: Vec<_> = source.lines().collect();
    let mut local = !scopes.is_empty();
    for h in &file.hunks {
        let mut n = h.first_new_line();
        let mut old_count = 0;
        let mut new_count = 0;
        let mut pending_deletion = false;
        ensure!(n > 0 && n <= lines.len() + 1, "invalid start at {name}:{n}");
        for line in &h.lines {
            if !line.starts_with('+') {
                old_count += 1;
            }
            if line.starts_with('-') {
                pending_deletion = true;
                continue;
            }
            ensure!(
                lines.get(n - 1).copied() == Some(&line[1..]),
                "new text does not match {name}:{n}"
            );
            if let Some(added) = line.strip_prefix('+') {
                if (pending_deletion || !added.trim().is_empty())
                    && !scopes.iter().any(|s| s.start <= n && n < s.end)
                {
                    local = false;
                }
            } else if pending_deletion {
                // An unreplaced deletion has no new-side scope, even if a
                // different edit in this hunk can be located precisely.
                local = false;
            }
            pending_deletion = false;
            n += 1;
            new_count += 1;
        }
        ensure!(
            old_count == h.old_lines && new_count == h.new_lines,
            "truncated hunk in {name}"
        );
        if pending_deletion {
            local = false;
        }
    }
    Ok(local)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_stale_incomplete_and_out_of_workspace_rust_diffs() {
        for patch in [
            "--- a/src/lib.rs\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n",
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n",
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-before\n+stale\n",
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-before\n",
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ invalid @@\n",
            "--- a/../other.rs\n+++ b/../other.rs\n@@ -1 +1 @@\n-x\n+y\n",
        ] {
            assert!(
                Changes::patch(patch, &[], Language::Rust).is_err(),
                "{patch}"
            );
        }
    }

    #[test]
    fn rust_removal_and_build_inputs_force_full_selection() {
        for patch in [
            "diff --git a/src/old.rs b/src/old.txt\nrename from src/old.rs\nrename to src/old.txt\n",
            "--- a/src/old.rs\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n",
            "--- a/lib/Cargo.toml\n+++ b/lib/Cargo.toml\n@@ -1 +1 @@\n-a\n+b\n",
        ] {
            assert!(
                Changes::patch(patch, &[], Language::Rust)
                    .unwrap()
                    .reason
                    .is_some(),
                "{patch}"
            );
        }
    }

    #[test]
    fn localize_only_edits_inside_known_scopes() {
        let local = |body: &str, source: &str| {
            let file = parse_unified_diff(&format!("--- a/f.rs\n+++ b/f.rs\n{body}"));
            verify(&file[0], source, "f.rs", &[Range { start: 2, end: 4 }]).unwrap()
        };
        assert!(local("@@ -2 +2 @@\n-x\n+y\n", "a\ny\n"));
        assert!(!local("@@ -1 +1 @@\n-x\n+y\n", "y\nb\n"));
        assert!(!local("@@ -2 +1,0 @@\n-deleted\n", "a\n"));
        // Git can put a deleted test and a nearby function edit in the same hunk.
        assert!(!local(
            "@@ -1,3 +1,2 @@\n-#[test] fn removed() {}\n a\n-x\n+y\n",
            "a\ny\n"
        ));
    }
}
