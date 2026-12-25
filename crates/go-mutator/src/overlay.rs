//! Go's overlay maps module paths to ephemeral files. No restore step.
use crate::inventory::Inventory;
use anyhow::{Result, ensure};
use mutator_runner::Candidate;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

pub struct Overlay {
    dir: tempfile::TempDir,
    files: BTreeMap<PathBuf, PathBuf>,
}

impl Overlay {
    pub fn new() -> Result<Self> {
        Ok(Self {
            dir: tempfile::tempdir()?,
            files: BTreeMap::new(),
        })
    }

    fn add(&mut self, path: &Path, text: &str) -> Result<()> {
        let file = self
            .dir
            .path()
            .join(format!("source{}.go", self.files.len()));
        fs::write(&file, text)?;
        self.files.insert(std::path::absolute(path)?, file);
        Ok(())
    }

    pub fn manifest(&self) -> Result<PathBuf> {
        let path = self.dir.path().join("overlay.json");
        fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({"Replace":self.files}))?,
        )?;
        Ok(path)
    }

    pub fn single(inv: &Inventory, c: &Candidate) -> Result<Self> {
        let mut overlay = Self::new()?;
        let mut source = fs::read_to_string(&c.file)?;
        let e = &inv.edits[&c.name];
        let range = e.offset..e.offset + e.original.len();
        ensure!(
            source.get(range.clone()) == Some(&e.original),
            "Go source changed since discovery: {}",
            c.name
        );
        source.replace_range(range, &c.replacement);
        overlay.add(Path::new(&c.file), &source)?;
        Ok(overlay)
    }

    pub fn switched(inv: &Inventory, pending: &[&Candidate]) -> Result<(Self, BTreeSet<String>)> {
        let mut overlay = Self::new()?;
        let mut ids = BTreeSet::new();
        let mut files = BTreeMap::<&str, Vec<&Candidate>>::new();
        let mut packages = BTreeSet::new();
        for &c in pending {
            files.entry(&c.file).or_default().push(c);
        }
        for (file, sites) in files {
            let mut source = fs::read_to_string(file)?;
            let mut functions = BTreeMap::<(usize, usize), String>::new();
            for c in sites {
                let e = &inv.edits[&c.name];
                let end = e.offset + e.original.len();
                ensure!(
                    source.get(e.offset..end) == Some(&e.original),
                    "stale Go source: {file}"
                );
                let cases = functions.entry((e.first, e.last)).or_default();
                if cases.len() + e.last - e.first > 256 * 1024 {
                    continue;
                }
                // Each arm applies one edit to the original body. Nested
                // expressions never observe another variant's replacement.
                cases.push_str(&format!(
                    "case \"{}\":\n__mutatorHit()\n{}{}{}\n",
                    c.id,
                    &source[e.first..e.offset],
                    c.replacement,
                    &source[end..e.last]
                ));
                ids.insert(c.id.clone());
                packages.insert(&c.package);
            }
            for ((first, last), cases) in functions.into_iter().rev() {
                if cases.is_empty() {
                    continue;
                }
                let body = &source[first..last];
                source.replace_range(
                    first..last,
                    &format!("\nswitch __mutatorActive {{\n{cases}default:\n{body}\n}}\n"),
                );
            }
            overlay.add(Path::new(file), &source)?;
        }
        for name in packages {
            let pkg = &inv.packages[name];
            let path = pkg.dir.join("zz_mutator_switch.go");
            ensure!(!path.try_exists()?, "reserved overlay path already exists");
            overlay.add(
                &path,
                &format!(
                    r#"package {}
import ("os"; "sync")
var __mutatorActive = os.Getenv("GO_MUTATOR_ACTIVE")
var __mutatorOnce sync.Once
func __mutatorHit() {{
    __mutatorOnce.Do(func() {{ println("go-mutator:" + __mutatorActive) }})
}}
"#,
                    pkg.name
                ),
            )?;
        }
        ensure!(!ids.is_empty(), "no switchable functions");
        Ok((overlay, ids))
    }
}
