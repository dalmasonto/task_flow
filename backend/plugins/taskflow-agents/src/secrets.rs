//! #1635: secret detection and redaction for persisted chat messages.
//!
//! Normal chat messages are scanned before DB storage; detected secrets are
//! replaced with a short visible prefix followed by asterisks (e.g.
//! `sk-ab************`) so humans can tell *which* credential leaked without
//! persisting the plaintext secret. Patterns align with
//! `taskflow-toolbox/src/redact.rs` plus JWTs, Bearer tokens, and
//! high-entropy continuous tokens.

const MAX_STARS: usize = 16;

/// Scan `text` for secrets and mask each match with its first few characters
/// followed by `*` characters. Returns `(redacted_text, count_redacted)`.
pub fn redact_secrets(text: &str) -> (String, usize) {
    let mut count = 0usize;
    let mut out = String::with_capacity(text.len());
    let mut in_private_key = false;

    for (idx, line) in text.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        let trimmed = line.trim();
        if trimmed.contains("-----BEGIN") && trimmed.contains("PRIVATE KEY") {
            in_private_key = true;
            count += 1;
            out.push_str(trimmed.split("PRIVATE KEY").next().unwrap_or("-----BEGIN "));
            out.push_str("PRIVATE KEY [REDACTED]*****");
            continue;
        }
        if in_private_key {
            if trimmed.contains("-----END") && trimmed.contains("PRIVATE KEY") {
                in_private_key = false;
                out.push_str(trimmed);
            } else if !trimmed.is_empty() {
                out.push_str("****************");
            }
            continue;
        }

        let (redacted_line, line_count) = redact_line(line);
        count += line_count;
        out.push_str(&redacted_line);
    }

    (out, count)
}

fn mask_value(value: &str, keep: usize) -> String {
    let chars: Vec<char> = value.chars().collect();
    let k = keep.min(chars.len().saturating_sub(4)).min(8);
    let prefix: String = chars[..k].iter().collect();
    let masked_len = chars.len().saturating_sub(k).clamp(4, MAX_STARS);
    format!("{prefix}{}", "*".repeat(masked_len))
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '+' | '/')
}

fn is_url_or_path(token: &str) -> bool {
    token.starts_with("http://")
        || token.starts_with("https://")
        || token.starts_with("ws://")
        || token.starts_with("wss://")
        || token.starts_with("file://")
        || token.starts_with('/')
        || token.starts_with("./")
        || token.starts_with("../")
}

fn is_uuid(token: &str) -> bool {
    let b = token.as_bytes();
    b.len() == 36
        && b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && b.iter().enumerate().all(|(i, c)| matches!(i, 8 | 13 | 18 | 23) || c.is_ascii_hexdigit())
}

fn is_placeholder(value: &str) -> bool {
    let lower = value.to_lowercase();
    value.starts_with('$')
        || value.starts_with("${")
        || value.starts_with("os.environ")
        || value.starts_with("process.env")
        || value.contains("****")
        || lower.contains("xxx")
        || lower.contains("example")
        || lower.contains("replace")
        || value.contains('<')
        || value.contains("YOUR_")
}

fn has_known_prefix(token: &str) -> Option<usize> {
    for prefix in [
        "github_pat_",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "sk-ant-",
        "sk-proj-",
        "sk-",
        "AKIA",
        "ASIA",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "AIza",
        "glpat-",
        "npm_",
        "hf_",
        "pk_live_",
        "sk_live_",
    ] {
        if let Some(tail) = token.strip_prefix(prefix) {
            if tail.len() >= 12 {
                return Some(prefix.len() + 2);
            }
        }
    }
    None
}

fn is_jwt(token: &str) -> bool {
    if !token.starts_with("eyJ") {
        return false;
    }
    let parts: Vec<&str> = token.split('.').collect();
    parts.len() == 3 && parts[0].len() >= 10 && parts[1].len() >= 10
}

fn is_high_entropy_token(token: &str) -> bool {
    if token.len() < 28 || is_url_or_path(token) || is_uuid(token) || is_placeholder(token) {
        return false;
    }
    // Skip pure file paths / snake_case / kebab-case identifiers.
    if token.contains('/') && token.matches('/').count() >= 2 {
        return false;
    }
    let has_upper = token.chars().any(|c| c.is_ascii_uppercase());
    let has_lower = token.chars().any(|c| c.is_ascii_lowercase());
    let has_digit = token.chars().any(|c| c.is_ascii_digit());
    let has_sym = token.chars().any(|c| matches!(c, '_' | '-' | '+' | '='));
    let classes = usize::from(has_upper) + usize::from(has_lower) + usize::from(has_digit) + usize::from(has_sym);
    // Avoid flagging long pure-lowercase words or 40-char git commit SHAs (lower hex + digits only).
    if classes >= 3 && has_digit && (has_upper || has_sym) {
        // Ignore hyphenated identifiers like `some-long-kebab-case-identifier-123`
        if token.matches('-').count() >= 3 && !has_upper {
            return false;
        }
        return true;
    }
    false
}

/// Mask `key=value` / `key: value` credential assignments on a single line.
fn redact_assignment(line: &str) -> Option<(String, usize)> {
    let lower = line.to_lowercase();
    for key in [
        "private_key",
        "access_token",
        "auth_token",
        "api_key",
        "apikey",
        "password",
        "secret",
        "bearer",
    ] {
        let mut from = 0;
        while let Some(rel) = lower[from..].find(key) {
            let at = from + rel;
            let before_ok = at == 0
                || !line[..at]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
            let after_idx = at + key.len();
            from = after_idx;
            if !before_ok {
                continue;
            }
            let after = &line[after_idx..];
            let sep_trimmed = after.trim_start();
            let val_start_slice = if key == "bearer" {
                if !after.starts_with(' ') && !after.starts_with('\t') {
                    continue;
                }
                sep_trimmed
            } else if let Some(r) = sep_trimmed.strip_prefix(['=', ':']) {
                r.trim_start()
            } else {
                continue;
            };

            let (quote, rest) = if let Some(r) = val_start_slice.strip_prefix(['"', '\'', '`']) {
                (val_start_slice.chars().next(), r)
            } else {
                (None, val_start_slice)
            };
            let val_len = match quote {
                Some(q) => rest.find(q).unwrap_or(rest.len()),
                None => rest.find(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | ')' | ']')).unwrap_or(rest.len()),
            };
            let value = &rest[..val_len];
            if value.len() < 8 || is_placeholder(value) {
                continue;
            }
            let value_offset = line.len() - rest.len();
            let masked = mask_value(value, if key == "bearer" { 4 } else { 3 });
            let mut result = String::with_capacity(line.len());
            result.push_str(&line[..value_offset]);
            result.push_str(&masked);
            result.push_str(&line[value_offset + val_len..]);
            return Some((result, 1));
        }
    }
    None
}

fn redact_line(line: &str) -> (String, usize) {
    let mut current = line.to_string();
    let mut count = 0usize;

    // First mask explicit assignment / Bearer values.
    if let Some((updated, n)) = redact_assignment(&current) {
        current = updated;
        count += n;
    }

    // Then scan token runs for known prefixes, JWTs, and high-entropy strings.
    let mut out = String::with_capacity(current.len());
    let chars: Vec<(usize, char)> = current.char_indices().collect();
    let mut i = 0;
    while i < chars.len() {
        let (byte_start, ch) = chars[i];
        if !is_token_char(ch) {
            out.push(ch);
            i += 1;
            continue;
        }
        let mut j = i;
        while j < chars.len() && is_token_char(chars[j].1) {
            j += 1;
        }
        let byte_end = if j < chars.len() { chars[j].0 } else { current.len() };
        let raw_token = &current[byte_start..byte_end];
        let trimmed = raw_token.trim_end_matches(|c| matches!(c, '.' | ',' | ':' | ';' | ')'));
        let trailing = &raw_token[trimmed.len()..];

        if let Some(keep) = has_known_prefix(trimmed) {
            out.push_str(&mask_value(trimmed, keep));
            out.push_str(trailing);
            count += 1;
        } else if is_jwt(trimmed) {
            out.push_str(&mask_value(trimmed, 6));
            out.push_str(trailing);
            count += 1;
        } else if is_high_entropy_token(trimmed) {
            out.push_str(&mask_value(trimmed, 4));
            out.push_str(trailing);
            count += 1;
        } else {
            out.push_str(raw_token);
        }
        i = j;
    }

    (out, count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normal_prose_and_urls_are_untouched() {
        let msg = "Merged #TSK1558 (`f87e172`) — see https://github.com/dalmasonto/task_flow/pull/123 and UUID 550e8400-e29b-41d4-a716-446655440000.";
        let (out, count) = redact_secrets(msg);
        assert_eq!(count, 0);
        assert_eq!(out, msg);
    }

    #[test]
    fn known_api_keys_are_masked_keeping_prefix() {
        let raw = "key=sk-1234567890abcdefghijklmnop and gh=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
        let (out, count) = redact_secrets(raw);
        assert!(count >= 2, "expected >= 2 redactions, got {count}: {out}");
        assert!(out.contains("sk-12"), "should keep prefix: {out}");
        assert!(!out.contains("abcdefghijklmnop"), "must redact tail: {out}");
        assert!(out.contains("ghp_AB"), "should keep prefix: {out}");
        assert!(!out.contains("ABCDEFGHIJKLMNOPQRSTUVWXYZ"), "must redact tail: {out}");
    }

    #[test]
    fn passwords_bearer_and_jwts_are_redacted() {
        let raw = "password = \"superSecretValue99\"\nAuthorization: Bearer myRealTokenValue12345\neyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
        let (out, count) = redact_secrets(raw);
        assert!(count >= 3, "expected >= 3, got {count}: {out}");
        assert!(!out.contains("superSecretValue99"), "{out}");
        assert!(!out.contains("myRealTokenValue12345"), "{out}");
        assert!(!out.contains("dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"), "{out}");
        assert!(out.contains("****"), "{out}");
    }

    #[test]
    fn private_key_blocks_are_redacted() {
        let raw = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----";
        let (out, count) = redact_secrets(raw);
        assert_eq!(count, 1);
        assert!(!out.contains("MIIEowIBAAKCAQEA123456"), "{out}");
        assert!(out.contains("[REDACTED]"), "{out}");
    }

    #[test]
    fn high_entropy_tokens_are_masked() {
        let raw = "secret blob is AbCdEf1234567890GhIjKlMnOpQr99";
        let (out, count) = redact_secrets(raw);
        assert_eq!(count, 1);
        assert!(out.starts_with("secret blob is AbCd****"), "{out}");
        assert!(!out.contains("GhIjKlMnOpQr99"), "{out}");
    }

    #[test]
    fn placeholders_and_env_refs_survive() {
        let raw = "password=$DB_PASSWORD api_key=${MY_KEY} secret=<your_secret_here>";
        let (out, count) = redact_secrets(raw);
        assert_eq!(count, 0);
        assert_eq!(out, raw);
    }
}
