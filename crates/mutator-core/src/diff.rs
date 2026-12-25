//! Git and plain unified diffs. Lines are one-based. Source offsets are UTF-16
//! code units, matching the existing JS/TS instrumenter.
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub old_path: Option<String>,
    pub new_path: Option<String>,
    pub hunks: Vec<DiffHunk>,
    pub binary: bool,
    // Checkout verification metadata stays out of the TS planner wire format.
    #[serde(skip)]
    pub renamed: bool,
    #[serde(skip)]
    pub old_mode: Option<String>,
    #[serde(skip)]
    pub new_mode: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<String>,
    /// Index in lines of a new-side line followed by Git's no-newline marker.
    #[serde(skip)]
    pub unterminated: Option<usize>,
}

impl DiffHunk {
    pub fn first_new_line(&self) -> usize {
        self.new_start
            .saturating_add(usize::from(self.new_lines == 0))
    }

    fn parse(header: &str, lines: &mut std::iter::Peekable<std::str::Lines<'_>>) -> Option<Self> {
        fn side(value: &str) -> Option<(usize, usize)> {
            let (start, count) = value.split_once(',').unwrap_or((value, "1"));
            Some((start.parse().ok()?, count.parse().ok()?))
        }
        let (old, new) = header.strip_prefix("@@ -")?.split_once(" +")?;
        let (old_start, old_lines) = side(old)?;
        let (new_start, new_lines) = side(new.split_once(" @@")?.0)?;
        let mut hunk = Self {
            old_start,
            old_lines,
            new_start,
            new_lines,
            lines: Vec::new(),
            unterminated: None,
        };
        let (mut before, mut after) = (old_lines, new_lines);
        while before != 0 || after != 0 {
            let Some(line) = lines.peek().copied() else {
                break;
            };
            let line = if line.is_empty() { " " } else { line };
            match line.as_bytes()[0] {
                b'\\' => {
                    lines.next();
                    continue;
                }
                b' ' => {
                    before = before.saturating_sub(1);
                    after = after.saturating_sub(1);
                }
                b'-' => before = before.saturating_sub(1),
                b'+' => after = after.saturating_sub(1),
                _ => break,
            }
            hunk.lines.push(line.to_owned());
            lines.next();
            // The marker is outside the counts, even after the last line.
            if lines.next_if(|s| s.starts_with("\\ ")).is_some() && !line.starts_with('-') {
                hunk.unterminated = Some(hunk.lines.len() - 1);
            }
        }
        Some(hunk)
    }
}

// Git quotes path bytes, including UTF-8 encoded with octal escapes.
fn path(s: &str) -> String {
    let Some(body) = s.strip_prefix('"') else {
        return s.to_owned();
    };
    let mut bytes = Vec::new();
    let mut rest = body.as_bytes().iter().copied();
    while let Some(c) = rest.next() {
        if c == b'"' {
            break;
        }
        if c != b'\\' {
            bytes.push(c);
            continue;
        }
        let Some(escaped) = rest.next() else { break };
        bytes.push(match escaped {
            b'a' => 7,
            b'b' => 8,
            b't' => 9,
            b'n' => 10,
            b'v' => 11,
            b'f' => 12,
            b'r' => 13,
            b'0'..=b'7'
                if rest.len() >= 2 && rest.clone().take(2).all(|v| matches!(v, b'0'..=b'7')) =>
            {
                (escaped - b'0') << 6
                    | (rest.next().unwrap() - b'0') << 3
                    | (rest.next().unwrap() - b'0')
            }
            other => other,
        });
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn prefixed(s: &str) -> bool {
    matches!(
        s.as_bytes(),
        [b'a' | b'b' | b'c' | b'i' | b'w' | b'o', b'/', ..]
    )
}

fn header_pair(s: &str) -> Option<(String, String)> {
    if s.starts_with('"') {
        let mut escaped = false;
        for (i, c) in s.char_indices().skip(1) {
            if c == '"' && !escaped {
                return Some((path(&s[..=i]), path(s[i + 1..].trim_start())));
            }
            escaped = c == '\\' && !escaped;
        }
    }
    if let Some((a, _)) = s.split_once(" \"") {
        return Some((a.into(), path(&s[a.len() + 1..])));
    }
    let (left, right) = s.split_once(' ')?;
    if !right.contains(' ') {
        return Some((left.into(), right.into()));
    }
    // Unquoted spaces are ambiguous in a header without --- and +++.
    for (i, _) in s.match_indices(' ') {
        let (a, b) = (&s[..i], &s[i + 1..]);
        if a == b || (prefixed(a) && prefixed(b) && a[2..] == b[2..]) {
            return Some((a.into(), b.into()));
        }
    }
    None
}

#[derive(Default)]
struct Header {
    git: Option<(String, String)>,
    names: Option<(String, String)>,
    rename_from: Option<String>,
    rename_to: Option<String>,
    created: bool,
    deleted: bool,
    file: FileDiff,
}

impl Header {
    fn finish(mut self) -> FileDiff {
        if let (Some(old), Some(new)) = (self.rename_from, self.rename_to) {
            self.file.renamed = true;
            self.file.old_path = Some(old);
            self.file.new_path = Some(new);
        } else if let Some((a, b)) = self.git.as_ref().or(self.names.as_ref()) {
            let strip = [a, b].iter().all(|s| *s == "/dev/null" || prefixed(s));
            let normalize = |name: String| {
                (name != "/dev/null").then(|| {
                    if strip && prefixed(&name) {
                        name[2..].into()
                    } else {
                        name
                    }
                })
            };
            if let Some((old, new)) = self.names.or(self.git) {
                self.file.old_path = normalize(old);
                self.file.new_path = normalize(new);
            }
        }
        if self.created {
            self.file.old_path = None;
        }
        if self.deleted {
            self.file.new_path = None;
        }
        self.file
    }
}

/// Like the TS parser, preserve a truncated hunk for inspection. A runner accepting
/// external patches must also validate counts and new-side contents before use.
pub fn parse_unified_diff(text: &str) -> Vec<FileDiff> {
    let mut files = Vec::new();
    let mut lines = text.lines().peekable();
    let mut current: Option<Header> = None;
    while let Some(line) = lines.next() {
        if let Some(s) = line.strip_prefix("diff --git ") {
            if let Some(h) = current.take() {
                files.push(h.finish());
            }
            current = Some(Header {
                git: header_pair(s),
                ..Header::default()
            });
        } else if let Some(old) = line.strip_prefix("--- ")
            && let Some(new) = lines.peek().and_then(|s| s.strip_prefix("+++ "))
        {
            if current
                .as_ref()
                .is_some_and(|h| h.names.is_some() || !h.file.hunks.is_empty())
            {
                files.push(current.take().unwrap().finish());
            }
            let name = |s: &str| path(s.split('\t').next().unwrap_or_default());
            current.get_or_insert_default().names = Some((name(old), name(new)));
            lines.next();
        } else if let Some(h) = current.as_mut() {
            if let Some(hunk) = DiffHunk::parse(line, &mut lines) {
                h.file.hunks.push(hunk);
            } else if let Some(s) = line.strip_prefix("rename from ") {
                h.rename_from = Some(path(s));
            } else if let Some(s) = line.strip_prefix("rename to ") {
                h.rename_to = Some(path(s));
            } else if let Some(mode) = line.strip_prefix("old mode ") {
                h.file.old_mode = Some(mode.into());
            } else if let Some(mode) = line.strip_prefix("new mode ") {
                h.file.new_mode = Some(mode.into());
            } else if line.starts_with("new file mode ") {
                h.created = true;
            } else if line.starts_with("deleted file mode ") {
                h.deleted = true;
            } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
                h.file.binary = true;
                if let Some((a, b)) = line
                    .strip_prefix("Binary files ")
                    .and_then(|s| s.strip_suffix(" differ"))
                    .and_then(|s| s.rsplit_once(" and "))
                {
                    h.names = Some((path(a), path(b)));
                }
            }
        }
    }
    if let Some(h) = current {
        files.push(h.finish());
    }
    files
}

/// A deletion also touches the surrounding new-side lines. A replacement
/// keeps the deletion pending until the next context line.
pub fn changed_lines(file: &FileDiff) -> Vec<usize> {
    let mut out = BTreeSet::new();
    for h in &file.hunks {
        let mut n = h.first_new_line();
        let mut after_delete = false;
        for line in &h.lines {
            if line.starts_with('-') {
                if n > 1 {
                    out.insert(n - 1);
                }
                after_delete = true;
            } else {
                if after_delete || line.starts_with('+') {
                    out.insert(n);
                }
                if line.starts_with(' ') {
                    after_delete = false;
                }
                n = n.saturating_add(1);
            }
        }
    }
    out.into_iter().collect()
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Range {
    pub start: usize,
    pub end: usize,
}

impl Range {
    /// Half-open spans. A point touches either boundary.
    pub fn intersects(self, other: Self) -> bool {
        if self.start == self.end || other.start == other.end {
            self.start <= other.end && other.start <= self.end
        } else {
            self.start < other.end && other.start < self.end
        }
    }
}

pub fn line_ranges(source: &str, lines: &[usize]) -> Vec<Range> {
    let mut wanted: Vec<_> = lines.to_vec();
    wanted.sort_unstable();
    wanted.dedup();
    let mut offset = 0;
    let mut ranges: Vec<Range> = Vec::new();
    let mut prev = None;
    let mut source_lines = source.split('\n').enumerate().peekable();
    while let Some((i, line)) = source_lines.next() {
        let count = line.encode_utf16().count();
        if wanted.binary_search(&(i + 1)).is_ok() {
            let crlf = line.ends_with('\r') && source_lines.peek().is_some();
            let end = offset + count - usize::from(crlf);
            if prev == Some(i) {
                ranges.last_mut().unwrap().end = end;
            } else {
                ranges.push(Range { start: offset, end });
            }
            prev = Some(i + 1);
        }
        offset += count + 1;
    }
    ranges
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SelectMode {
    Node,
    Scope,
}

pub fn selected(mode: SelectMode, node: Range, scope: Range, changed: &[Range]) -> bool {
    let target = match mode {
        SelectMode::Node => node,
        SelectMode::Scope => scope,
    };
    changed.iter().any(|r| r.intersects(target))
}
