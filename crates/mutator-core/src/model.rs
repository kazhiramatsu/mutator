//! The subset of packages/core/src/types.ts needed to decide what to run.
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub type Coverage = HashMap<String, Vec<String>>;

#[derive(Debug, Deserialize)]
pub struct Scope {
    pub id: String,
    pub hash: String,
}

#[derive(Debug, Deserialize)]
pub struct Mutant {
    pub key: String,
    pub file: String,
    pub scope: Scope,
    pub ignored: Option<String>,
    #[serde(default)]
    pub weak: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestInfo {
    pub id: String,
    pub fingerprint: String,
    pub duration_ms: f64,
}

#[derive(Debug, PartialEq, Eq, Deserialize)]
pub enum Status {
    Killed,
    Survived,
    NoCoverage,
    Timeout,
    RuntimeError,
    Ignored,
    CompileError,
    Pending,
}

/// A file or load failure can have the same spelling as a test ID.
#[derive(Debug, Deserialize)]
pub struct KillAttribution {
    pub tests: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MutantResult {
    pub key: String,
    pub file: String,
    pub scope_id: String,
    pub scope_hash: String,
    pub status: Status,
    pub killed_by: Vec<String>,
    pub attribution: Option<KillAttribution>,
    pub covered_by: Vec<String>,
    #[serde(default)]
    pub matrix: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub tool_version: String,
    pub env_hash: String,
    pub results: Vec<MutantResult>,
    pub tests: Vec<TestInfo>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct Affected {
    pub tests: HashSet<String>,
    pub scopes: HashSet<String>,
}

#[derive(Debug, Deserialize)]
pub struct Infection {
    pub infected: Coverage,
    pub observed: HashSet<String>,
}

#[derive(Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PlanOptions {
    pub timeout_factor: f64,
    pub timeout_ms: f64,
}

impl Default for PlanOptions {
    fn default() -> Self {
        Self {
            timeout_factor: 1.5,
            timeout_ms: 5000.0,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanInput {
    pub mutants: Vec<Mutant>,
    pub tests: Vec<TestInfo>,
    /// None means unmeasured. An empty map means measured with zero hits.
    pub coverage: Option<Coverage>,
    pub static_keys: HashSet<String>,
    #[serde(default)]
    pub static_tests: Coverage,
    pub infection: Option<Infection>,
    pub previous: Option<Snapshot>,
    pub tool_version: String,
    pub env_hash: String,
    #[serde(default)]
    pub options: PlanOptions,
    #[serde(default)]
    pub affected: Affected,
    #[serde(default)]
    pub kill_matrix: bool,
}

/// One decision per current mutant, in input order. The caller keeps the full
/// original records, including source spans, diagnostics and runner metadata.
#[derive(Debug, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Decision<'a> {
    Ignored {
        reason: &'a str,
    },
    /// Reuse `previous.results[previous_index]`, removing a stale matrix flag if requested.
    Reuse {
        previous_index: usize,
        drop_matrix: bool,
    },
    NoCoverage,
    NotInfected,
    Run {
        tests: Vec<&'a str>,
        is_static: bool,
        timeout_ms: f64,
    },
}
