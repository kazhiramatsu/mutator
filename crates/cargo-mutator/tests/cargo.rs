//! Real cargo-mutants integration. Run with `just cargo-e2e`.
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn command(root: &Path, bin: &str, args: &[&str], expected: i32) -> Output {
    let output = Command::new(bin)
        .args(args)
        .current_dir(root)
        .env("CARGO_NET_OFFLINE", "true")
        .env_remove("CARGO_TARGET_DIR")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(expected), "{args:?}: {output:?}");
    output
}

fn run(root: &Path, args: &[&str], expected: i32) -> Value {
    let mut cli = vec!["mutator", "--json", "--cache-key", "fixture", "-j", "2"];
    cli.extend_from_slice(args);
    let out = command(root, env!("CARGO_BIN_EXE_cargo-mutator"), &cli, expected);
    serde_json::from_slice(&out.stdout).expect("one JSON report on stdout")
}

#[test]
fn usage_error_is_distinct_from_missed_mutants() {
    command(
        Path::new("."),
        env!("CARGO_BIN_EXE_cargo-mutator"),
        &["mutator", "--all", "--since", "HEAD"],
        1,
    );
}

#[test]
fn changed_function_and_project_cache() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let git = |args: &[&str]| command(root, "git", args, 0);
    git(&["init", "-q"]);
    fs::create_dir_all(root.join("demo [1]/src")).unwrap();
    fs::create_dir_all(root.join("demo [1]/tests")).unwrap();
    fs::write(root.join(".gitignore"), "/target/\n").unwrap();
    fs::write(
        root.join("Cargo.toml"),
        "[workspace]\nmembers = [\"demo [[]1[]]\"]\nresolver = \"3\"\n",
    )
    .unwrap();
    fs::write(
        root.join("demo [1]/Cargo.toml"),
        "[package]\nname = \"demo\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .unwrap();
    let source = root.join("demo [1]/src/lib.rs");
    let tests = root.join("demo [1]/tests/check.rs");
    // A replacement also covers the following line. Keep the body one line further away.
    let before = "pub fn plus(x: i32) -> i32 {\n\n    let y = x;\n    y + 1\n}\n\npub fn sub(x: i32) -> i32 {\n    x - 1\n}\n";
    fs::write(&source, before).unwrap();
    fs::write(
        &tests,
        "#[test] fn add() { assert_eq!(demo::plus(2), 3); }\n",
    )
    .unwrap();
    command(root, "cargo", &["generate-lockfile"], 0);
    git(&["add", "."]);
    let commit = |message: &str| {
        git(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--no-gpg-sign",
            "-qam",
            message,
        ])
    };
    commit("base");
    let empty = run(root, &["--list"], 0);
    assert_eq!(empty["selected"], 0);
    fs::write(&source, before.replace("pub fn plus", "pub const fn plus")).unwrap();
    let signature = run(root, &["--list", "--scope", "function"], 0);
    assert_eq!(signature["selected"], 5);
    assert_eq!(run(root, &["--list", "--scope", "node"], 0)["selected"], 0);

    fs::write(&source, before.replace("y + 1", "1 + y")).unwrap();
    let patch = git(&[
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "HEAD",
    ])
    .stdout;
    fs::write(root.join("edit.patch"), patch).unwrap();
    let native = command(
        root,
        "cargo",
        &[
            "mutants",
            "--workspace",
            "--list",
            "--json",
            "--in-diff",
            "edit.patch",
        ],
        0,
    );
    let native: Vec<Value> = serde_json::from_slice(&native.stdout).unwrap();
    let node = run(root, &["--list", "--scope", "node"], 0);
    let names = |rows: &[Value]| {
        rows.iter()
            .map(|m| m["name"].as_str().unwrap().to_owned())
            .collect::<std::collections::BTreeSet<_>>()
    };
    assert_eq!(names(node["mutants"].as_array().unwrap()), names(&native));
    let cold = run(root, &["--since", "HEAD"], 0);
    let count = cold["selected"].as_u64().unwrap();
    assert_eq!(count, 5);
    assert_eq!(cold["total"], 10);
    assert_eq!(cold["run"], count);
    assert!(
        cold["mutants"].as_array().unwrap().iter().all(|m| m["name"]
            .as_str()
            .unwrap()
            .contains("plus")
            && m["outcome"] == "CaughtMutant")
    );
    let warm = run(root, &["--diff", "edit.patch"], 0);
    assert_eq!(warm["reused"], count);
    assert_eq!(warm["run"], 0);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let original = fs::metadata(&source).unwrap().permissions();
        fs::set_permissions(&source, fs::Permissions::from_mode(original.mode() ^ 0o100)).unwrap();
        assert_eq!(run(root, &["--all", "--list"], 0)["reused"], 0);
        fs::set_permissions(&source, original).unwrap();
    }
    for flags in [
        &["--list", "--json"][..],
        &["--list", "--json", "--cache-key", "changed"],
    ] {
        let out = command(root, env!("CARGO_BIN_EXE_cargo-mutator"), flags, 0);
        let fresh: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(fresh["run"], 5);
        assert_eq!(fresh["reused"], 0);
    }
    let complete = run(root, &["--all"], 2);
    assert_eq!(complete["reused"], count);
    assert!(complete["missed"].as_u64().unwrap() > 0);
    let repeat = run(root, &["--all"], 2);
    assert_eq!(repeat["run"], 0);
    assert_eq!(repeat["missed"], complete["missed"]);
    fs::write(&source, format!("\n\n{}", before.replace("y + 1", "1 + y"))).unwrap();
    let moved = run(root, &["--all", "--list"], 0);
    assert_eq!(moved["reused"], 10);
    assert_eq!(moved["missed"], complete["missed"]);

    let edited = before.replace("x - 1", "x - 2");
    fs::write(&source, &edited).unwrap();
    let changed = run(root, &["--list"], 0);
    assert_eq!(changed["run"], 5);
    assert_eq!(changed["reused"], 0);
    commit("change sub");
    assert_eq!(run(root, &["--list"], 0)["selected"], 0);
    assert_eq!(
        run(root, &["--list", "--since", "HEAD~1"], 0)["selected"],
        5
    );
    command(
        root,
        env!("CARGO_BIN_EXE_cargo-mutator"),
        &["--diff", "edit.patch", "--list"],
        5,
    );
    fs::write(
        tests,
        "#[test] fn add() { assert_eq!(demo::plus(2), 9); }\n",
    )
    .unwrap();
    let changed_test = run(root, &["--list"], 0);
    assert_eq!(changed_test["run"], changed_test["total"]);
    assert_eq!(changed_test["reused"], 0);
    assert!(
        changed_test["fullReason"]
            .as_str()
            .unwrap()
            .contains("tests/check.rs")
    );
    command(
        root,
        env!("CARGO_BIN_EXE_cargo-mutator"),
        &["--since", "HEAD"],
        4,
    );
    assert_eq!(fs::read_to_string(&source).unwrap(), edited);

    commit("change test");
    fs::write(
        root.join("demo [1]/tests/new.rs"),
        "#[test] fn added() {}\n",
    )
    .unwrap();
    assert_eq!(run(root, &["--list"], 0)["selected"], 10);
}

#[test]
fn coverage_rechecks_only_affected_functions_and_matches_full() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let git = |args: &[&str]| command(root, "git", args, 0);
    git(&["init", "-q"]);
    fs::create_dir(root.join("src")).unwrap();
    fs::create_dir(root.join("tests")).unwrap();
    fs::write(root.join(".gitignore"), "/target/\n").unwrap();
    fs::write(
        root.join("Cargo.toml"),
        "[package]\nname=\"demo\"\nversion=\"0.1.0\"\nedition=\"2024\"\n",
    )
    .unwrap();
    let source = root.join("src/lib.rs");
    let tests = root.join("tests/check.rs");
    let original = "pub fn plus(x: i32) -> i32 { 1 + x }\n\npub fn sub(x: i32) -> i32 { x - 1 }\n";
    let strong = "#[test] fn add() { assert_eq!(demo::plus(2), 3); }\n#[test] fn subtract() { assert_eq!(demo::sub(7), 6); }\n";
    fs::write(&source, original).unwrap();
    fs::write(&tests, strong).unwrap();
    command(root, "cargo", &["generate-lockfile"], 0);
    git(&["add", "."]);
    git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--no-gpg-sign",
        "-qm",
        "base",
    ]);
    let ids = |report: &Value| {
        report["mutants"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_owned())
            .collect::<std::collections::BTreeSet<_>>()
    };
    let cold = run(root, &["--all", "--coverage"], 0);
    assert_eq!(cold["run"], 10);
    assert_eq!(ids(&cold).len(), 10);
    for row in cold["mutants"].as_array().unwrap() {
        let covered = row["coveredBy"].as_array().unwrap();
        assert_eq!(covered.len(), 1);
        let expected = if row["name"].as_str().unwrap().contains("plus") {
            "::add"
        } else {
            "::subtract"
        };
        assert!(covered[0].as_str().unwrap().ends_with(expected), "{row}");
    }
    fs::write(&source, format!("// shifted\n\n{original}")).unwrap();
    let shifted = run(root, &["--all", "--coverage", "--list"], 0);
    assert_eq!(ids(&shifted), ids(&cold));
    assert_ne!(cold["mutants"][0]["name"], shifted["mutants"][0]["name"]);
    assert_eq!(shifted["reused"], 10);
    fs::write(&tests, strong.replace("plus(2), 3", "plus(0), 1")).unwrap();
    let pending = run(root, &["--coverage", "--list"], 0);
    assert_eq!(pending["coveragePending"], true);
    assert_eq!(pending["reused"], 0);
    let weak = run(root, &["--coverage"], 2);
    assert_eq!(weak["run"], 5);
    assert_eq!(weak["reused"], 5);
    assert_eq!(weak["missed"], 2);
    for row in weak["mutants"].as_array().unwrap() {
        assert_eq!(
            row["decision"] == "run",
            row["name"].as_str().unwrap().contains("plus")
        );
    }
    let full = command(
        root,
        env!("CARGO_BIN_EXE_cargo-mutator"),
        &["--all", "--json", "-j", "2"],
        2,
    );
    let reference: Value = serde_json::from_slice(&full.stdout).unwrap();
    let outcomes = |report: &Value| {
        report["mutants"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| (m["name"].as_str().unwrap().to_owned(), m["outcome"].clone()))
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    assert_eq!(outcomes(&weak), outcomes(&reference));
    let repeat = run(root, &["--all", "--coverage"], 2);
    assert_eq!(repeat["run"], 0);
    assert_eq!(outcomes(&repeat), outcomes(&reference));
    fs::write(&tests, strong).unwrap();
    let restored = run(root, &["--coverage"], 0);
    assert_eq!(restored["run"], 5);
    assert_eq!(restored["missed"], 0);
    fs::write(&source, original.replace("1 + x", "x + 1")).unwrap();
    let edited = run(root, &["--all", "--coverage"], 0);
    assert_eq!(edited["run"], 5);
    assert_eq!(edited["reused"], 5);
    fs::write(&tests, strong.lines().nth(1).unwrap()).unwrap();
    let removed = run(root, &["--coverage"], 2);
    assert_eq!(removed["run"], 5);
    assert_eq!(removed["missed"], 5);
    assert_eq!(removed["reused"], 5);
    fs::write(&tests, strong).unwrap();
    let added = run(root, &["--coverage", "--all"], 0);
    assert_eq!(added["run"], 5);
    assert_eq!(added["missed"], 0);
    fs::write(&tests, strong.replace("plus(2), 3", "plus(2), 9")).unwrap();
    command(
        root,
        env!("CARGO_BIN_EXE_cargo-mutator"),
        &["--coverage", "--all", "--cache-key", "fixture"],
        4,
    );
    fs::write(&tests, strong).unwrap();
    assert_eq!(
        run(root, &["--all", "--coverage", "--list"], 0)["reused"],
        10
    );
}

#[test]
fn nextest_attributes_failures_and_rechecks_survivors() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    command(root, "git", &["init", "-q"], 0);
    for dir in ["src", "tests"] {
        fs::create_dir(root.join(dir)).unwrap();
    }
    fs::write(root.join(".gitignore"), "/target/\n").unwrap();
    fs::write(
        root.join("Cargo.toml"),
        "[package]\nname=\"demo\"\nversion=\"0.1.0\"\nedition=\"2024\"\n",
    )
    .unwrap();
    fs::write(
        root.join("src/lib.rs"),
        "pub fn allowed(x: bool) -> bool { x }\n",
    )
    .unwrap();
    let a = root.join("tests/first.rs");
    let b = root.join("tests/second.rs");
    let first = "#[test] fn probe() { assert!(demo::allowed(true)); }\n";
    let second =
        "#[test] fn probe() { assert!(!demo::allowed(false)); }\n#[test] fn unrelated() {}\n";
    fs::write(&a, first).unwrap();
    fs::write(&b, second).unwrap();
    command(root, "cargo", &["generate-lockfile"], 0);
    let args = &["--all", "--nextest"];
    let cold = run(root, args, 0);
    assert_eq!(cold["run"], 2);
    let first_id = "tests/first.rs::first::probe";
    let second_id = "tests/second.rs::second::probe";
    for row in cold["mutants"].as_array().unwrap() {
        let killer = if row["name"].as_str().unwrap().ends_with("false") {
            first_id
        } else {
            second_id
        };
        assert_eq!(row["killedBy"], serde_json::json!([killer]), "{row}");
        assert_eq!(
            row["nextestFilters"],
            serde_json::json!([[first_id, second_id]])
        );
    }
    let cached = run(root, args, 0);
    assert_eq!(cached["run"], 0);
    assert_eq!(
        cached["mutants"][0]["killedBy"],
        cold["mutants"][0]["killedBy"]
    );

    // Move the assertion. The former killer still covers the function.
    fs::write(&a, "#[test] fn probe() { let _ = demo::allowed(true); }\n").unwrap();
    fs::write(
        &b,
        second.replace("assert!(!", "assert!(demo::allowed(true)); assert!(!"),
    )
    .unwrap();
    let moved = run(root, args, 0);
    let find_false = |report: &Value| {
        report["mutants"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"].as_str().unwrap().ends_with("false"))
            .unwrap()
            .clone()
    };
    assert_eq!(
        find_false(&moved)["nextestFilters"],
        serde_json::json!([[first_id], [second_id]])
    );
    assert_eq!(
        find_false(&moved)["killedBy"],
        serde_json::json!([second_id])
    );

    fs::write(&b, second).unwrap();
    let weak = run(root, args, 2);
    assert_eq!(weak["missed"], 1);
    assert!(find_false(&weak).get("killedBy").is_none());
    assert_eq!(
        find_false(&weak)["nextestFilters"],
        serde_json::json!([[second_id], [first_id]])
    );
    let full = command(
        root,
        env!("CARGO_BIN_EXE_cargo-mutator"),
        &["--all", "--json", "-j", "2"],
        2,
    );
    let reference: Value = serde_json::from_slice(&full.stdout).unwrap();
    assert_eq!(
        find_false(&weak)["outcome"],
        find_false(&reference)["outcome"]
    );
    assert_eq!(run(root, args, 2)["run"], 0);

    // Only the doctest can catch this mutant. It has no nextest identity.
    fs::write(
        root.join("src/lib.rs"),
        "/// ```\n/// assert!(demo::allowed(true));\n/// ```\npub fn allowed(x: bool) -> bool { x }\n",
    ).unwrap();
    let documented = run(root, args, 0);
    let caught = find_false(&documented);
    assert_eq!(caught["outcome"], "CaughtMutant");
    assert!(caught.get("killedBy").is_none());
    assert_eq!(
        caught["nextestFilters"],
        serde_json::json!([[first_id, second_id]])
    );
    let switched = run(root, &["--all", "--switch", "--nextest"], 0);
    assert_eq!(switched["switching"]["confirmed"], 1);
    assert_eq!(switched["switching"]["fallback"], 1);
    assert_eq!(find_false(&switched), caught);
}

#[test]
fn switching_matches_native_and_rechecks_survivors() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    command(root, "git", &["init", "-q"], 0);
    fs::create_dir(root.join("src")).unwrap();
    fs::create_dir(root.join("tests")).unwrap();
    fs::write(root.join(".gitignore"), "/target/\n").unwrap();
    fs::write(
        root.join("Cargo.toml"),
        "[package]\nname = \"demo\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .unwrap();
    let source = "pub fn plus(x: i32) -> i32 {\n    let 月 = x;\n    月 + 1\n}\npub fn allowed(x: bool) -> bool { x }\n";
    fs::write(root.join("src/lib.rs"), source).unwrap();
    fs::write(root.join("tests/check.rs"), "#[test] fn add() { assert_eq!(demo::plus(2), 3); }\n#[test] fn check() { assert!(demo::allowed(true)); }\n").unwrap();
    command(root, "cargo", &["generate-lockfile"], 0);
    let args = &["--all", "--switch"];
    let preview = run(root, &["--all", "--switch", "--list"], 0);
    assert_eq!(preview["selected"], 7);
    assert_eq!(preview["switching"]["builds"], 0);
    let native = run(root, &["--all"], 2);
    let switched = run(root, args, 2);
    let verdicts = |report: &Value| {
        report["mutants"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| (m["name"].to_string(), m["outcome"].to_string()))
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    assert_eq!(verdicts(&native), verdicts(&switched));
    assert_eq!(
        switched["switching"],
        serde_json::json!({"builds":1,"instrumented":7,"confirmed":6,"fallback":1})
    );
    assert_eq!(switched["missed"], 1);
    let warm = run(root, args, 2);
    assert_eq!(warm["run"], 0);
    assert_eq!(warm["switching"]["builds"], 0);
    assert_eq!(run(root, &["--all", "--list"], 0)["reused"], 7);
    assert_eq!(fs::read_to_string(root.join("src/lib.rs")).unwrap(), source);
    fs::write(
        root.join("tests/check.rs"),
        "#[test] fn broken() { panic!() }",
    )
    .unwrap();
    command(root, env!("CARGO_BIN_EXE_cargo-mutator"), args, 4);
}

// cargo-mutants 27.1.0 includes StructField despite --re. A partial
// confirmation must neither abort nor count the unrelated mutation.
#[test]
fn switching_confirms_exact_subset_with_unrelated_struct_update() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    command(root, "git", &["init", "-q"], 0);
    fs::create_dir(root.join("src")).unwrap();
    fs::write(
        root.join("Cargo.toml"),
        "[package]\nname=\"sample\"\nversion=\"0.1.0\"\nedition=\"2024\"\n",
    )
    .unwrap();
    let source = r#"pub fn allowed(x: bool) -> bool { x }

#[derive(Default)]
pub struct Settings { pub enabled: bool, pub other: bool }
pub fn settings(x: bool) -> Settings {
    Settings { enabled: x, ..Settings::default() }
}
#[test] fn check() { assert!(allowed(true)); }
"#;
    fs::write(root.join("src/lib.rs"), source).unwrap();
    fs::write(root.join("edit.diff"), "--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-pub fn allowed(x: bool) -> bool { !x }\n+pub fn allowed(x: bool) -> bool { x }\n").unwrap();
    command(root, "cargo", &["generate-lockfile"], 0);
    let report = run(root, &["--switch", "--diff", "edit.diff"], 2);
    assert_eq!(report["selected"], 2);
    assert!(report["total"].as_u64().unwrap() > 2);
    assert_eq!(report["switching"]["confirmed"], 1);
    assert_eq!(report["switching"]["fallback"], 1);
    assert_eq!(report["missed"], 1);
}

#[test]
fn failed_switched_build_runs_the_native_suite() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    command(root, "git", &["init", "-q"], 0);
    fs::create_dir(root.join("src")).unwrap();
    fs::write(
        root.join("Cargo.toml"),
        "[package]\nname=\"sample\"\nversion=\"0.1.0\"\nedition=\"2024\"\n",
    )
    .unwrap();
    let source = "#![no_std]\npub fn allowed(x: bool) -> bool { x }\n";
    fs::write(root.join("src/lib.rs"), source).unwrap();
    command(root, "cargo", &["generate-lockfile"], 0);
    let report = run(root, &["--all", "--switch"], 2);
    assert_eq!(
        report["switching"],
        serde_json::json!({"builds":1,"instrumented":2,"confirmed":0,"fallback":2})
    );
    assert_eq!(report["missed"], 2);
    assert_eq!(fs::read_to_string(root.join("src/lib.rs")).unwrap(), source);
}
