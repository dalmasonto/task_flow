import { describe, expect, it } from "vitest"

import { AGENT_CAPABILITIES, AGENT_PRESETS, AGENT_SCOPE_MANAGE, policySummary, presetOf } from "@/lib/agent-scopes"
import { kindOf, providerOf } from "@/lib/agent-providers"

describe("presetOf", () => {
  it("recognises every preset from its own policy, in any order", () => {
    for (const preset of AGENT_PRESETS) {
      expect(presetOf({ denied: [...preset.policy.denied].reverse(), granted: preset.policy.granted })).toBe(preset.id)
    }
  })
  it("calls anything else custom", () => {
    expect(presetOf({ denied: ["chat:send"], granted: [] })).toBe("custom")
    expect(presetOf({ denied: ["design:write", "toolbox:write"], granted: [AGENT_SCOPE_MANAGE] })).toBe("custom")
  })
})

describe("policySummary", () => {
  it("names a preset, else counts what is on", () => {
    expect(policySummary({ denied: [], granted: [] })).toBe("Builder")
    expect(policySummary({ denied: ["chat:send"], granted: [] })).toBe(`5 of ${AGENT_CAPABILITIES.length} permissions`)
  })
})

describe("providerOf", () => {
  it("falls back to other", () => {
    expect(providerOf("codex").label).toBe("Codex CLI")
    expect(providerOf(null).id).toBe("other")
    expect(providerOf("aider").id).toBe("other")
  })
})

describe("kindOf", () => {
  it("maps a stored pair back to its model card", () => {
    expect(kindOf("claude-code").key).toBe("claude")
    expect(kindOf("opencode", "deepseek-chat").key).toBe("deepseek")
    expect(kindOf("opencode", "Grok-4").key).toBe("grok")
    expect(kindOf("opencode", "llama3").key).toBe("opencode")
    expect(kindOf("vibe").key).toBe("mistral")
    expect(kindOf(null).key).toBe("other")
    expect(kindOf("codex", "deepseek").key).toBe("codex")
  })
})
