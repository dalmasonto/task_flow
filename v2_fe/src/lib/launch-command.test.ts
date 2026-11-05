import { describe, expect, it } from "vitest"
import { attachCommand, cliCommand, launchCommand, sessionName, shellQuote } from "@/lib/launch-command"

const base = { profile: "main", projectId: 2 }

describe("launchCommand", () => {
  it("starts claude in a named session pinned to the profile", () => {
    expect(launchCommand({ ...base, provider: "claude-code" })).toBe(
      "tmux new -A -s main__proj2 -e TASKFLOW_PROFILE=main 'claude; exec $SHELL'"
    )
  })
  it("adds yolo, extra flags, the repo and background mode", () => {
    expect(
      launchCommand({ ...base, provider: "codex", skipPermissions: true, extraFlags: " -m gpt-5 ", cwd: "/home/me/it's repo", detached: true })
    ).toBe(
      `tmux new -d -s main__proj2 -e TASKFLOW_PROFILE=main -c '/home/me/it'\\''s repo' 'codex --dangerously-bypass-approvals-and-sandbox -m gpt-5; exec $SHELL'`
    )
  })
  it("puts session arguments last (codex resume is a subcommand)", () => {
    expect(cliCommand({ ...base, provider: "codex", skipPermissions: true, session: "continue" })).toBe(
      "codex --dangerously-bypass-approvals-and-sandbox resume --last"
    )
    expect(cliCommand({ ...base, provider: "claude-code", session: "resume", sessionId: "abc-1" })).toBe("claude --resume 'abc-1'")
    expect(cliCommand({ ...base, provider: "gemini", session: "continue" })).toBe("gemini --resume latest")
  })
  it("skips options a provider does not have", () => {
    expect(cliCommand({ ...base, provider: "opencode", skipPermissions: true })).toBe("opencode")
    expect(cliCommand({ ...base, provider: "claude-code", session: "resume" })).toBe("claude")
  })
  it("uses the typed command for other, and nothing when there is none", () => {
    expect(launchCommand({ ...base, provider: "other", extraFlags: "aider --yes" })).toContain("'aider --yes; exec $SHELL'")
    expect(launchCommand({ ...base, provider: "other" })).toBe("")
  })
})

describe("helpers", () => {
  it("quotes, names and attaches", () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`)
    expect(sessionName("re:viewer", 10)).toBe("re-viewer__proj10")
    expect(attachCommand("main", 10)).toBe("tmux attach -t main__proj10")
  })
})
