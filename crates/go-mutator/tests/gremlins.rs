//! Exercise an installed gremlins binary, including mutation families that
//! the built-in runner doesn't generate.
use serde_json::Value;
use std::{collections::BTreeMap, fs, path::Path, process::Command};

fn run(root: &Path, args: &[&str], code: i32) -> Value {
    let out = Command::new(env!("CARGO_BIN_EXE_go-mutator"))
        .current_dir(root)
        .env("GOWORK", "off")
        .env("GOPROXY", "off")
        .args(["--runner", "gremlins", "--json", "-j", "2"])
        .args(args)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(code), "{args:?} {out:?}");
    if code == 4 {
        return Value::Null;
    }
    serde_json::from_slice(&out.stdout).unwrap()
}

fn git(root: &Path, args: &[&str]) {
    assert!(
        Command::new("git")
            .current_dir(root)
            .args(args)
            .status()
            .unwrap()
            .success()
    );
}

#[test]
fn confirm_initialization_failure_without_inventing_a_killer() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("go.mod"),
        "module example.org/startup\n\ngo 1.25\n",
    )
    .unwrap();
    fs::write(
        root.join("init.go"),
        r#"package startup
var x = 1
func init() {
    if x == 0 { panic("invalid x") }
}
"#,
    )
    .unwrap();
    fs::write(
        root.join("init_test.go"),
        "package startup\nimport \"testing\"\nfunc TestReady(t *testing.T) {}\n",
    )
    .unwrap();
    let report = run(root, &["--all", "--switch"], 0);
    assert_eq!(report["selected"], 1);
    assert_eq!(report["gremlins"]["batches"], 2);
    assert_eq!(report["gremlins"]["rechecked"], 1);
    let row = &report["mutants"][0];
    assert_eq!(row["outcome"], "CaughtMutant");
    assert!(row.get("killedBy").is_none());
}

#[test]
fn select_by_function_batch_exact_ids_and_reuse_partial_results() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    git(root, &["init", "-q"]);
    fs::write(
        root.join("go.mod"),
        "module demo.local/gremlins\n\ngo 1.25\n",
    )
    .unwrap();
    for name in ["lib", "check"] {
        fs::create_dir(root.join(name)).unwrap();
    }
    let file = root.join("lib/value.go");
    let before = r#"package lib
type V struct{}
func (v *V) Add(n int) int {
    x := n

    x++
    x += n
    return x
}
func Other(x int) int { return x + 1 }
func Ignored(x int) int { return x + 1 } //nomutant:all
"#;
    fs::write(&file, before).unwrap();
    let test = root.join("check/check_test.go");
    fs::write(
        &test,
        r#"package check
import (
    "testing"
    "demo.local/gremlins/lib"
)
func TestAdd(t *testing.T) {
    if new(lib.V).Add(1) != 3 { t.Fatal() }
}
"#,
    )
    .unwrap();
    git(root, &["add", "."]);
    git(
        root,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--no-gpg-sign",
            "-qm",
            "base",
        ],
    );
    let edited = before.replace("x := n", "x := int(n)");
    fs::write(&file, &edited).unwrap();
    let preview = run(root, &["--list"], 0);
    assert_eq!(preview["selected"], 3);
    assert_eq!(preview["total"], 4);
    assert_eq!(run(root, &["--scope", "node", "--list"], 0)["selected"], 0);
    let flags = ["--cache-key", "local", "--switch", "--test-selection"];
    let first = run(root, &flags, 0);
    assert_eq!(first["run"], 3);
    assert_eq!(first["gremlins"]["batches"], 1);
    assert_eq!(first["gremlins"]["schemata"], true);
    for row in first["mutants"].as_array().unwrap() {
        assert!(
            row["id"]
                .as_str()
                .unwrap()
                .starts_with("lib/value.go:V.Add:")
        );
        assert_eq!(row["killedBy"][0], "demo.local/gremlins/check::TestAdd");
    }
    let all = [&flags[..], &["--all"]].concat();
    let partial = run(root, &all, 2);
    assert_eq!(partial["run"], 1);
    assert_eq!(partial["reused"], 3);
    assert_eq!(partial["gremlins"]["rechecked"], 1);
    assert_eq!(partial["missed"], 1);
    let warm = run(root, &all, 2);
    assert_eq!(warm["run"], 0);
    assert_eq!(warm["reused"], 4);
    assert_eq!(warm["gremlins"]["batches"], 0);
    let changed = run(
        root,
        &["--all", "--list", "--cache-key", "local", "--switch"],
        0,
    );
    assert_eq!(
        changed["reused"], 0,
        "test selection must affect cache identity"
    );
    assert_eq!(fs::read_to_string(file).unwrap(), edited);

    // Compare against Gremlins running its full, unfiltered package suites.
    let expected: BTreeMap<_, _> = warm["mutants"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| (m["id"].as_str().unwrap(), m["outcome"].as_str().unwrap()))
        .collect();
    let native = Command::new("gremlins")
        .current_dir(root)
        .env("GOWORK", "off")
        .env("GOPROXY", "off")
        .args([
            "unleash",
            "--test-selection=false",
            "--cross-package",
            "--output=-",
            "--mutant",
        ])
        .arg(expected.keys().copied().collect::<Vec<_>>().join(","))
        .output()
        .unwrap();
    assert_eq!(native.status.code(), Some(13), "{native:?}");
    let report: Value = serde_json::from_slice(&native.stdout).unwrap();
    assert_eq!(report["mutants_total"], 4);
    for row in report["files"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|f| f["mutations"].as_array().unwrap())
    {
        let outcome = match row["status"].as_str().unwrap() {
            "KILLED" => "CaughtMutant",
            "LIVED" => "MissedMutant",
            s => panic!("{s}"),
        };
        assert_eq!(expected[row["id"].as_str().unwrap()], outcome);
    }
    fs::write(
        test,
        "package check\nimport \"testing\"\nfunc TestBroken(t *testing.T){t.Fatal()}\n",
    )
    .unwrap();
    run(root, &["--list", "--all"], 0);
    run(root, &all, 4);
}
