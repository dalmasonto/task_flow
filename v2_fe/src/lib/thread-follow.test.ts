import { describe, expect, it } from "vitest"
import { firstUnreadIndex, isAtBottom, tailChange, unreadCountFrom, windowCountToRevealBoundary } from "./thread-follow"

const m = (id: string, from = "Claude") => ({ id, from })

describe("tailChange", () => {
  it("counts messages appended after the previous last one", () => {
    expect(tailChange("2", [m("1"), m("2"), m("3"), m("4")])).toEqual({ appended: 2, ownAppended: false })
  })

  it("ignores a prepend of older history", () => {
    expect(tailChange("3", [m("0"), m("1"), m("2"), m("3")])).toEqual({ appended: 0, ownAppended: false })
  })

  it("ignores a first load", () => {
    expect(tailChange(null, [m("1"), m("2")])).toEqual({ appended: 0, ownAppended: false })
  })

  it("flags the user's own send", () => {
    expect(tailChange("2", [m("1"), m("2"), m("pending:x", "user")])).toEqual({ appended: 1, ownAppended: true })
  })

  it("treats an optimistic bubble swapped for its server id as one own message", () => {
    expect(tailChange("pending:x", [m("1"), m("2"), m("3", "user")])).toEqual({ appended: 1, ownAppended: true })
  })
})

describe("isAtBottom", () => {
  it("is true within the slack and false beyond it", () => {
    expect(isAtBottom({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1450 })).toBe(true)
    expect(isAtBottom({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1000 })).toBe(false)
  })
})

// #1494: open at the last-read boundary (v3 rooms).
const u = (id: number, from = "Claude", status = "posted") => ({ id: String(id), from, status })

describe("firstUnreadIndex / unreadCountFrom", () => {
  const thread = [u(1), u(2, "user"), u(3), u(4), u(5, "user"), u(6)]

  it("finds the first message past the cursor that is not the viewer's own", () => {
    expect(firstUnreadIndex(thread, 2)).toBe(2)
    expect(unreadCountFrom(thread, 2)).toBe(3)
  })

  it("has no boundary when everything loaded is read", () => {
    expect(firstUnreadIndex(thread, 6)).toBe(-1)
    expect(unreadCountFrom(thread, 6)).toBe(0)
    expect(firstUnreadIndex(thread, 99)).toBe(-1)
  })

  it("treats a missing/zero cursor (never read) as the start of the thread", () => {
    expect(firstUnreadIndex(thread, 0)).toBe(0)
    expect(firstUnreadIndex(thread, null)).toBe(0)
    expect(firstUnreadIndex(thread, undefined)).toBe(0)
    expect(unreadCountFrom(thread, 0)).toBe(4)
  })

  it("skips the viewer's own messages past the cursor", () => {
    expect(firstUnreadIndex([u(1, "user"), u(2, "user")], 0)).toBe(-1)
    expect(unreadCountFrom([u(1, "user"), u(2)], 0)).toBe(1)
  })

  it("ignores pending bubbles and non-posted rows", () => {
    const withPending = [u(1), { id: "pending:abc", from: "user", status: "sending" }, { id: "9", from: "Claude", status: "failed" }]
    expect(firstUnreadIndex(withPending, 1)).toBe(-1)
    expect(unreadCountFrom(withPending, 0)).toBe(1)
  })

  it("handles an empty thread", () => {
    expect(firstUnreadIndex([], 0)).toBe(-1)
    expect(unreadCountFrom([], 0)).toBe(0)
  })
})

describe("windowCountToRevealBoundary", () => {
  it("keeps the current window when the boundary is already inside it", () => {
    expect(windowCountToRevealBoundary(100, 20, 90)).toBe(20)
  })

  it("grows the window to the boundary plus one read message of context", () => {
    expect(windowCountToRevealBoundary(100, 20, 50)).toBe(51)
  })

  it("never grows past the loaded messages or the cap", () => {
    expect(windowCountToRevealBoundary(30, 20, 0)).toBe(30)
    expect(windowCountToRevealBoundary(1000, 20, 0)).toBe(200)
    expect(windowCountToRevealBoundary(1000, 20, 0, 50)).toBe(50)
  })

  it("leaves the window alone without a boundary", () => {
    expect(windowCountToRevealBoundary(100, 20, -1)).toBe(20)
    expect(windowCountToRevealBoundary(0, 20, 0)).toBe(20)
  })
})
