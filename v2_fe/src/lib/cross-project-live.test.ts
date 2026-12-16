import { afterEach, describe, expect, it, vi } from "vitest"
import { CROSS_PROJECT_THROTTLE_MS, crossProjectGroups, crossProjectKindOf, crossProjectTick, publishCrossProject, subscribeCrossProject } from "./cross-project-live"

describe("cross-project live signals (#1576)", () => {
  afterEach(() => vi.useRealTimers())

  it("joins prompts, messages and read cursors for every project but the open one", () => {
    expect(crossProjectGroups([2, 4, 16], 4)).toEqual([
      "project:2:prompts", "project:2:messages", "project:2:read_cursors",
      "project:16:prompts", "project:16:messages", "project:16:read_cursors",
    ])
    expect(crossProjectGroups([2], null)).toHaveLength(3)
  })

  it("maps a channel to the signal it moves; read cursors move the unread totals", () => {
    expect(crossProjectKindOf("project:9:prompts")).toBe("prompts")
    expect(crossProjectKindOf("project:9:messages")).toBe("messages")
    expect(crossProjectKindOf("project:9:read_cursors")).toBe("messages")
    expect(crossProjectKindOf("project:9:tasks")).toBeNull()
  })

  it("a burst moves the tick once at once and once at the end, not once per event", () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000_000)
    let calls = 0
    const off = subscribeCrossProject(() => calls++)
    const start = crossProjectTick("messages")
    for (let i = 0; i < 10; i++) publishCrossProject("messages")
    expect(crossProjectTick("messages") - start).toBe(1) // leading
    vi.advanceTimersByTime(CROSS_PROJECT_THROTTLE_MS)
    expect(crossProjectTick("messages") - start).toBe(2) // trailing, for the rest of the burst
    vi.advanceTimersByTime(CROSS_PROJECT_THROTTLE_MS * 3)
    expect(crossProjectTick("messages") - start).toBe(2) // quiet: nothing more
    expect(calls).toBe(2)
    off()
  })
})
