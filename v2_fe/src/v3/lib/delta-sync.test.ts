import { afterEach, describe, expect, it, vi } from "vitest"

import { applyDeltaSlice, pullProjectDelta } from "./delta-sync"

describe("delta-sync (#TSK1029 / #TSK1081)", () => {
  afterEach(() => vi.restoreAllMocks())

  it("merges upserts and removes tombstones incrementally", () => {
    const existing = [
      { id: 1, title: "Old 1" },
      { id: 2, title: "Keep 2" },
      { id: 3, title: "Delete 3" },
    ]
    const merged = applyDeltaSlice(
      existing,
      {
        upserted: [
          { id: 1, title: "Updated 1" },
          { id: 4, title: "New 4" },
        ],
        deleted: [3],
      },
      true,
    )
    expect(merged).toEqual([
      { id: 1, title: "Updated 1" },
      { id: 2, title: "Keep 2" },
      { id: 4, title: "New 4" },
    ])
  })

  it("replaces cached rows on a non-incremental full sync", () => {
    const existing = [{ id: 99, title: "Stale" }]
    const replaced = applyDeltaSlice(existing, { upserted: [{ id: 1, title: "Fresh" }], deleted: [] }, false)
    expect(replaced).toEqual([{ id: 1, title: "Fresh" }])
  })

  it("passes stored cursor and persists the returned cursor", async () => {
    let cursor: string | null = "2026-12-30T10:00:00Z"
    const store = {
      getCursor: async () => cursor,
      setCursor: async (_p: number, next: string) => {
        cursor = next
      },
    }
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        project_id: 2,
        cursor: "2026-12-30T10:05:00Z",
        incremental: true,
        tasks: { upserted: [], deleted: [5] },
      }),
    })
    vi.stubGlobal("fetch", fetchMock)

    const delta = await pullProjectDelta(2, store, ["tasks"])
    expect(String(fetchMock.mock.calls[0][0])).toContain("updated_since=2026-12-30T10%3A00%3A00Z")
    expect(String(fetchMock.mock.calls[0][0])).toContain("resources=tasks")
    expect(cursor).toBe("2026-12-30T10:05:00Z")
    expect(delta.tasks?.deleted).toEqual([5])
  })
})
