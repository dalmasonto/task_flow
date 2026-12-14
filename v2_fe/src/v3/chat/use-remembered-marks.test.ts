import { describe, expect, it } from "vitest"

import { marksAsSummary, marksKey } from "./use-remembered-marks"

describe("remembered marks (#1511)", () => {
  it("stands in for the summary with marks only, never counts", () => {
    const stand = marksAsSummary({ "8": "archived", "4": "favorite" })!
    expect(stand.map((s) => [s.channel, s.my_mark]).sort()).toEqual([[4, "favorite"], [8, "archived"]])
    // Stale counts would draw badges for messages already read.
    expect(stand.every((s) => s.unread === 0 && s.mentions === 0)).toBe(true)
    expect(marksAsSummary(null)).toBeNull()
  })

  it("is kept per project", () => {
    expect(marksKey(2)).not.toBe(marksKey(4))
  })
})
