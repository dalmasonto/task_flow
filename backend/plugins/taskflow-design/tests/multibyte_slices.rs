//! #1027: a multibyte char next to the validator's byte-offset slices must
//! produce a verdict, never a panic (a panic is a bare HTML 500 to the agent).
use taskflow_design::validation::{validate_component, validate_page_fragment};

const COMPONENT_HEAD: &str = "class TfX extends HTMLElement {}\ncustomElements.define('tf-x', TfX)\n";

#[test]
fn multibyte_char_before_a_closing_bracket_does_not_panic() {
    for tail in ["…", "“", "↓", "é", "日本"] {
        let src = format!("{COMPONENT_HEAD}// [reply-text=\"{tail}\"]\n");
        let v = validate_component("components/tf-x.js", &src);
        assert!(v.errors.iter().all(|e| e.rule != "arbitrary-value"), "{tail}: {:?}", v.errors);

        let page = format!("<main><p>[{tail}]</p><p>[a{tail}]</p></main>");
        let v = validate_page_fragment("pages/index.html", &page, &[]);
        assert!(v.errors.iter().all(|e| e.rule != "arbitrary-value"), "{tail}: {:?}", v.errors);
    }
}

#[test]
fn arbitrary_px_is_still_rejected() {
    let v = validate_page_fragment("pages/index.html", r#"<main class="p-[13px]">x</main>"#, &[]);
    assert_eq!(v.errors.first().map(|e| e.found.clone()), Some(Some("p-[13px]".to_string())), "{:?}", v.errors);
}

#[test]
fn short_style_hex_followed_by_multibyte_does_not_panic() {
    // `#ab` is under 6 digits; the old slice took a fixed 7 bytes and ran into
    // the `…` after the closing quote.
    let page = "<main><p style=\"color:#ab\">…</p></main>";
    let _ = validate_page_fragment("pages/index.html", page, &[]);
    let page = "<main><p style=\"color:#ab\">日本</p></main>";
    let _ = validate_page_fragment("pages/index.html", page, &[]);
}
