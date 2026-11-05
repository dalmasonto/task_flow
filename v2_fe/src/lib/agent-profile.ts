/// A profile names one identity inside `.taskflow.json` (`main`, `reviewer`) and
/// is what `TASKFLOW_PROFILE` selects: an identifier, not prose.
export const PROFILE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/

/// An agent's profile is the last segment of its identifier
/// (`agent:<project>:<name>:<profile>`), which is where the link flow put it.
/// Empty when the identifier does not end in one.
export function profileOf(identifier: string): string {
  const last = identifier.split(":").pop() ?? ""
  return PROFILE_PATTERN.test(last) ? last : ""
}

/// #1078: a profile suggestion from the display name, so the link form needs no
/// profile field by default. "Claude (builder)" → "builder" (the parenthesised
/// role, when there is one), "Review bot" → "review-bot". The first agent in a
/// project gets `main`, the profile the MCP picks by default. A taken name gets
/// a numeric suffix. Empty when nothing usable remains.
export function suggestProfile(displayName: string, used: Set<string>): string {
  if (!used.has("main")) return "main"
  const role = /\(([^)]+)\)/.exec(displayName)?.[1] ?? displayName
  const base = role
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 28)
  if (!base || !PROFILE_PATTERN.test(base)) return ""
  if (!used.has(base)) return base
  for (let n = 2; n < 100; n++) {
    if (!used.has(`${base}-${n}`)) return `${base}-${n}`
  }
  return ""
}
