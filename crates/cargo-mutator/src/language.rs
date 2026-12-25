use mutator_runner::Language;

pub const LANGUAGE: Language<'static> = Language {
    name: "Rust",
    extension: ".rs",
    output: "target/",
    extra_inputs: &["Cargo.lock"],
    global: &|path| {
        let parts: Vec<_> = path.split('/').collect();
        matches!(
            parts.last().copied(),
            Some(
                "Cargo.toml"
                    | "Cargo.lock"
                    | "build.rs"
                    | "rust-toolchain"
                    | "rust-toolchain.toml"
                    | "tests.rs"
            )
        ) || parts.iter().any(|s| matches!(*s, ".cargo" | "tests"))
            || path.ends_with("_test.rs")
    },
};
