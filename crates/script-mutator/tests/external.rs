//! A third-party adapter can be implemented without importing a Rust crate.
use serde_json::Value;
use std::{fs, path::Path, process::Command};

const SCRIPT: &str = r#"
import json, os, sys
req = json.load(sys.stdin)
op = req['op']
assert req['protocol'] == 1
with open('.mutator/log', 'a') as log:
    print("prefetch" if req.get("discoveryPending") else op, file=log)
mode = os.environ.get('TEST_MODE')
out = dict(protocol=1, op=op)
if op == 'describe':
    out.update(name='toy', extension='.toy', globalPaths=['tests/', 'config'])
    if mode == 'prefetch': out.update(baselineBeforeDiscovery=True, prefetchDiscovery=True)
elif op == 'fingerprint':
    out.update(stamp=os.environ.get('TEST_VERSION', 'v1'))
elif op == 'baseline':
    out.update(passed=mode != 'broken')
elif op == 'discover':
    out['records'] = [dict(id=str(i),file='main.toy',line=i,end=i,scope=[i,i],operator='replace') for i in (1,3)]
    out['records'][0]['coveredBy'] = ['test_a']
    if mode == 'duplicate-site': out['records'] *= 2
    if mode == 'bad-path': out['records'][0]['file'] = '../main.toy'
elif op == 'execute':
    assert len(req['inventory']) == 2 and req['jobs'] == 2
    rows = [dict(s, outcome='CaughtMutant' if s['id']=='1' else 'MissedMutant')
            for s in reversed(req['inventory']) if s['id'] in req['ids']]
    if mode == 'missing': rows.pop()
    if mode == 'extra': rows.append(dict(rows[0], id='other'))
    if mode == 'duplicate': rows.append(rows[0])
    if mode == 'stale': rows[0]['line'] += 1
    if mode == 'version': out['protocol'] = 2
    if mode == 'op': out['op'] = 'discover'
    if mode == 'exit': sys.exit(3)
    if mode == 'changed': open('config', 'a').write('changed')
    out['records'] = rows
else:
    raise AssertionError(op)
json.dump(out, sys.stdout)
"#;

fn fixture() -> tempfile::TempDir {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir(root.join(".mutator")).unwrap();
    fs::create_dir(root.join("tests")).unwrap();
    fs::write(root.join("main.toy"), "a\n\nb\n").unwrap();
    fs::write(root.join("tests/input"), "original\n").unwrap();
    fs::write(root.join("adapter.py"), SCRIPT).unwrap();
    for args in [
        &["init", "-q"][..],
        &["add", "."],
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--no-gpg-sign",
            "-qm",
            "initial",
        ],
    ] {
        assert!(
            Command::new("git")
                .current_dir(root)
                .args(args)
                .status()
                .unwrap()
                .success()
        );
    }
    fs::write(root.join("main.toy"), "changed\n\nb\n").unwrap();
    temp
}

fn run(root: &Path, flags: &[&str], mode: &str, code: i32) -> Value {
    let out = Command::new(env!("CARGO_BIN_EXE_mutator-exec"))
        .current_dir(root)
        .args(["--cache-key", "demo", "--json"])
        .args(flags)
        .args(["--", "python3", "adapter.py"])
        .env("TEST_MODE", mode)
        .env("TEST_VERSION", if mode == "updated" { "v2" } else { "v1" })
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(code), "{mode}: {out:?}");
    if code == 0 || code == 2 {
        serde_json::from_slice(&out.stdout).unwrap()
    } else {
        assert!(out.stdout.is_empty());
        Value::Null
    }
}

#[test]
fn honors_language_policy_and_reuses_only_matching_inputs() {
    let temp = fixture();
    let root = temp.path();
    let log = root.join(".mutator/log");
    let preview = run(root, &["--list"], "", 0);
    assert_eq!(preview["selected"], 1);
    assert_eq!(preview["mutants"][0]["coveredBy"][0], "test_a");
    assert_eq!(
        fs::read_to_string(&log).unwrap(),
        "describe\nfingerprint\ndiscover\n"
    );
    assert_eq!(run(root, &[], "", 0)["run"], 1);
    let all = run(root, &["--all"], "", 2);
    assert_eq!(all["reused"], 1);
    assert_eq!(all["mutants"][0]["coveredBy"][0], "test_a");
    assert_eq!(all["run"], 1);
    fs::write(&log, "").unwrap();
    assert_eq!(run(root, &["--all"], "", 2)["reused"], 2);
    assert_eq!(fs::read_to_string(&log).unwrap(), "describe\nfingerprint\n");
    assert_eq!(run(root, &["--all"], "updated", 2)["run"], 2);
    fs::write(root.join("tests/input"), "changed\n").unwrap();
    let changed = run(root, &[], "updated", 2);
    assert_eq!(changed["run"], 2);
    assert_eq!(changed["mutants"][0]["outcome"], "CaughtMutant");
    assert_eq!(changed["mutants"][1]["outcome"], "MissedMutant");
}

#[test]
fn rejects_invalid_batches_before_saving_any_verdicts() {
    let temp = fixture();
    let root = temp.path();
    run(root, &["--all"], "broken", 4);
    for mode in [
        "duplicate-site",
        "bad-path",
        "missing",
        "extra",
        "duplicate",
        "stale",
        "version",
        "op",
        "exit",
        "changed",
    ] {
        run(root, &["--all"], mode, 1);
        assert!(
            !root.join(".mutator/external-toy-v1.json").exists(),
            "{mode}"
        );
    }
    assert_eq!(run(root, &["--all"], "", 2)["run"], 2);
}

#[test]
fn external_inputs_are_independent_of_other_runners_cache_rules() {
    let temp = fixture();
    let root = temp.path();
    let input = root.join("tests/.pytest_cache/fixture");
    fs::create_dir(input.parent().unwrap()).unwrap();
    fs::write(&input, "one").unwrap();
    assert!(
        Command::new("git")
            .current_dir(root)
            .args(["add", "-f", "tests/.pytest_cache/fixture"])
            .status()
            .unwrap()
            .success()
    );
    assert_eq!(run(root, &["--all"], "", 2)["run"], 2);
    fs::write(input, "two").unwrap();
    assert_eq!(run(root, &["--all"], "", 2)["run"], 2);
}

#[test]
fn prefetch_only_when_the_baseline_needs_a_fresh_inventory() {
    let temp = fixture();
    let root = temp.path();
    let log = root.join(".mutator/log");
    assert_eq!(run(root, &[], "prefetch", 0)["run"], 1);
    assert_eq!(
        fs::read_to_string(&log).unwrap(),
        "describe\nfingerprint\nprefetch\ndiscover\nexecute\nfingerprint\n"
    );
    fs::write(&log, "").unwrap();
    assert_eq!(run(root, &["--all"], "prefetch", 2)["reused"], 1);
    assert_eq!(
        fs::read_to_string(log).unwrap(),
        "describe\nfingerprint\nbaseline\nexecute\nfingerprint\n"
    );
}

#[cfg(unix)]
#[test]
fn executable_mode_changes_invalidate_cached_results() {
    use std::os::unix::fs::PermissionsExt;
    let temp = fixture();
    let root = temp.path();
    let path = root.join("tests/input");
    let chmod = |mode| fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
    chmod(0o755);
    assert_eq!(run(root, &["--all"], "", 2)["run"], 2);
    chmod(0o555);
    assert_eq!(run(root, &["--all"], "", 2)["reused"], 2);
    chmod(0o644);
    assert_eq!(run(root, &["--all"], "", 2)["run"], 2);
}
