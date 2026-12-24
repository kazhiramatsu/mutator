use anyhow::{Result, ensure};
use mutator_runner::{Candidate, Span, identify, read};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::PathBuf,
    process::Command,
};

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Edit {
    pub original: String,
    pub offset: usize,
    pub first: usize,
    pub last: usize,
}

#[derive(Deserialize)]
struct Site {
    #[serde(flatten)]
    candidate: Candidate,
    #[serde(flatten)]
    edit: Edit,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Package {
    pub dir: PathBuf,
    pub name: String,
    pub import_path: String,
    pub go_files: Option<Vec<String>>,
    pub cgo_files: Option<Vec<String>>,
    pub test_go_files: Option<Vec<String>>,
    #[serde(rename = "XTestGoFiles")]
    pub xtest_go_files: Option<Vec<String>>,
    deps: Option<Vec<String>>,
    #[serde(skip)]
    test_deps: BTreeSet<String>,
    #[serde(default)]
    sites: Vec<Site>,
    pub scopes: Option<BTreeMap<String, Vec<Span>>>,
}

impl Package {
    pub fn sources(&self) -> impl Iterator<Item = &String> {
        self.go_files.iter().chain(&self.cgo_files).flatten()
    }

    pub fn tests(&self) -> impl Iterator<Item = &String> {
        self.test_go_files
            .iter()
            .chain(&self.xtest_go_files)
            .flatten()
    }
}

pub struct Inventory {
    pub candidates: Vec<Candidate>,
    pub edits: BTreeMap<String, Edit>,
    pub packages: BTreeMap<String, Package>,
}

impl Inventory {
    pub fn load(args: &crate::Args) -> Result<Self> {
        let external = args.runner == crate::Runner::Gremlins;
        let text = if external && args.all {
            // No diff ranges to match. Skip compiling the AST helper.
            read(Command::new("go").args(["list", "-json", "./..."]))?
        } else {
            let dir = tempfile::tempdir()?;
            let helper = dir.path().join("inventory.go");
            fs::write(&helper, include_str!("inventory.go"))?;
            let mut cmd = Command::new("go");
            // Keep the random temporary path out of Go's build cache key.
            cmd.args(["run", "-trimpath"]).arg(helper);
            if external {
                cmd.arg("--scopes");
            }
            read(&mut cmd)?
        };
        let root = std::env::current_dir()?;
        let mut candidates = Vec::new();
        let mut edits = BTreeMap::new();
        let mut packages = BTreeMap::new();
        for value in serde_json::Deserializer::from_str(&text).into_iter::<Package>() {
            let mut pkg = value?;
            if pkg.dir.is_absolute() {
                pkg.dir = pkg.dir.strip_prefix(&root)?.to_owned();
                if pkg.dir.as_os_str().is_empty() {
                    pkg.dir = ".".into();
                }
            }
            for site in pkg.sites.drain(..) {
                ensure!(
                    edits
                        .insert(site.candidate.name.clone(), site.edit)
                        .is_none(),
                    "duplicate Go mutation"
                );
                candidates.push(site.candidate);
            }
            packages.insert(pkg.import_path.clone(), pkg);
        }
        ensure!(!packages.is_empty(), "go list ./... found no packages");
        if args.cache_key.is_some() && packages.values().any(|p| p.tests().next().is_some()) {
            // Go resolves the full import graph for both internal and external
            // tests, including paths through packages outside this module.
            #[derive(Deserialize)]
            #[serde(rename_all = "PascalCase")]
            struct Variant {
                for_test: Option<String>,
                deps: Option<Vec<String>>,
            }
            let variants =
                read(Command::new("go").args(["list", "-test", "-json=ForTest,Deps", "./..."]))?;
            for variant in serde_json::Deserializer::from_str(&variants).into_iter::<Variant>() {
                let variant = variant?;
                let Some(name) = variant.for_test else {
                    continue;
                };
                for mut path in variant.deps.into_iter().flatten() {
                    // A dependency recompiled for tests is named "pkg [suite.test]".
                    if let Some(at) = path.find(" [") {
                        path.truncate(at);
                    }
                    if packages.contains_key(&path)
                        && let Some(pkg) = packages.get_mut(&name)
                    {
                        pkg.test_deps.insert(path);
                    }
                }
            }
        }
        identify(&mut candidates)?;
        Ok(Self {
            candidates,
            edits,
            packages,
        })
    }

    pub fn dependencies<'a>(&'a self, pkg: &'a Package, with_tests: bool) -> BTreeSet<&'a String> {
        let mut deps: BTreeSet<_> = std::iter::once(&pkg.import_path)
            .chain(pkg.deps.iter().flatten())
            .filter(|path| self.packages.contains_key(*path))
            .collect();
        if with_tests {
            deps.extend(&pkg.test_deps);
        }
        deps
    }
}
