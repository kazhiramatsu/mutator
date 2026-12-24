use anyhow::{Result, ensure};
use mutator_runner::{Candidate, identify, read};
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
    sites: Vec<Site>,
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
    pub fn load() -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let helper = dir.path().join("inventory.go");
        fs::write(&helper, include_str!("inventory.go"))?;
        let text = read(Command::new("go").arg("run").arg(helper))?;
        let mut candidates = Vec::new();
        let mut edits = BTreeMap::new();
        let mut packages = BTreeMap::new();
        for line in text.lines() {
            let mut pkg: Package = serde_json::from_str(line)?;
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
