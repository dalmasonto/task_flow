import { describe, expect, it } from "vitest"

import { groupWaiting, waitingAria, waitingLabel } from "./waiting-logic"
import type { WaitingPrompt } from "./use-sidebar-data"

const w = (project: number, agent: number, at: string): WaitingPrompt => ({
  kind: "prompt", prompt: agent * 10, agent, agent_label: `agent-${agent}`, question: "Ship it?", options_json: null, prompt_kind: "single", at, unread: true, project,
})

describe("agents waiting across projects (#1518)", () => {
  const waiting = [w(3, 1, "2026-12-14T10:00:00Z"), w(10, 2, "2026-12-14T11:00:00Z"), w(7, 3, "2026-12-14T09:00:00Z"), w(3, 4, "2026-12-14T08:00:00Z")]
  const names = (p: number) => (p === 7 ? null : `P${p}`)

  it("puts the project on screen first, then the longest wait, oldest question first inside", () => {
    const groups = groupWaiting(waiting, names, 10)
    expect(groups.map((g) => [g.project, g.name, g.current])).toEqual([[10, "P10", true], [3, "P3", false], [7, "Project 7", false]])
    expect(groups[1]!.items.map((i) => i.agent)).toEqual([4, 1])
  })

  it("with no project on screen, orders by the longest wait alone", () => {
    expect(groupWaiting(waiting, names, null).map((g) => g.project)).toEqual([3, 7, 10])
  })

  it("labels the button and says how far it reaches", () => {
    expect(waitingLabel(waiting)).toBe("4 waiting")
    expect(waitingAria(waiting)).toBe("4 agent questions are waiting on you across 3 projects")
    expect(waitingAria([waiting[0]!])).toBe("1 agent question is waiting on you")
  })
})
