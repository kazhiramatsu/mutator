//! Generate each arm from the untouched body so even overlapping mutations
//! (e.g. replacing a function and a nested operator) stay independent.
use crate::{Candidate, inputs};
use mutator_runner::Position;
use quote::ToTokens;
use std::{collections::BTreeMap, ops::Range};
use syn::{spanned::Spanned, visit_mut::VisitMut};

#[derive(Default)]
struct Bodies(BTreeMap<usize, Range<usize>>);

impl Bodies {
    fn collect(&mut self, sig: &syn::Signature, block: &syn::Block) {
        let syn::ReturnType::Type(_, ty) = &sig.output else {
            return;
        };
        if sig.constness.is_some()
            || sig.asyncness.is_some()
            || sig.abi.is_some()
            || !matches!(sig.safety, syn::Safety::Default)
            || !matches!(
                ty.to_token_stream().to_string().as_str(),
                "bool"
                    | "i8"
                    | "i16"
                    | "i32"
                    | "i64"
                    | "i128"
                    | "isize"
                    | "u8"
                    | "u16"
                    | "u32"
                    | "u64"
                    | "u128"
                    | "usize"
                    | "f32"
                    | "f64"
            )
            || block.stmts.iter().any(|s| matches!(s, syn::Stmt::Item(_)))
        {
            return;
        }
        if let (Some(first), Some(last)) = (block.stmts.first(), block.stmts.last()) {
            self.0.insert(
                block.brace_token.span.close().byte_range().end,
                first.span().byte_range().start..last.span().byte_range().end,
            );
        }
    }
}

impl VisitMut for Bodies {
    fn visit_item_fn_mut(&mut self, f: &mut syn::ItemFn) {
        self.collect(&f.sig, &f.block);
    }
    fn visit_impl_item_fn_mut(&mut self, f: &mut syn::ImplItemFn) {
        self.collect(&f.sig, &f.block);
    }
}

fn supported(c: &Candidate, old: &str, whole: bool) -> bool {
    let replacement = c.replacement.as_str();
    match c.genre.as_str() {
        "FnValue" => {
            whole
                && matches!(
                    replacement,
                    "true" | "false" | "0" | "1" | "-1" | "0.0" | "1.0" | "-1.0"
                )
        }
        "UnaryOperator" => replacement.is_empty() && matches!(old, "!" | "-"),
        "BinaryOperator" => {
            let ops = [
                "+", "-", "*", "/", "%", "&&", "||", "==", "!=", "<", "<=", ">", ">=", "&", "|",
                "^", "<<", ">>",
            ];
            ops.contains(&old) && ops.contains(&replacement)
        }
        _ => false,
    }
}

pub fn rewrite(
    source: &str,
    candidates: &[&Candidate],
    ids: &mut BTreeMap<String, String>,
) -> Option<String> {
    let mut file = syn::parse_file(source).ok()?;
    if file.shebang.is_some()
        || source.starts_with('\u{feff}')
        || inputs::position_sensitive(&file.to_token_stream().to_string())
    {
        return None;
    }
    let mut bodies = Bodies::default();
    bodies.visit_file_mut(&mut file);
    // cargo-mutants reports one-based character columns, syn uses byte offsets.
    let lines: Vec<_> = std::iter::once(0)
        .chain(source.match_indices('\n').map(|(i, _)| i + 1))
        .collect();
    let offset = |pos: &Position| {
        let start = *lines.get(pos.line.checked_sub(1)?)?;
        let line = source[start..].split('\n').next()?;
        let column = line
            .char_indices()
            .map(|(i, _)| i)
            .chain([line.len()])
            .nth(pos.column.checked_sub(1)?)?;
        Some(start + column)
    };
    let mut arms = BTreeMap::<usize, String>::new();
    for &c in candidates {
        let Some(end) = c.function.as_ref().and_then(|f| offset(&f.span.end)) else {
            continue;
        };
        let Some(body) = bodies.0.get(&end) else {
            continue;
        };
        let (Some(start), Some(stop)) = (offset(&c.span.start), offset(&c.span.end)) else {
            continue;
        };
        if start >= stop
            || start < body.start
            || stop > body.end
            || !supported(c, &source[start..stop], (start..stop) == *body)
        {
            continue;
        }
        let arm = arms.entry(end).or_default();
        if arm.len() + body.len() > 256 * 1024 {
            continue;
        }
        let id = &c.id;
        let before = &source[body.start..start];
        let after = &source[stop..body.end];
        let replacement = &c.replacement;
        arm.push_str(&format!(
            r#"::std::result::Result::Ok("{id}") => {{
            {{ static SEEN: ::std::sync::Once = ::std::sync::Once::new();
               SEEN.call_once(|| ::std::eprintln!("cargo-mutator:{id}")); }}
            {before}{replacement} /* ~ changed by cargo-mutants ~ */{after}
        }},"#
        ));
        ids.insert(c.name.clone(), id.clone());
    }
    let mut output = source.to_owned();
    for (end, variants) in arms.into_iter().rev() {
        if variants.is_empty() {
            continue;
        }
        let body = bodies.0[&end].clone();
        let original = &source[body.clone()];
        output.replace_range(
            body,
            &format!(
                r#"match ::std::env::var("CARGO_MUTATOR_ACTIVE").as_deref() {{
            {variants} _ => {{ {original} }}
        }}"#
            ),
        );
    }
    (output != source).then_some(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn site(line: &str, op: &str, replacement: &str) -> Candidate {
        let column = line[..line.rfind(op).unwrap()].chars().count() + 1;
        let pos = |n: usize| json!({"line":1, "column":n});
        let mut c: Candidate = serde_json::from_value(json!({
            "file":"lib.rs", "package":"demo", "name":"op",
            "genre":"BinaryOperator", "replacement":replacement,
            "span":{"start":pos(column),"end":pos(column+1)},
            "function":{"function_name":"f","span":{"start":pos(1),"end":pos(line.chars().count()+1)}}
        })).unwrap();
        c.id = "test".into();
        c
    }

    #[test]
    fn only_the_selected_operator_changes() {
        let s = "fn g()->i32 { 2 + 1 } fn f(月:i32)->i32 { 月 + 1 + 2 }";
        let result = rewrite(s, &[&site(s, "+", "-")], &mut BTreeMap::new()).unwrap();
        assert!(result.starts_with("fn g()->i32 { 2 + 1 }"));
        assert!(result.contains("月 + 1 - "));
        assert!(result.contains("月 + 1 + 2"));
        syn::parse_file(&result).unwrap();
    }

    #[test]
    fn skips_unsupported_contexts_and_replacements() {
        for s in [
            "const fn f()->i32 { 2 + 1 }",
            "async fn f()->i32 { 2 + 1 }",
            "fn f()->u32 { line!() + 1 }",
            "fn f()->String { a + b }",
            "unsafe fn f()->i32 { 2 + 1 }",
        ] {
            let mut ids = BTreeMap::new();
            assert!(rewrite(s, &[&site(s, "+", "-")], &mut ids).is_none());
            assert!(ids.is_empty());
        }
        let s = "fn f()->i32 { 2 + 1 }";
        assert!(rewrite(s, &[&site(s, "+", "custom()")], &mut BTreeMap::new()).is_none());
    }
}
