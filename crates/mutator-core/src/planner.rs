use crate::{Decision, Mutant, MutantResult, PlanInput, Status, TestInfo, by_key, unique};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

impl MutantResult {
    fn killers(&self) -> &[String] {
        if self.status != Status::Killed {
            return &[];
        }
        self.attribution
            .as_ref()
            .map_or(&self.killed_by, |a| &a.tests)
    }
}

/// A runner with one private suite per mutant uses the same stamp for the
/// suite and the enclosing scope. Only confirmed kills and misses qualify.
pub struct Aggregate<'a> {
    pub file: &'a str,
    pub scope_id: &'a str,
    pub stamp: &'a str,
    pub previous: Option<&'a str>,
}

/// Specialization of plan for independent aggregate verdicts. With exactly
/// one covering suite, an unchanged stamp proves both the killer and the
/// complete coverage set. Keep Index's last stamp per scope for mixed inputs.
pub fn reusable_aggregates(sites: &[Aggregate<'_>]) -> Vec<bool> {
    let uniform = sites.windows(2).all(|pair| pair[0].stamp == pair[1].stamp);
    if uniform {
        return sites.iter().map(|s| s.previous == Some(s.stamp)).collect();
    }
    let scope = |s: &Aggregate<'_>| format!("{}#{}", s.file, s.scope_id);
    let current: HashMap<_, _> = sites.iter().map(|s| (scope(s), s.stamp)).collect();
    sites
        .iter()
        .map(|s| s.previous == Some(s.stamp) && current[&scope(s)] == s.stamp)
        .collect()
}

/// Plan one execution, conservatively invalidating any test that touched changed code.
pub fn plan(input: &PlanInput) -> Vec<Decision<'_>> {
    plan_with_related(input, &|_, _| true)
}

/// As in the experimental TS call graph, the predicate takes the mutant's scope
/// and a changed scope (file#scope). Direct edits to a test always invalidate it.
pub fn plan_with_related<'a>(
    input: &'a PlanInput,
    related: &dyn Fn(&str, &str) -> bool,
) -> Vec<Decision<'a>> {
    let index = Index::new(input);
    input
        .mutants
        .iter()
        .map(|m| index.decide(input, m, related))
        .collect()
}

#[derive(Default)]
struct Index<'a> {
    tests: HashMap<&'a str, &'a TestInfo>,
    // None and an empty, valid snapshot have different coverage fallbacks.
    previous: Option<HashMap<&'a str, (usize, &'a MutantResult)>>,
    changed: HashSet<&'a str>,
    touched: HashMap<&'a str, HashSet<Rc<str>>>,
    kills: HashMap<Rc<str>, HashMap<&'a str, usize>>,
}

impl<'a> Index<'a> {
    fn new(input: &'a PlanInput) -> Self {
        let mut index = Self {
            tests: input.tests.iter().map(|t| (t.id.as_str(), t)).collect(),
            changed: input.affected.tests.iter().map(String::as_str).collect(),
            ..Self::default()
        };
        let Some(old) = input
            .previous
            .as_ref()
            .filter(|p| p.tool_version == input.tool_version && p.env_hash == input.env_hash)
        else {
            return index;
        };
        index.previous = Some(by_key(old));
        let before: HashMap<_, _> = old
            .tests
            .iter()
            .map(|t| (t.id.as_str(), t.fingerprint.as_str()))
            .collect();
        for t in &input.tests {
            if before.get(t.id.as_str()).copied() != Some(t.fingerprint.as_str()) {
                index.changed.insert(&t.id);
            }
        }
        for id in before.keys() {
            if !index.tests.contains_key(id) {
                index.changed.insert(id);
            }
        }

        let current: HashMap<_, _> = input
            .mutants
            .iter()
            .map(|m| (format!("{}#{}", m.file, m.scope.id), m.scope.hash.as_str()))
            .collect();
        for r in &old.results {
            let scope: Rc<str> = format!("{}#{}", r.file, r.scope_id).into();
            if current.get(scope.as_ref()).copied() != Some(r.scope_hash.as_str())
                || input.affected.scopes.contains(scope.as_ref())
            {
                for id in &r.covered_by {
                    index.touched.entry(id).or_default().insert(scope.clone());
                }
            }
            if r.status == Status::Killed {
                let counts = index.kills.entry(scope).or_default();
                for id in r.killers() {
                    *counts.entry(id).or_default() += 1;
                }
            }
        }
        index
    }

    fn decide(
        &self,
        input: &'a PlanInput,
        m: &'a Mutant,
        related: &dyn Fn(&str, &str) -> bool,
    ) -> Decision<'a> {
        if let Some(reason) = &m.ignored {
            return Decision::Ignored { reason };
        }
        let is_static = input.static_keys.contains(&m.key);
        let scope = format!("{}#{}", m.file, m.scope.id);
        let previous = self
            .previous
            .as_ref()
            .and_then(|p| p.get(m.key.as_str()))
            .copied();
        let hits = input
            .coverage
            .as_ref()
            .and_then(|c| c.get(&m.key))
            .map_or(&[][..], Vec::as_slice);
        if let Some(cached) = previous.filter(|(_, r)| r.matches(m))
            && let Some(reused) = self.reuse(cached, hits, is_static, input.kill_matrix, |id| {
                self.changed.contains(id)
                    || self
                        .touched
                        .get(id)
                        .is_some_and(|changes| changes.iter().any(|c| related(&scope, c)))
            })
        {
            return reused;
        }

        let all = || input.tests.iter().map(|t| t.id.as_str());
        let mut selected = if is_static {
            let loaded = input.static_tests.get(&m.key);
            let runtime = hits.iter().map(String::as_str);
            match loaded {
                Some(ids) => unique(ids.iter().map(String::as_str).chain(runtime)),
                None => unique(all().chain(runtime)),
            }
        } else if input.coverage.is_some() {
            unique(hits.iter().map(String::as_str))
        } else if self.previous.is_some() {
            previous
                .into_iter()
                .flat_map(|(_, r)| &r.covered_by)
                .map(String::as_str)
                .filter(|t| self.tests.contains_key(t))
                .collect()
        } else {
            all().collect()
        };
        if selected.is_empty() {
            return Decision::NoCoverage;
        }
        if m.weak
            && !is_static
            && let Some(infection) = &input.infection
        {
            let infected: HashSet<_> = infection
                .infected
                .get(&m.key)
                .into_iter()
                .flatten()
                .map(String::as_str)
                .collect();
            selected.retain(|t| !infection.observed.contains(*t) || infected.contains(t));
            if selected.is_empty() {
                return Decision::NotInfected;
            }
        }
        self.order(&mut selected, &scope, previous.map(|(_, r)| r));
        let total: f64 = selected
            .iter()
            .filter_map(|t| self.tests.get(t))
            .map(|t| t.duration_ms)
            .sum();
        let scaled = total * input.options.timeout_factor;
        // Math.round breaks ties towards positive infinity.
        let rounded = if scaled.fract() == -0.5 {
            scaled.ceil()
        } else {
            scaled.round()
        };
        Decision::Run {
            tests: selected,
            is_static,
            timeout_ms: rounded + input.options.timeout_ms,
        }
    }

    fn reuse(
        &self,
        (previous_index, r): (usize, &MutantResult),
        hits: &[String],
        is_static: bool,
        kill_matrix: bool,
        affected: impl Fn(&str) -> bool,
    ) -> Option<Decision<'a>> {
        let same_tests = || {
            if is_static && (!self.changed.is_empty() || !self.touched.is_empty()) {
                return false;
            }
            if r.covered_by.iter().any(|t| affected(t)) {
                return false;
            }
            if hits.is_empty() || matches!(r.status, Status::Timeout | Status::RuntimeError) {
                return true;
            }
            if r.status == Status::NoCoverage {
                return false;
            }
            let before: HashSet<_> = r.covered_by.iter().collect();
            hits.iter().all(|t| before.contains(t))
        };
        let drop_matrix = match r.status {
            Status::Ignored | Status::Pending | Status::CompileError => return None,
            Status::Killed => {
                // One unchanged named killer proves the verdict. A matrix
                // additionally promises that all the other outcomes hold.
                if !r
                    .killers()
                    .iter()
                    .any(|t| self.tests.contains_key(t.as_str()) && !affected(t))
                {
                    return None;
                }
                let full = r.matrix && r.attribution.is_none() && same_tests();
                if kill_matrix && !full {
                    return None;
                }
                r.matrix && !full
            }
            _ if same_tests() => false,
            _ => return None,
        };
        Some(Decision::Reuse {
            previous_index,
            drop_matrix,
        })
    }

    fn order(&self, tests: &mut [&str], scope: &str, previous: Option<&MutantResult>) {
        if tests.len() < 2 {
            return;
        }
        let own: HashMap<_, _> = previous
            .into_iter()
            .flat_map(MutantResult::killers)
            .enumerate()
            .map(|(i, t)| (t.as_str(), i))
            .collect();
        let siblings = self.kills.get(scope);
        let rank = |t: &str| {
            if let Some(i) = own.get(t) {
                return (0, *i as f64, 0.0);
            }
            let duration = self
                .tests
                .get(t)
                .map_or(f64::INFINITY, |test| test.duration_ms);
            match siblings.and_then(|counts| counts.get(t)) {
                Some(n) => (1, -(*n as f64), duration),
                None => (2, duration, 0.0),
            }
        };
        // Ranking looks up coverage history and duration by test ID. Do it
        // once per test, even when many tests share the same duration.
        let mut ranked: Vec<_> = tests.iter().map(|&id| (id, rank(id))).collect();
        ranked.sort_unstable_by(|(a, left), (b, right)| {
            left.partial_cmp(right)
                .unwrap_or(Ordering::Equal)
                // JavaScript compares strings by UTF-16 code units.
                .then_with(|| a.encode_utf16().cmp(b.encode_utf16()))
        });
        for (test, (id, _)) in tests.iter_mut().zip(ranked) {
            *test = id;
        }
    }
}
