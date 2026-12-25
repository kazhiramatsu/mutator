"""PIT adapter for one Maven module with the standard Java source layout."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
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


def run_pit(request, directory, *, tests=(), pending=None):
    """Control the CLI execution without changing the project's POM or its CI gates."""
    pom = ET.parse("pom.xml")
    project = pom.getroot()
    ns = project.tag.removesuffix("project")
    if ns:
        ET.register_namespace("", ns[1:-1])

    def child(node, name):
        existing = node.find(ns + name)
        return existing if existing is not None else ET.SubElement(node, ns + name)

    plugins = child(child(project, "build"), "plugins")
    for plugin in plugins.findall(ns + "plugin"):
        if (plugin.findtext(ns + "groupId") == "org.pitest"
                and plugin.findtext(ns + "artifactId") == "pitest-maven"):
            break
    else:
        plugin = ET.SubElement(plugins, ns + "plugin")
        for name, part in zip(("groupId", "artifactId", "version"), GOAL.split(":")):
            child(plugin, name).text = part

    # Execution-level settings take precedence over plugin defaults, including
    # inherited settings. Leave mutator selection and test plugins intact.
    executions = child(plugin, "executions")
    for execution in executions.findall(ns + "execution"):
        if execution.findtext(ns + "id") == "default-cli":
            break
    else:
        execution = ET.SubElement(executions, ns + "execution")
        child(execution, "id").text = "default-cli"
    config = child(execution, "configuration")
    settings = {
        "outputFormats": "XML",
        "reportsDirectory": str(directory),
        "timestampedReports": "false",
        "dryRun": "true" if pending is None else "false",
        "withHistory": "false",
        "failWhenNoMutations": "false",
        "threads": str(request["jobs"]),
        # The host determines the exit status from the selected batch.
        "mutationThreshold": "0",
        "coverageThreshold": "0",
        "testStrengthThreshold": "0",
        "maxSurviving": "-1",
    }
    for name, value in settings.items():
        setting = child(config, name)
        setting.clear()
        setting.set("combine.self", "override")
        setting.text = value

    # Keep basedir, parent resolution and project-relative paths unchanged.
    with tempfile.NamedTemporaryFile(dir=".", suffix=".xml", delete=False) as tmp:
        path = Path(tmp.name)
    try:
        pom.write(path, encoding="utf-8", xml_declaration=True)
        selection = filters(request["inventory"], pending) if pending is not None else ()
        return maven("-f", str(path), *tests, GOAL, *selection)
    finally:
        path.unlink(missing_ok=True)


def baseline(request):
    tests = ["test", "-DfailIfNoTests=true"]
    if not request.get("discoveryPending"):
        return maven(*tests).returncode == 0

    # Run Surefire and PIT's dry run in the same JVM. A partial cache hit
    # only needs Surefire because the host already has the inventory.
    directory = Path(request["workDir"], "inventory")
    result = run_pit(request, directory, tests=tests)
    if result.returncode:
        # Distinguish a failing original suite (exit 4) from a PIT failure.
        # A retry can only classify the error, never authorize execution.
        if maven(*tests).returncode:
            return False
        result.check_returncode()
    if not (directory / "mutations.xml").is_file():
        raise ValueError("PIT did not produce an inventory")
    return True


def collect(request):
    # The baseline already compiled the project and all its tests.
    if request["op"] == "discover":
        directory = Path(request["workDir"], "inventory")
        report = directory / "mutations.xml"
        if not report.is_file():  # Hosts without discovery prefetch.
            run_pit(request, directory).check_returncode()
        return read_report(report, None)

    pending = set(request["ids"])
    with tempfile.TemporaryDirectory(dir=request["workDir"]) as directory:
        run_pit(request, directory, pending=pending).check_returncode()
        return read_report(Path(directory, "mutations.xml"), pending)


def fingerprint():
    stamp = hashlib.sha256(Path(__file__).read_bytes())
    # Standard Maven distributions ship their version in maven-core. Check
    # the actual launcher, JDK and core instead of starting a JVM on every hit.
    launcher = shutil.which("mvn")
    if not launcher:
        raise FileNotFoundError("mvn is required for PIT")
    mvn = Path(launcher).resolve()
    home = mvn.parent.parent
    java_home = os.environ.get("JAVA_HOME")
    cores = [
        *home.glob("lib/maven-core-*.jar"),
        *home.glob("maven/lib/maven-core-*.jar"),
    ]
    rc = (
        Path("/etc/mavenrc"),
        Path("/usr/local/etc/mavenrc"),
        Path.home() / ".mavenrc",
    )
    jdk = Path(java_home).resolve() if java_home else None
    if (
        os.name != "posix"
        or not jdk
        or not (jdk / "release").is_file()
        or not os.access(jdk / "bin/java", os.X_OK)
        or len(cores) != 1
        or os.environ.get("JAVACMD")
        or any(p.exists() for p in rc)
    ):
        stamp.update(subprocess.check_output(["mvn", "--version"]))
        return stamp.hexdigest()

    for path in (mvn, cores[0], jdk / "release", jdk / "bin/java"):
        stamp.update(os.fsencode(path))
        stamp.update(path.read_bytes())
    keys = (
        "JAVA_TOOL_OPTIONS",
        "JDK_JAVA_OPTIONS",
        "_JAVA_OPTIONS",
        "MAVEN_HOME",
        "M2_HOME",
        "MAVEN_OPTS",
        "MAVEN_ARGS",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TZ",
    )
    stamp.update(
        json.dumps(
            [os.uname(), time.tzname, [os.environ.get(k) for k in keys]]
        ).encode()
    )
    return stamp.hexdigest()


def handle(request):
    if request["protocol"] != 1:
        raise ValueError("unsupported adapter protocol")
    op = request["op"]
    if op == "describe":
        return {
            "name": "pitest",
            "extension": ".java",
            "baselineBeforeDiscovery": True,
            "prefetchDiscovery": True,
            "globalPaths": ["pom.xml", ".mvn/", "src/test/", "src/main/resources/"],
        }
    if op == "fingerprint":
        return {"stamp": fingerprint()}
    if op == "baseline":
        return {"passed": baseline(request)}
    if op in ("discover", "execute"):
        return {"records": collect(request)}
    raise ValueError(f"unknown operation {op}")


if __name__ == "__main__":
    request = json.load(sys.stdin)
    json.dump({"protocol": 1, "op": request["op"], **handle(request)}, sys.stdout)
