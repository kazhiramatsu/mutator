//! Separate source locations from syntax and keep unknown inputs global.
use crate::{changes::untracked, read};
use anyhow::{Result, ensure};
use quote::ToTokens;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
    process::Command,
};
use syn::visit_mut::{self, VisitMut};

pub fn digest(value: &impl serde::Serialize) -> String {
    blake3::hash(&serde_json::to_vec(value).expect("serializable fingerprint"))
        .to_hex()
        .to_string()
}

pub struct Inputs {
    pub exact: String,
    pub tree: String,
    pub global: String,
    pub bodies: BTreeMap<String, Vec<Body>>,
}

pub struct Body {
    pub first: usize,
    pub last: usize,
    pub hash: String,
    pub test: bool,
}

#[derive(Default)]
struct Extract(Vec<Body>);

impl Extract {
    fn body(&mut self, sig: &syn::Signature, block: &syn::Block, test: bool, hash: String) {
        self.0.push(Body {
            first: sig.ident.span().start().line,
            last: block.brace_token.span.close().end().line,
            hash,
            test,
        });
    }
}

impl VisitMut for Extract {
    fn visit_item_mut(&mut self, node: &mut syn::Item) {
        if let syn::Item::Fn(f) = node {
            let test = f.attrs.iter().any(|a| a.path().is_ident("test"));
            self.body(
                &f.sig,
                &f.block,
                test,
                digest(&f.to_token_stream().to_string()),
            );
            if test {
                *node = syn::Item::Verbatim(Default::default());
            } else {
                f.block.stmts.clear();
            }
        } else {
            visit_mut::visit_item_mut(self, node);
        }
    }

    fn visit_impl_item_fn_mut(&mut self, f: &mut syn::ImplItemFn) {
        self.body(
            &f.sig,
            &f.block,
            false,
            digest(&f.to_token_stream().to_string()),
        );
        f.block.stmts.clear();
    }
}

pub fn position_sensitive(tokens: &str) -> bool {
    // A location can be program data. Keep these files byte-sensitive.
    [
        "line !",
        "column !",
        "include !",
        "include_str !",
        "include_bytes !",
    ]
    .iter()
    .any(|s| tokens.contains(s))
}

fn syntax(bytes: &[u8], coverage: bool) -> Option<(String, String, Vec<Body>)> {
    let text = std::str::from_utf8(bytes).ok()?;
    let tokens = text.parse::<proc_macro2::TokenStream>().ok()?.to_string();
    if position_sensitive(&tokens) {
        return None;
    }
    let tree = digest(&tokens);
    if !coverage {
        return Some((tree.clone(), tree, vec![]));
    }
    let mut file = syn::parse_file(text).ok()?;
    let mut parts = Extract::default();
    parts.visit_file_mut(&mut file);
    Some((tree, digest(&file.to_token_stream().to_string()), parts.0))
}

pub fn workspace_files() -> Result<BTreeSet<String>> {
    let tracked = read(Command::new("git").args(["ls-files", "--cached", "-z", "--", "."]))?;
    let mut paths: BTreeSet<_> = tracked.split_terminator('\0').map(str::to_owned).collect();
    paths.extend(untracked()?);
    paths.insert("Cargo.lock".into());
    Ok(paths)
}

pub fn snapshot(key: &str, coverage: bool) -> Result<Inputs> {
    let tools = digest(&(
        "cargo-mutator-v2",
        key,
        coverage,
        read(Command::new("cargo").args(["mutants", "--version"]))?,
        read(Command::new("rustc").arg("-vV"))?,
    ));
    let mut exact = Vec::new();
    let mut tree = Vec::new();
    let mut global = Vec::new();
    let mut bodies = BTreeMap::new();
    for name in workspace_files()? {
        let path = Path::new(&name);
        ensure!(!path.is_symlink(), "cannot cache symlink: {name}");
        if !path.try_exists()? {
            continue;
        }
        ensure!(path.is_file(), "cannot cache submodule: {name}");
        let bytes = fs::read(path)?;
        let raw = blake3::hash(&bytes).to_hex().to_string();
        exact.push((name.clone(), raw.clone()));
        if name.ends_with(".rs")
            && !name.ends_with("build.rs")
            && let Some((normalized, shared, functions)) = syntax(&bytes, coverage)
        {
            tree.push((name.clone(), normalized));
            global.push((name.clone(), shared));
            bodies.insert(name, functions);
        } else {
            tree.push((name.clone(), raw.clone()));
            global.push((name, raw));
        }
    }
    Ok(Inputs {
        exact: digest(&(&tools, exact)),
        tree: digest(&(&tools, tree)),
        global: digest(&(&tools, global)),
        bodies,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_does_not_hide_token_changes_or_position_sensitive_macros() {
        let tree = |s: &str| syntax(s.as_bytes(), false).unwrap().0;
        assert_eq!(tree("fn f(){1}"), tree("// moved\n\nfn f() { 1 }"));
        assert_ne!(tree("fn f(){1}"), tree("fn f(){2}"));
        assert!(syntax(b"fn f(){line!()}", true).is_none());
        assert!(syntax(b"fn f(){", true).is_none());
    }

    #[test]
    fn nested_tests_and_methods_have_separate_bodies() {
        let first = b"impl A { fn f() { a(); } }\nmod tests { #[test] fn t(){ x(); } }";
        let second = b"impl A { fn f() { a(); } }\nmod tests { #[test] fn t(){ y(); } }";
        let (a, env_a, before) = syntax(first, true).unwrap();
        let (b, env_b, after) = syntax(second, true).unwrap();
        assert_ne!(a, b);
        assert_eq!(env_a, env_b);
        assert_eq!(before.len(), 2);
        assert_eq!(before[0].hash, after[0].hash);
        assert!(before[1].test);
        assert_eq!(before[1].first, 2);
        assert_ne!(before[1].hash, after[1].hash);
    }
}
