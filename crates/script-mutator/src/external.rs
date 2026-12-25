//! One versioned JSON exchange per adapter process. Only stdout carries data.
use super::{Args, Batch, Record, Runner, Site};
use anyhow::{Context, Result, ensure};
use clap::Parser;
use mutator_runner::{Language, digest};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    ffi::OsString,
    io::Write,
    num::NonZeroUsize,
    path::Path,
    process::{Command, ExitCode, Stdio},
};

const PROTOCOL: u8 = 1;

#[derive(Parser)]
#[command(version, about = "Run a mutation adapter over stdin/stdout")]
struct Cli {
    #[command(flatten)]
    options: Args,
    /// Executable and its arguments, passed directly without a shell.
    #[arg(last=true,required=true,num_args=1..)]
    command: Vec<OsString>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Op {
    Describe,
    Fingerprint,
    Discover,
    Baseline,
    Execute,
}

#[derive(Deserialize, Serialize)]
struct Frame<T> {
    protocol: u8,
    op: Op,
    #[serde(flatten)]
    payload: T,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Description {
    name: String,
    extension: String,
    global_paths: Vec<String>,
    #[serde(default)]
    baseline_before_discovery: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    prefetch_discovery: bool,
}

#[derive(Deserialize)]
struct Fingerprint {
    stamp: String,
}
#[derive(Deserialize)]
struct Baseline {
    passed: bool,
}
#[derive(Deserialize)]
struct Records {
    records: Vec<Record>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Work<'a> {
    work_dir: &'a Path,
    jobs: NonZeroUsize,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    discovery_pending: bool,
    #[serde(flatten)]
    batch: Option<Batch<'a>>,
}

fn request<T: DeserializeOwned>(
    command: &[OsString],
    op: Op,
    payload: impl Serialize,
) -> Result<T> {
    let mut data = serde_json::to_vec(&Frame {
        protocol: PROTOCOL,
        op,
        payload,
    })?;
    data.push(b'\n');
    let mut child = Command::new(&command[0])
        .args(&command[1..])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .with_context(|| format!("starting {:?} for {op:?}", command[0]))?;
    // Drain stdout concurrently even for an adapter that replies early.
    let mut input = child.stdin.take().context("missing adapter stdin")?;
    let (out, sent) = std::thread::scope(|scope| -> Result<_> {
        let writer = scope.spawn(move || input.write_all(&data));
        let out = child.wait_with_output()?;
        Ok((
            out,
            writer
                .join()
                .map_err(|_| anyhow::anyhow!("adapter stdin failed"))?,
        ))
    })?;
    ensure!(
        out.status.success(),
        "adapter {op:?} failed ({})",
        out.status
    );
    sent?;
    let reply: Frame<T> =
        serde_json::from_slice(&out.stdout).with_context(|| format!("invalid {op:?} response"))?;
    ensure!(
        reply.protocol == PROTOCOL && reply.op == op,
        "unexpected adapter protocol or operation for {op:?}"
    );
    Ok(reply.payload)
}

struct External {
    command: Vec<OsString>,
    desc: Description,
    name: String,
    global: Box<dyn Fn(&str) -> bool>,
    jobs: NonZeroUsize,
}

impl External {
    fn new(command: Vec<OsString>, jobs: NonZeroUsize) -> Result<Self> {
        let desc: Description = request(&command, Op::Describe, ())?;
        ensure!(
            !desc.name.is_empty()
                && desc.name.len() <= 80
                && desc
                    .name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)),
            "invalid adapter name"
        );
        ensure!(
            desc.extension.starts_with('.')
                && desc.extension.len() > 1
                && !desc.extension.contains(['/', '\\']),
            "invalid adapter extension"
        );
        let name = format!("external-{}", desc.name);
        let paths = desc.global_paths.clone();
        let global = Box::new(move |path: &str| {
            paths.iter().any(|p| {
                if p.ends_with('/') {
                    path.starts_with(p)
                } else {
                    path == p
                }
            })
        });
        Ok(Self {
            command,
            desc,
            name,
            global,
            jobs,
        })
    }
}

impl Runner for External {
    fn language(&self) -> Language<'_> {
        Language {
            name: &self.desc.name,
            extension: &self.desc.extension,
            output: ".mutator/",
            extra_inputs: &[],
            global: &self.global,
        }
    }
    fn name(&self) -> &str {
        &self.name
    }
    fn baseline_before_discovery(&self) -> bool {
        self.desc.baseline_before_discovery
    }
    fn version(&self) -> Result<String> {
        let Fingerprint { stamp } = request(&self.command, Op::Fingerprint, ())?;
        ensure!(!stamp.trim().is_empty(), "empty adapter fingerprint");
        Ok(digest(&(PROTOCOL, &self.command, &self.desc, stamp)))
    }
    fn baseline(&self, dir: &Path, discovery_pending: bool) -> Result<bool> {
        let Baseline { passed } = request(
            &self.command,
            Op::Baseline,
            Work {
                work_dir: dir,
                jobs: self.jobs,
                discovery_pending: discovery_pending && self.desc.prefetch_discovery,
                batch: None,
            },
        )?;
        if !passed {
            eprintln!("{}: original tests failed", self.name);
        }
        Ok(passed)
    }
    fn collect(
        &self,
        dir: &Path,
        jobs: NonZeroUsize,
        batch: Option<Batch<'_>>,
    ) -> Result<Vec<Record>> {
        let op = if batch.is_some() {
            Op::Execute
        } else {
            Op::Discover
        };
        let Records { records } = request(
            &self.command,
            op,
            Work {
                work_dir: dir,
                jobs,
                discovery_pending: false,
                batch,
            },
        )?;
        if batch.is_none() {
            validate_sources(&records, &self.desc.extension)?;
        }
        Ok(records)
    }
}

// Stale or non-canonical locations would silently omit candidates from Git selection.
fn validate_sources(records: &[Record], extension: &str) -> Result<()> {
    let root = std::env::current_dir()?.canonicalize()?;
    let mut lengths = std::collections::BTreeMap::new();
    for Record {
        site: Site { file, scope, .. },
        ..
    } in records
    {
        ensure!(
            file.ends_with(extension)
                && !file.contains('\\')
                && file.split('/').all(|c| !matches!(c, "" | "." | "..")),
            "invalid source path: {file}"
        );
        let lines = match lengths.entry(file) {
            std::collections::btree_map::Entry::Occupied(e) => *e.get(),
            std::collections::btree_map::Entry::Vacant(e) => {
                let path = root.join(file);
                ensure!(
                    path.canonicalize()? == path,
                    "source outside workspace or symlinked: {file}"
                );
                *e.insert(std::fs::read_to_string(path)?.lines().count())
            }
        };
        ensure!(scope[1] <= lines, "mutation scope outside {file}");
    }
    Ok(())
}

pub fn external() -> ExitCode {
    super::run("mutator-exec", |cli: Cli| {
        let runner = External::new(cli.command, cli.options.jobs)?;
        super::execute(cli.options, &runner)
    })
}
