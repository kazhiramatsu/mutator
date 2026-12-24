"""Bridge mutmut's version-specific source spans and .meta records to the Rust planner."""

import ast
import json
import multiprocessing
import sys
from importlib.metadata import version
from pathlib import Path


def scopes(path):
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    return [
        (fn.lineno, fn.end_lineno)
        for fn in ast.walk(tree)
        if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef))
    ]


def mutations(directory, path, preview):
    meta = (directory / (str(path) + ".meta")).read_text(encoding="utf-8")
    data = json.loads(meta)
    for name, code in data["exit_code_by_key"].items():
        line, _, end, _ = data["source_span_by_key"][name]
        if preview:
            if code is not None:
                raise RuntimeError("unexpected prior mutmut result in fresh inventory")
            outcome = None
        elif code is None:
            continue
        elif code == 1:
            outcome = "CaughtMutant"
        elif code in (0, 33):  # survived or no associated test
            outcome = "MissedMutant"
        elif code in (36, -24, 24, 152, 255):
            outcome = "Timeout"
        elif code == 37:
            outcome = "Unviable"
        else:
            raise RuntimeError(f"unverified mutmut result for {name}: {code}")
        yield name, line, end, outcome


def collect(api, cfg, request, output, jobs):
    from mutmut.utils.file_utils import walk_mutatable_files

    # Generator workers must inherit the temporary output path, otherwise
    # they could write to the project's normal mutants directory.
    if multiprocessing.get_start_method() != "fork":
        raise RuntimeError("py-mutator requires fork for mutation generation")
    cfg.mutants_dir = output.parent / "mutants"
    cfg.resolved_mutated_source_paths = [
        (cfg.mutants_dir / path).resolve() for path in cfg.source_paths
    ]
    paths = sorted(walk_mutatable_files())
    if not paths:
        raise ValueError("no Python files matched mutmut source_paths")
    ids = json.loads(request.read_text(encoding="utf-8"))
    if ids is None:
        # Materialize once, in parallel. _run can reuse these generated sources,
        # while no previous invocation's test associations or verdicts survive.
        api.create_mutants(jobs)
    else:
        if not ids or any(set(name) & set("*?[") for name in ids):
            raise ValueError("expected exact mutmut IDs")
        api._run(ids, jobs)

    rows = []
    for path in paths:
        ranges = scopes(path)
        items = mutations(cfg.mutants_dir, path, ids is None)
        for name, line, end, outcome in items:
            scope = next(((a, b) for a, b in ranges if a <= line <= end <= b), (line, end))
            rows.append(dict(id=name, file=path.as_posix(), line=line, end=end,
                             scope=scope, operator="mutmut", outcome=outcome))
    output.write_text(json.dumps(rows), encoding="utf-8")


def main(mode, *args):
    if version("mutmut") != "3.10.0":
        raise SystemExit("py-mutator requires mutmut==3.10.0")
    if mode == "version":
        print(sys.executable, sys.version, version("mutmut"), version("pytest"))
        return

    import mutmut.__main__ as api

    cfg = api.config()
    for path in cfg.source_paths + cfg.also_copy:
        if path.is_absolute() or ".." in path.parts or path == Path("."):
            raise ValueError(f"expected a project-relative source or test path: {path}")
    if cfg.mutate_only_covered_lines:
        raise ValueError("py-mutator requires mutate_only_covered_lines=false")
    if mode == "baseline":
        import pytest
        raise SystemExit(pytest.main([
            "-q", "-p", "no:cacheprovider", f"--ignore={cfg.mutants_dir}",
            *cfg.pytest_add_cli_args, *cfg.pytest_add_cli_args_test_selection,
            *cfg.pytest_add_cli_args_clean_run,
        ]))
    request, output, jobs = args
    collect(api, cfg, Path(request), Path(output), int(jobs))


if __name__ == "__main__":
    main(*sys.argv[1:])
