#![cfg(any(feature = "python-e2e", feature = "php-e2e"))]

use serde_json::Value;
use std::{collections::BTreeMap, fs, path::Path, process::Command};

fn command(dir: &Path, name: &str, args: &[&str], code: i32) -> Vec<u8> {
    let out = Command::new(name)
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(code), "{name} {args:?} {out:?}");
    out.stdout
}

fn check(
    root: &Path,
    bin: &str,
    source: &str,
    test: &str,
    broken: &str,
) -> BTreeMap<String, String> {
    let git = |args: &[&str]| command(root, "git", args, 0);
    git(&["init", "-q"]);
    git(&["add", "."]);
    git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--no-gpg-sign",
        "-qm",
        "before",
    ]);
    let path = root.join(source);
    let original = fs::read_to_string(&path).unwrap();
    let edited = original
        .replace("= x\n", "= (x)\n")
        .replace("= $x;", "= ($x);");
    assert_ne!(edited, original);
    fs::write(&path, &edited).unwrap();
    let run = |flags: &[&str], code| {
        let args = [&["--json", "--cache-key", "sample", "-j", "2"][..], flags].concat();
        let data = command(root, bin, &args, code);
        if code > 2 {
            return Value::Null;
        }
        serde_json::from_slice(&data).unwrap()
    };
    let list = run(&["--list"], 0);
    let selected = list["selected"].as_u64().unwrap();
    assert!(
        selected >= 2 && selected < list["total"].as_u64().unwrap(),
        "{list}"
    );
    let node = run(&["--list", "--scope", "node"], 0);
    assert!(node["selected"].as_u64().unwrap() < selected);
    let first = run(&[], 0);
    assert_eq!(first["run"], selected);
    assert!(
        first["mutants"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["outcome"] == "CaughtMutant")
    );
    let all = run(&["--all"], 2);
    assert_eq!(all["reused"], selected);
    assert!(all["missed"].as_u64().unwrap() > 0);
    let warm = run(&["--all"], 2);
    assert_eq!(warm["run"], 0);
    assert_eq!(warm["missed"], all["missed"]);
    assert_eq!(warm["total"], warm["reused"]);
    assert_eq!(fs::read_to_string(path).unwrap(), edited);
    let patch = root.join(".mutator/stale.patch");
    fs::write(
        &patch,
        format!("--- a/{source}\n+++ b/{source}\n@@ -1 +1 @@\n-before\n+not on disk\n"),
    )
    .unwrap();
    run(&["--diff", ".mutator/stale.patch"], 5);
    let passing = fs::read(root.join(test)).unwrap();
    fs::write(root.join(test), broken).unwrap();
    // The changed suite invalidates the cached inventory. Even a failing
    // PHPUnit baseline must not take precedence over a stale preview patch.
    run(&["--list", "--diff", ".mutator/stale.patch"], 5);
    run(&[], 4);
    fs::write(root.join(test), passing).unwrap();
    warm["mutants"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            (
                row["id"].as_str().unwrap().to_owned(),
                row["outcome"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

#[cfg(feature = "python-e2e")]
#[test]
fn mutmut_in_a_fresh_output_directory() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    for name in ["src", "tests", "mutants"] {
        fs::create_dir(root.join(name)).unwrap();
    }
    fs::write(root.join("mutants/previous"), "intact").unwrap();
    fs::write(
        root.join("pyproject.toml"),
        r#"[tool.pytest.ini_options]
pythonpath = ["src"]
[tool.mutmut]
source_paths = ["src/"]
"#,
    )
    .unwrap();
    fs::write(
        root.join("src/calc.py"),
        r#"def twice(x):
    n = x

    return n * 2

def inc(x):
    return x + 1

def lost(x):
    return x - 1
"#,
    )
    .unwrap();
    fs::write(
        root.join("tests/test_calc.py"),
        r#"from calc import twice, inc

def test_twice():
    assert twice(3) == 6

def test_inc():
    assert inc(3) > 0
"#,
    )
    .unwrap();
    let results = check(
        root,
        env!("CARGO_BIN_EXE_py-mutator"),
        "src/calc.py",
        "tests/test_calc.py",
        "def test_broken(): assert False\n",
    );
    assert_eq!(fs::read_dir(root.join("mutants")).unwrap().count(), 1);
    command(root, "mutmut", &["run", "--max-children", "2"], 0);
    let report: Value =
        serde_json::from_slice(&fs::read(root.join("mutants/src/calc.py.meta")).unwrap()).unwrap();
    let native = report["exit_code_by_key"].as_object().unwrap();
    assert_eq!(results.len(), native.len());
    for (id, code) in native {
        let expected = match code.as_i64().unwrap() {
            1 => "CaughtMutant",
            0 | 33 => "MissedMutant",
            other => panic!("unexpected mutmut status {other}"),
        };
        assert_eq!(results[id], expected, "{id}");
    }
}

#[cfg(feature = "php-e2e")]
#[test]
fn infection_with_phpunit_coverage() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    for name in ["src", "tests"] {
        fs::create_dir(root.join(name)).unwrap();
    }
    fs::write(root.join(".gitignore"), "vendor/\n").unwrap();
    fs::write(
        root.join("composer.json"),
        r#"{
  "name":"example/project",
  "require-dev":{"phpunit/phpunit":"12.5.50","infection/infection":"0.35.16"},
  "autoload":{"psr-4":{"Demo\\":"src/"}},
  "config":{"allow-plugins":{"infection/extension-installer":true}}
}"#,
    )
    .unwrap();
    command(
        root,
        "composer",
        &[
            "install",
            "--no-interaction",
            "--no-progress",
            "--prefer-dist",
        ],
        0,
    );
    check_callback_scopes(root);
    fs::write(
        root.join("infection.json"),
        r#"{"source":{"directories":["src"]},"mutators":{"@default":true}}"#,
    )
    .unwrap();
    fs::write(
        root.join("phpunit.xml"),
        r#"<phpunit bootstrap="vendor/autoload.php" cacheResult="false">
  <testsuites><testsuite name="unit"><directory>tests</directory></testsuite></testsuites>
  <source><include><directory>src</directory></include></source>
</phpunit>"#,
    )
    .unwrap();
    fs::write(
        root.join("src/Calc.php"),
        r#"<?php
namespace Demo;
final class Calc {
    public function twice(int $x): int {
        $n = $x;

        return $n * 2;
    }
    public function inc(int $x): int {
        return $x + 1;
    }
    public function lost(int $x): int {
        return $x - 1;
    }
}
"#,
    )
    .unwrap();
    fs::write(
        root.join("tests/CalcTest.php"),
        r#"<?php
use PHPUnit\Framework\TestCase;
final class CalcTest extends TestCase {
    public function testTwice(): void { self::assertSame(6, (new Demo\Calc())->twice(3)); }
    public function testInc(): void { self::assertGreaterThan(0, (new Demo\Calc())->inc(3)); }
}
"#,
    )
    .unwrap();
    let results = check(
        root,
        env!("CARGO_BIN_EXE_php-mutator"),
        "src/Calc.php",
        "tests/CalcTest.php",
        r#"<?php
final class CalcTest extends PHPUnit\Framework\TestCase {
    public function testBroken(): void { self::fail(); }
}
"#,
    );
    let out = Command::new("php")
        .current_dir(root)
        .env("XDEBUG_MODE", "coverage")
        .args([
            "vendor/bin/infection",
            "--no-interaction",
            "--threads=2",
            "--with-uncovered",
            "--logger-json=native.json",
            "--log-verbosity=all",
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let native: Value =
        serde_json::from_slice(&fs::read(root.join("native.json")).unwrap()).unwrap();
    assert_eq!(native["stats"]["totalMutantsCount"], results.len());
    for (group, expected) in [
        ("killed", "CaughtMutant"),
        ("escaped", "MissedMutant"),
        ("uncovered", "MissedMutant"),
    ] {
        let rows = native[group].as_array().unwrap();
        assert!(!rows.is_empty(), "{group}");
        for row in rows {
            let id = row["id"].as_str().unwrap();
            assert_eq!(results[id], expected, "{id}");
        }
    }
}

// Infection's default mutators can skip top-level callbacks entirely. Supply
// their source spans directly to the bridge using the real PHP parser.
#[cfg(feature = "php-e2e")]
fn check_callback_scopes(root: &Path) {
    use serde_json::json;
    let php = r#"<?php
$inc = function (int $x) {
    $y = $x + 1;
    return $y * 2;
};
$dec = fn(int $x) =>
    ($x - 1)
    * 2;
"#;
    let path = root.join("callbacks.php");
    fs::write(&path, php).unwrap();
    let site = |line: u32| {
        json!({"id":line.to_string(),"mutator":{
            "mutatorName":"Integer","originalFilePath":path.canonicalize().unwrap(),
            "originalSourceCode":php, "originalStartLine":line
        }})
    };
    let report = json!({
        "stats":{"totalMutantsCount":2, "escapedCount":2, "notCoveredCount":0, "killedCount":0,
            "timeOutCount":0,"syntaxErrorCount":0,"killedByStaticAnalysisCount":0,
            "ignoredCount":0,"skippedCount":0,"errorCount":0},
        "escaped":[site(3),site(7)],"errored":[],"uncovered":[],"killed":[],"timeouted":[],
        "syntaxErrors":[],"killedByStaticAnalysis":[],"ignored":[]
    });
    fs::write(root.join("callbacks.json"), report.to_string()).unwrap();
    command(
        root,
        "php",
        &[
            concat!(env!("CARGO_MANIFEST_DIR"), "/src/infection_bridge.php"),
            "callbacks.json",
            "records.json",
            "discover",
        ],
        0,
    );
    let records: Value =
        serde_json::from_slice(&fs::read(root.join("records.json")).unwrap()).unwrap();
    assert_eq!(records[0]["scope"], json!([2, 5]));
    assert_eq!(records[1]["scope"], json!([6, 8]));
}
