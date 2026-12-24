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
    test_imports: Option<Vec<String>>,
    #[serde(rename = "XTestImports")]
    xtest_imports: Option<Vec<String>>,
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
        identify(&mut candidates)?;
        Ok(Self {
            candidates,
            edits,
            packages,
        })
    }

    // Deps is transitive for the library. Include dependencies imported
    // exclusively by internal and external tests as well.
    pub fn test_deps<'a>(&'a self, pkg: &'a Package) -> BTreeSet<&'a String> {
        let mut deps = BTreeSet::new();
        for name in std::iter::once(&pkg.import_path)
            .chain(pkg.test_imports.iter().chain(&pkg.xtest_imports).flatten())
        {
            if let Some(p) = self.packages.get(name) {
                deps.insert(name);
                deps.extend(
                    p.deps
                        .iter()
                        .flatten()
                        .filter(|d| self.packages.contains_key(*d)),
                );
            }
        }
        deps
    }
}
