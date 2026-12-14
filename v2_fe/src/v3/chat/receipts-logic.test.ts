import { describe, expect, it } from "vitest"

import { receiptRows, receiptSummary } from "./receipts-logic"

describe("read receipts for one message (#1503)", () => {
  const members = [
    { member_kind: "user", user: 1, display_name: "dalmas" },
    { member_kind: "user", user: 6, display_name: "kamau" },
    { member_kind: "agent", agent: 3, display_name: "claude" },
    { member_kind: "agent", agent: 4, display_name: "codex" },
    { member_kind: "agent", agent: 11, display_name: "Builder_2" },
  ]
  const cursors = [
    { member_kind: "user", member_user: 6, last_read_message: 50 },
    { member_kind: "agent", member_agent: 3, last_read_message: 49 },
    { member_kind: "agent", member_agent: 4, last_read_message: 60 },
    { member_kind: "agent", member_agent: 99, last_read_message: 50 },
  ]
  const deliveries = [
    { agent: 3, label: "claude", delivered_at: "2026-12-14T10:00:00Z" },
    { agent: 4, label: "codex", delivered_at: "2026-12-14T10:00:01Z" },
  ]
  const rows = receiptRows(50, members, cursors, deliveries, (k) => (k === "agent:99" ? "old-agent" : null), "user:1")

  it("leaves the sender out, and read beats delivered beats nothing", () => {
    expect(rows.map((r) => [r.name, r.state])).toEqual([
      ["codex", "read"],
      ["kamau", "read"],
      ["old-agent", "read"],
      ["claude", "delivered"],
      ["Builder_2", "none"],
    ])
    expect(rows.find((r) => r.name === "claude")!.at).toBe("2026-12-14T10:00:00Z")
  })

  it("sums it up in a line", () => {
    expect(receiptSummary(rows)).toBe("3 read, 1 delivered, 1 not yet")
    expect(receiptSummary([])).toBe("0 read")
  })
})
