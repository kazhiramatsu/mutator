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

pub(crate) fn untracked(language: Language<'_>) -> Result<Vec<String>> {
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
        .filter(|p| !p.starts_with(language.output))
        .map(str::to_owned)
        .collect())
}

/// Project file policy. Adapters supply it, including for external runtimes.
#[derive(Clone, Copy)]
pub struct Language<'a> {
    pub name: &'a str,
    pub extension: &'a str,
    pub output: &'a str,
    pub extra_inputs: &'a [&'a str],
    pub global: &'a dyn Fn(&str) -> bool,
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

/// An external patch can be checked before discovery and reused for selection.
pub struct Patch(Vec<FileDiff>);

impl Patch {
    pub fn preflight(text: &str, language: Language<'_>) -> Result<Self> {
        let patch = Self::parse(text)?;
        patch.select(&[], language)?;
        Ok(patch)
    }

    fn parse(text: &str) -> Result<Self> {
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
        Ok(Self(files))
    }

    pub fn select(&self, candidates: &[Candidate], language: Language<'_>) -> Result<Changes> {
        Changes::from_files(&self.0, candidates, language, true)
    }
}

fn verify_mode(file: &FileDiff, name: &str) -> Result<()> {
    let executable = match (file.old_mode.as_deref(), file.new_mode.as_deref()) {
        (Some("100644"), Some("100755")) => true,
        (Some("100755"), Some("100644")) => false,
        _ => anyhow::bail!("unsupported mode change for {name}"),
    };
    // Git represents regular file modes by the owner's execute bit.
    ensure!(
        cfg!(unix) && (crate::executable_bits(Path::new(name))? & 0o100 != 0) == executable,
        "cannot verify executable mode for {name}"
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

    pub fn since(revision: &str, candidates: &[Candidate], language: Language<'_>) -> Result<Self> {
        // HEAD is its own merge base. The common case needs only git diff.
        let base = if revision == "HEAD" {
            "HEAD".to_owned()
        } else {
            let reference = git(&[
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("{revision}^{{commit}}"),
            ])?;
            git(&["merge-base", "HEAD", reference.trim()])?
        };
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
        let mut changes = Self::from_files(&Patch::parse(&text)?.0, candidates, language, false)?;
        for path in untracked(language)? {
            if (language.global)(&path)
                || (path.ends_with(language.extension)
                    && !candidates.iter().any(|c| c.file == path))
            {
                changes.reason = Some(format!("new test or input: {path}"));
            } else if path.ends_with(language.extension) {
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

    pub fn patch(text: &str, candidates: &[Candidate], language: Language<'_>) -> Result<Self> {
        Patch::parse(text)?.select(candidates, language)
    }

    fn from_files(
        files: &[FileDiff],
        candidates: &[Candidate],
        language: Language<'_>,
        external: bool,
    ) -> Result<Self> {
        let mut changes = Changes::default();
        for file in files {
            let old = file.old_path.as_deref();
            let new = file.new_path.as_deref();
            let name = new.or(old).context("diff has no file name")?;
            for path in old.into_iter().chain(new) {
                check_path(path)?;
            }
            let source_file = new.is_some_and(|s| s.ends_with(language.extension));
            let global = old.into_iter().chain(new).any(language.global);
            let removed_source =
                !source_file && old.is_some_and(|s| s.ends_with(language.extension));
            if global {
                changes.reason = Some(format!("test or build input: {name}"));
            } else if removed_source {
                changes.reason = Some(format!("removed {} source: {name}", language.name));
            }
            if new.is_none() {
                if external {
                    ensure!(
                        !Path::new(name).try_exists()?,
                        "deleted file still exists: {name}"
                    );
                }
                continue;
            }
            // Full selection still promises the supplied patch matches this checkout.
            if !source_file && !(external && (global || removed_source)) {
                continue;
            }
            if external
                && file.renamed
                && let Some(old) = old
            {
                // A separate rename or creation can repopulate the old path.
                ensure!(
                    !Path::new(old).try_exists()?
                        || files.iter().any(|f| f.new_path.as_deref() == Some(old)),
                    "renamed file still exists: {old}"
                );
            }
            if file.binary {
                ensure!(!external, "cannot verify binary diff for {name}");
                changes.reason = Some(format!("binary {} source: {name}", language.name));
                continue;
            }
            ensure!(
                fs::canonicalize(name)?.starts_with(std::env::current_dir()?.canonicalize()?),
                "source outside workspace: {name}"
            );
            let mode_change = file.old_mode.is_some() || file.new_mode.is_some();
            if external && mode_change {
                verify_mode(file, name)?;
            }
            if file.hunks.is_empty() && old == new {
                ensure!(
                    !external || mode_change,
                    "missing {} diff hunks for {name}",
                    language.name
                );
                changes.reason = Some(format!("file mode changed: {name}"));
                continue;
            }
            let source = fs::read_to_string(name).with_context(|| format!("reading {name}"))?;
            if !source_file {
                verify(file, &source, name, &[])?;
                continue;
            }
            let scopes: Vec<_> = candidates
                .iter()
                .filter(|c| c.file == name)
                .map(Candidate::scope)
                .collect();
            if !verify(file, &source, name, &scopes)? {
                changes.reason = Some(format!("edit outside known mutation scopes: {name}"));
                continue;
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
        for (index, line) in h.lines.iter().enumerate() {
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
            ensure!(
                (h.unterminated == Some(index)) == (n == lines.len() && !source.ends_with('\n')),
                "final newline does not match {name}:{n}"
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

    const LANGUAGE: Language<'static> = Language {
        name: "test",
        extension: ".rs",
        output: "target/",
        extra_inputs: &[],
        global: &|path| path.ends_with("Cargo.toml"),
    };

    #[test]
    fn reject_stale_incomplete_and_out_of_workspace_rust_diffs() {
        for patch in [
            "--- a/Cargo.toml\n+++ b/Cargo.toml\n@@ -1 +1 @@\n-a\n+stale\n",
            "--- a/Cargo.toml\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n",
            "--- a/src/lib.rs\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n",
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n",
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-before\n+stale\n",
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-before\n",
            "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ invalid @@\n",
            "--- a/../other.rs\n+++ b/../other.rs\n@@ -1 +1 @@\n-x\n+y\n",
        ] {
            assert!(Changes::patch(patch, &[], LANGUAGE).is_err(), "{patch}");
        }
    }

    #[test]
    fn rust_removal_and_build_inputs_force_full_selection() {
        for patch in [
            "diff --git a/src/old.rs b/Cargo.toml\nrename from src/old.rs\nrename to Cargo.toml\n",
            "--- a/src/old.rs\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n",
            "--- a/Cargo.toml\n+++ b/Cargo.toml\n@@ -1 +1 @@\n-a\n+[package]\n",
        ] {
            assert!(
                Changes::patch(patch, &[], LANGUAGE)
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
