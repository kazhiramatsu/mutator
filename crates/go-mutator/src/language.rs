use mutator_runner::Language;

pub const LANGUAGE: Language<'static> = Language {
    name: "Go",
    extension: ".go",
    output: ".mutator/",
    extra_inputs: &[],
    global: &|path| {
        path.ends_with("_test.go")
            || path.split('/').any(|p| {
                matches!(
                    p,
                    "go.mod" | "go.sum" | "go.work" | "go.work.sum" | "testdata" | "vendor"
                )
            })
            || path.ends_with(".s")
            || path.ends_with(".c")
            || path.ends_with(".h")
    },
};
