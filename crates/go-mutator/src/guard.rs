//! Wrap both go test -exec and directly switched binaries in the same deadline.
use anyhow::{Context, Result};
use command_group::CommandGroup;
use std::{
    io,
    process::Command,
    thread,
    time::{Duration, Instant},
};

pub const FLAG: &str = "--guard-go-test";
pub const DEADLINE: &str = "go-mutator: test binary deadline exceeded";

// Go's quoted.Split recognizes quotes only at the start of a field and
// preserves backslashes. GOFLAGS and the -exec value each use this syntax.
pub fn fields(mut input: &str) -> Result<Vec<&str>> {
    let mut fields = Vec::new();
    let spaces = [' ', '\t', '\r', '\n'];
    loop {
        input = input.trim_start_matches(spaces);
        let Some(first) = input.chars().next() else {
            return Ok(fields);
        };
        let (field, rest) = if matches!(first, '\'' | '"') {
            input[1..]
                .split_once(first)
                .context("unterminated quote in Go flags")?
        } else {
            input.split_at(input.find(spaces).unwrap_or(input.len()))
        };
        fields.push(field);
        input = rest;
    }
}

pub fn wrapper(flags: &str) -> Result<&str> {
    Ok(fields(flags)?
        .into_iter()
        .rev()
        .find_map(|flag| {
            flag.strip_prefix("-exec=")
                .or_else(|| flag.strip_prefix("--exec="))
        })
        .unwrap_or_default())
}

pub fn run() -> Result<u8> {
    let mut args = std::env::args_os().skip(2);
    let seconds = args.next().context("missing deadline")?;
    let limit = Duration::from_secs(seconds.to_str().context("invalid deadline")?.parse()?);
    // Only the guard may inherit the event reader's pipe. Forward both
    // streams in order, so even a detached writer cannot block test2json.
    let (mut read, write) = io::pipe()?;
    let mut group = Command::new(args.next().context("missing test binary")?)
        .args(args)
        .stdout(write.try_clone()?)
        .stderr(write)
        .group_spawn()?;
    let start = Instant::now();
    let output = thread::spawn(move || io::copy(&mut read, &mut io::stdout().lock()));
    loop {
        // Keep the leader unreaped while descendants still hold the pipe.
        if output.is_finished()
            && let Some(status) = group.inner().try_wait()?
        {
            output.join().expect("test output thread panicked")?;
            return Ok(if status.success() { 0 } else { 1 });
        }
        let remaining = limit.saturating_sub(start.elapsed());
        if remaining.is_zero() {
            // The leader may have exited and left only a detached pipe writer.
            // An empty group can no longer be signalled, but this is still a timeout.
            if let Err(error) = group.kill()
                && group.inner().try_wait()?.is_none()
            {
                group
                    .inner()
                    .kill()
                    .with_context(|| format!("stopping test group: {error}"))?;
            }
            group.inner().wait()?;
            eprintln!("\n{DEADLINE}");
            return Ok(1);
        }
        thread::sleep(remaining.min(Duration::from_millis(5)));
    }
}
