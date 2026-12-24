"""PIT adapter for one Maven module with the standard Java source layout."""

import hashlib
import json
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

GOAL = "org.pitest:pitest-maven:1.31.1:mutationCoverage"
OUTCOMES = {
    "KILLED": "CaughtMutant",
    "SURVIVED": "MissedMutant",
    "NO_COVERAGE": "MissedMutant",
    "TIMED_OUT": "Timeout",
    "NON_VIABLE": "Unviable",
}


def maven(*args):
    return subprocess.run(
        ["mvn", "-B", "-ntp", "-q", *args], stdout=sys.stderr, check=False
    )


def filters(inventory, pending):
    """PIT filters classes and method names, including all matching overloads."""
    classes, methods, skipped = set(), set(), set()
    for site in inventory:
        cls, _, signature = site["id"].partition("#")
        method = signature.partition("(")[0]
        if site["id"] in pending:
            classes.add(cls)
            methods.add(method)
        else:
            skipped.add((cls, method))
    excluded = {m for c, m in skipped if c in classes} - methods
    yield "-DtargetClasses=" + ",".join(sorted(classes))
    if excluded:
        yield "-DexcludedMethods=" + ",".join(sorted(excluded))


def field(mutation, name):
    value = mutation.findtext(name)
    if not value:
        raise ValueError(f"missing PIT field {name}")
    return value


def read_report(path, pending):
    root = ET.parse(path).getroot()
    if root.tag != "mutations":
        raise ValueError("expected PIT mutations.xml")
    records, bounds = [], {}
    for mutation in root:
        if mutation.tag != "mutation":
            raise ValueError("unexpected PIT entry")

        cls = field(mutation, "mutatedClass")
        signature = field(mutation, "mutatedMethod") + field(
            mutation, "methodDescription"
        )
        operator = field(mutation, "mutator")
        indexes = [str(int(i.text)) for i in mutation.findall("indexes/index")]
        if not indexes:
            raise ValueError("missing bytecode indexes")
        key = f"{cls}#{signature}@{operator}:{','.join(indexes)}"
        line = int(field(mutation, "lineNumber"))
        source = Path(
            "src/main/java", *cls.split(".")[:-1], field(mutation, "sourceFile")
        )
        # The XML has line tables for mutants, not method declarations. The
        # planner falls back to the full inventory for edits outside these spans.
        scope = bounds.setdefault((cls, signature), [line, line])
        scope[0], scope[1] = min(scope[0], line), max(scope[1], line)
        record = {
            "id": key,
            "file": source.as_posix(),
            "line": line,
            "end": line,
            "scope": scope,
            "operator": operator,
        }
        status = mutation.attrib["status"]
        if pending is None:
            if status != "NOT_STARTED":
                raise ValueError(f"unexpected PIT dry-run status {status}")
        else:
            record["outcome"] = OUTCOMES[status]
            if key not in pending:
                continue
        records.append(record)
    return records


def collect(request):
    args = [
        "test-compile",
        GOAL,
        "-DoutputFormats=XML",
        "-DtimestampedReports=false",
        "-DwithHistory=false",
        "-DfailWhenNoMutations=false",
        f"-Dthreads={request['jobs']}",
    ]
    pending = None
    if request["op"] == "discover":
        args.append("-Dpit.dryRun=true")
    else:
        pending = set(request["ids"])
        args.extend(filters(request["inventory"], pending))
    with tempfile.TemporaryDirectory(dir=request["workDir"]) as directory:
        maven(*args, f"-DreportsDirectory={directory}").check_returncode()
        return read_report(Path(directory, "mutations.xml"), pending)


def handle(request):
    if request["protocol"] != 1:
        raise ValueError("unsupported adapter protocol")
    op = request["op"]
    if op == "describe":
        return {
            "name": "pitest",
            "extension": ".java",
            "baselineBeforeDiscovery": True,
            "globalPaths": ["pom.xml", ".mvn/", "src/test/", "src/main/resources/"],
        }
    if op == "fingerprint":
        stamp = hashlib.sha256(Path(__file__).read_bytes())
        stamp.update(subprocess.check_output(["mvn", "--version"]))
        return {"stamp": stamp.hexdigest()}
    if op == "baseline":
        return {"passed": maven("test", "-DfailIfNoTests=true").returncode == 0}
    if op in ("discover", "execute"):
        return {"records": collect(request)}
    raise ValueError(f"unknown operation {op}")


if __name__ == "__main__":
    request = json.load(sys.stdin)
    json.dump({"protocol": 1, "op": request["op"], **handle(request)}, sys.stdout)
