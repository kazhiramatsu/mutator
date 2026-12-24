"""Compare incremental results with an unfiltered PIT run in a temporary Git project."""

import json
import os
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

from pitest import GOAL, fingerprint

ADAPTER = Path(__file__).with_name("pitest.py").resolve()
POM = """<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>example</artifactId><version>1</version>
  <properties>
    <maven.compiler.source>17</maven.compiler.source>
    <maven.compiler.target>17</maven.compiler.target>
  </properties>
  <dependencies><dependency>
    <groupId>junit</groupId><artifactId>junit</artifactId>
    <version>4.13.2</version><scope>test</scope>
  </dependency></dependencies>
</project>
"""
SOURCE = """package demo;
public class Calc {
    public int twice(int x) {
        return x * 2;
    }
    public int lost(int x) {
        return x + 1;
    }
}
"""
OTHER = """package demo;
public class Inc {
    public int inc(int x) {
        return x + 1;
    }
}
"""
TEST = """package demo;
public class CalcTest {
    @org.junit.Test public void twice() { org.junit.Assert.assertEquals(4, new Calc().twice(2)); }
    @org.junit.Test public void inc() { org.junit.Assert.assertTrue(new Inc().inc(4) >= 0); }
}
"""


def check_fingerprint(root):
    # The common cache-hit path should neither launch a JVM nor miss a
    # toolchain upgrade in place.
    (root / "bin").mkdir()
    (root / "lib").mkdir()
    mvn = root / "bin/mvn"
    java = root / "bin/java"
    core = root / "lib/maven-core-3.jar"
    release = root / "release"
    for f in (mvn, java, core, release):
        f.write_bytes(b"v1")
    java.chmod(0o755)
    with (
        patch.dict(os.environ, {"JAVA_HOME": str(root), "JAVACMD": ""}),
        patch("shutil.which", return_value=str(mvn)),
        patch("subprocess.check_output", return_value=b"version") as version,
    ):
        original = fingerprint()
        if not version.called:  # mavenrc or a non-POSIX host uses the fallback.
            for f in (mvn, java, core, release):
                f.write_bytes(b"v2")
                assert fingerprint() != original, f
                f.write_bytes(b"v1")
            assert fingerprint() == original
            version.assert_not_called()
        del os.environ["JAVA_HOME"]
        fingerprint()
        version.assert_called_with(["mvn", "--version"])


def check(root, binary):
    def run(code, *args):
        cmd = [
            binary,
            "--json",
            "--cache-key",
            "sample",
            *args,
            "--",
            sys.executable,
            ADAPTER,
        ]
        result = subprocess.run(
            cmd, cwd=root, capture_output=True, text=True, check=False
        )
        if result.returncode != code:
            raise AssertionError(
                f"{cmd}: {result.returncode}\n{result.stderr}\n{result.stdout}"
            )
        if code == 4:
            assert not result.stdout
            return
        return json.loads(result.stdout)

    (root / "pom.xml").write_text(POM)
    (root / ".gitignore").write_text("/target/\n/.mutator/\n")
    src = root / "src/main/java/demo/Calc.java"
    test = root / "src/test/java/demo/CalcTest.java"
    src.parent.mkdir(parents=True)
    test.parent.mkdir(parents=True)
    src.write_text(SOURCE)
    src.with_name("Inc.java").write_text(OTHER)
    test.write_text(TEST)
    for args in [
        ["init", "-q"],
        ["add", "."],
        [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--no-gpg-sign",
            "-qm",
            "initial",
        ],
    ]:
        subprocess.run(["git", *args], cwd=root, check=True)

    src.write_text(SOURCE.replace("x * 2", "2 * x"))
    diff = run(0)
    assert (diff["total"], diff["run"], diff["selected"]) == (6, 2, 2), diff
    assert all("demo.Calc#twice(" in m["id"] for m in diff["mutants"])
    full = run(2, "--all")
    assert (full["reused"], full["run"], full["missed"]) == (2, 4, 4), full
    warm = run(2, "--all")
    assert (warm["reused"], warm["run"]) == (6, 0), warm

    subprocess.run(
        [
            "mvn",
            "-q",
            "-B",
            "-ntp",
            "test-compile",
            GOAL,
            "-DoutputFormats=XML",
            "-DtimestampedReports=false",
            "-DreportsDirectory=target/reference",
        ],
        cwd=root,
        check=True,
    )
    native = {}
    for mutation in ET.parse(root / "target/reference/mutations.xml").getroot():
        value = mutation.findtext
        key = (
            f"{value('mutatedClass')}#{value('mutatedMethod')}{value('methodDescription')}"
            f"@{value('mutator')}:{value('indexes/index')}"
        )
        native[key] = {
            "KILLED": "CaughtMutant",
            "SURVIVED": "MissedMutant",
            "NO_COVERAGE": "MissedMutant",
        }[mutation.attrib["status"]]
    for report in (full, warm):
        assert {m["id"]: m["outcome"] for m in report["mutants"]} == native
    configured = POM.replace("</project>", """  <build><plugins><plugin>
    <groupId>org.pitest</groupId><artifactId>pitest-maven</artifactId><version>1.31.1</version>
    <configuration>
      <outputFormats><param>HTML</param></outputFormats>
      <timestampedReports>true</timestampedReports>
      <reportsDirectory>target/custom-pit</reportsDirectory>
      <mutationThreshold>100</mutationThreshold><maxSurviving>0</maxSurviving>
    </configuration>
  </plugin></plugins></build>
</project>""")
    (root / "pom.xml").write_text(configured)
    gated = run(2, "--all")
    assert (gated["reused"], gated["run"]) == (0, 6), gated
    assert {m["id"]: m["outcome"] for m in gated["mutants"]} == native
    assert (root / "pom.xml").read_text() == configured
    assert not (root / "target/custom-pit").exists()
    test.write_text(TEST.replace("assertEquals(4", "assertEquals(5"))
    run(4)
    print(
        "PIT matched all 6 verdicts. Ran 2 changed, 4 remaining, 0 on replay. Broken suite exited 4."
    )


def build_host():
    output = subprocess.check_output([
        "cargo", "build", "--locked", "-p", "script-mutator", "--bin",
        "mutator-exec", "--message-format=json-render-diagnostics",
    ])
    for line in output.splitlines():
        artifact = json.loads(line)
        if (artifact["reason"] == "compiler-artifact"
                and artifact["target"]["name"] == "mutator-exec"
                and artifact["executable"]):
            return Path(artifact["executable"])
    raise RuntimeError("Cargo did not report a mutator-exec executable")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tools:
        check_fingerprint(Path(tools))
    with tempfile.TemporaryDirectory() as project:
        check(Path(project), Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else build_host())
