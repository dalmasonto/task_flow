import { describe, expect, it } from "vitest"

import { AGENT_CAPABILITIES, AGENT_PRESETS, AGENT_SCOPE_MANAGE, policySummary, presetOf } from "@/lib/agent-scopes"
import { providerOf } from "@/lib/agent-providers"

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
    expect(providerOf("codex").label).toBe("Codex")
    expect(providerOf(null).id).toBe("other")
    expect(providerOf("cursor").id).toBe("other")
  })
})
