"""Compare incremental results with an unfiltered PIT run in a temporary Git project."""

import json
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

from pitest import GOAL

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
    test.write_text(TEST.replace("assertEquals(4", "assertEquals(5"))
    run(4)
    print(
        "PIT matched all 6 verdicts. Ran 2 changed, 4 remaining, 0 on replay. Broken suite exited 4."
    )


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as project:
        check(Path(project), Path(sys.argv[1]).resolve())
