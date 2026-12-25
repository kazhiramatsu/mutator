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
            || matches!(
                path.rsplit_once('.').map(|(_, ext)| ext),
                Some(
                    "s" | "S"
                        | "sx"
                        | "c"
                        | "cc"
                        | "cpp"
                        | "cxx"
                        | "m"
                        | "h"
                        | "hh"
                        | "hpp"
                        | "hxx"
                        | "f"
                        | "F"
                        | "for"
                        | "f90"
                        | "swig"
                        | "swigcxx"
                        | "syso"
                )
            )
    },
};
