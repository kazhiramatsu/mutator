use mutator_runner::Language;
pub const PYTHON: Language<'static> = Language {
    name: "Python",
    extension: ".py",
    output: ".mutator/",
    extra_inputs: &[],
    global: &|path| global(path, true),
};
pub const PHP: Language<'static> = Language {
    name: "PHP",
    extension: ".php",
    output: ".mutator/",
    extra_inputs: &[],
    global: &|path| global(path, false),
};
fn global(path: &str, python: bool) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    if path
        .split('/')
        .any(|p| matches!(p, "test" | "tests" | "Tests" | "fixtures"))
    {
        return true;
    }
    if python {
        matches!(
            name,
            "conftest.py"
                | "__init__.py"
                | "pyproject.toml"
                | "pytest.ini"
                | "setup.cfg"
                | "setup.py"
                | "tox.ini"
                | "uv.lock"
                | "poetry.lock"
                | "Pipfile.lock"
                | "pdm.lock"
        ) || name.starts_with("requirements")
            || name.starts_with("test_")
            || name.ends_with("_test.py")
    } else {
        matches!(
            name,
            "composer.json"
                | "composer.lock"
                | "bootstrap.php"
                | "phpunit.xml"
                | "phpunit.xml.dist"
                | "infection.json"
                | "infection.json.dist"
                | "infection.dist.json"
        ) || name.ends_with("Test.php")
    }
}
