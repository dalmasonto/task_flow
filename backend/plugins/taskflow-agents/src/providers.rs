//! #1078: the coding-agent CLIs an identity can be labelled with.
//!
//! A provider is DISPLAY and launch-command input only — never identity or
//! authority. One profile can run under any CLI, so nothing here gates a call.

/// Canonical provider ids, in the order the dashboard offers them.
/// The dashboard's model cards map onto these (e.g. "DeepSeek via opencode" is
/// `opencode` + model `deepseek`); keep `v2_fe/src/lib/agent-providers.ts` in step.
pub const PROVIDERS: &[&str] = &[
    "claude-code",
    "codex",
    "gemini",
    "opencode",
    "qwen-code",
    "cursor",
    "copilot",
    "vibe",
    "ollama",
    "other",
];

/// Normalize a requested provider: trimmed, lowercased, checked against
/// [`PROVIDERS`]. Empty means "unset" (`Ok(None)`, read as `other`). `Err`
/// carries the refused value so the 400 can name it.
pub fn normalize_provider(raw: &str) -> Result<Option<String>, String> {
    let value = raw.trim().to_ascii_lowercase();
    if value.is_empty() {
        return Ok(None);
    }
    if PROVIDERS.contains(&value.as_str()) {
        Ok(Some(value))
    } else {
        Err(raw.to_string())
    }
}

/// Normalize a free-text model label: trimmed, at most 80 chars, empty → unset.
pub fn normalize_model(raw: &str) -> Result<Option<String>, String> {
    let value = raw.trim();
    if value.is_empty() {
        return Ok(None);
    }
    if value.chars().count() > 80 || value.chars().any(char::is_control) {
        return Err(raw.to_string());
    }
    Ok(Some(value.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_is_canonicalised_and_checked() {
        assert_eq!(normalize_provider(" Codex "), Ok(Some("codex".into())));
        assert_eq!(normalize_provider(""), Ok(None));
        assert_eq!(normalize_provider("aider"), Err("aider".into()));
    }

    #[test]
    fn model_is_trimmed_and_bounded() {
        assert_eq!(normalize_model(" opus-5.5 "), Ok(Some("opus-5.5".into())));
        assert_eq!(normalize_model("  "), Ok(None));
        assert!(normalize_model(&"x".repeat(81)).is_err());
        assert!(normalize_model("a\nb").is_err());
    }
}
