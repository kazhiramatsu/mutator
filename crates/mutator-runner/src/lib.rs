//! Shared adapter contracts. Tool-specific discovery and execution live in the binaries.
#![forbid(unsafe_code)]
pub mod changes;
pub use changes::Language;

use anyhow::{Context, Result, ensure};
use mutator_core::diff::Range;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashMap},
    io::{BufWriter, Write},
    path::Path,
    process::Command,
};

mod plan;
pub use plan::plan_rows;

#[derive(Deserialize)]
pub struct Position {
    pub line: usize,
    pub column: usize,
}

#[derive(Deserialize)]
pub struct Span {
    pub start: Position,
    pub end: Position,
}

impl Span {
    // cargo-mutants intersects inclusive source lines. Half-open line intervals
    // avoid conflating its columns with JavaScript's UTF-16 offsets.
    fn lines(&self) -> Range {
        Range {
            start: self.start.line,
            end: self.end.line + 1,
        }
    }
}

#[derive(Deserialize)]
pub struct Function {
    pub function_name: String,
    pub span: Span,
}

#[derive(Deserialize)]
pub struct Candidate {
    #[serde(skip)]
    pub id: String,
    pub name: String,
    pub file: String,
    pub package: String,
    pub genre: String,
    pub replacement: String,
    pub span: Span,
    pub function: Option<Function>,
}

impl Candidate {
    pub fn node(&self) -> Range {
        self.span.lines()
    }
    pub fn scope(&self) -> Range {
        self.function
            .as_ref()
            .map_or_else(|| self.node(), |f| f.span.lines())
    }
    pub fn scope_id(&self) -> &str {
        self.function
            .as_ref()
            .map_or(&self.id, |f| &f.function_name)
    }
}

// cargo-mutants uses current coordinates for --re. Keep those names for
// execution and use an occurrence number within the function for storage.
pub fn identify(candidates: &mut [Candidate]) -> Result<()> {
    let mut sites: Vec<_> = candidates.iter_mut().collect();
    sites.sort_by_key(|c| (c.span.start.line, c.span.start.column));
    let mut counts = HashMap::<_, usize>::new();
    for c in sites {
        let prefix = format!("{}:{}:{}: ", c.file, c.span.start.line, c.span.start.column);
        let description = c
            .name
            .strip_prefix(&prefix)
            .context("missing mutation location")?;
        let base = serde_json::to_string(&(
            &c.package,
            &c.file,
            c.function.as_ref().map(|f| &f.function_name),
            &c.genre,
            description,
            &c.replacement,
        ))?;
        let ordinal = counts.entry(base.clone()).or_default();
        c.id = format!("{}-{ordinal}", blake3::hash(base.as_bytes()).to_hex());
        *ordinal += 1;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum Outcome {
    CaughtMutant,
    MissedMutant,
    Unviable,
    Timeout,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row<'a> {
    pub id: &'a str,
    pub name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub covered_by: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub killed_by: Vec<String>,
    #[serde(skip)]
    pub prior_killers: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub nextest_filters: Vec<Vec<String>>,
    pub decision: &'static str,
    pub outcome: Option<Outcome>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report<'a> {
    pub total: usize,
    pub selected: usize,
    pub run: usize,
    pub reused: usize,
    pub missed: usize,
    pub coverage_pending: bool,
    pub full_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub switching: Option<SwitchStats>,
    pub mutants: Vec<Row<'a>>,
}

#[derive(Default, Serialize)]
pub struct SwitchStats {
    pub builds: usize,
    pub instrumented: usize,
    pub confirmed: usize,
    pub fallback: usize,
}

#[derive(Serialize, Deserialize)]
pub struct Verdict {
    pub stamp: String,
    pub outcome: Outcome,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub killed_by: Vec<String>,
}

pub fn read(command: &mut Command) -> Result<String> {
    let output = command
        .output()
        .with_context(|| format!("running {command:?}"))?;
    ensure!(
        output.status.success(),
        "{command:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(String::from_utf8(output.stdout)?)
}

pub fn digest(value: &impl serde::Serialize) -> String {
    blake3::hash(&serde_json::to_vec(value).expect("serializable fingerprint"))
        .to_hex()
        .to_string()
}

/// Batch the serializer's small writes. Flush before the atomic rename so a
/// delayed I/O error cannot replace a valid snapshot with a truncated one.
pub fn save_cache(path: &Path, snapshot: &impl Serialize) -> Result<()> {
    let dir = path.parent().context("cache path has no parent")?;
    std::fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    {
        let mut out = BufWriter::with_capacity(64 * 1024, &mut tmp);
        serde_json::to_writer(&mut out, snapshot)?;
        out.flush()?;
    }
    tmp.persist(path)?;
    Ok(())
}

/// Include executable bits in every layer of workspace reuse, including
/// syntax-normalized sources. Read/write permission changes alone are irrelevant.
pub fn executable_bits(path: &Path) -> Result<u32> {
    let metadata = path.symlink_metadata()?;
    ensure!(
        metadata.is_file(),
        "unsupported cache input: {}",
        path.display()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Ok(metadata.permissions().mode() & 0o111)
    }
    #[cfg(not(unix))]
    Ok(0)
}

pub fn workspace_files(language: Language<'_>) -> Result<BTreeSet<String>> {
    let tracked = read(Command::new("git").args(["ls-files", "--cached", "-z", "--", "."]))?;
    let mut paths: BTreeSet<_> = tracked.split_terminator('\0').map(str::to_owned).collect();
    paths.extend(changes::untracked(language)?);
    paths.extend(language.extra_inputs.iter().map(|path| (*path).to_owned()));
    Ok(paths)
}
