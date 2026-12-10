import { describe, expect, it } from "vitest"

import { orderPinnedFirst, parsePinnedIds, togglePinnedId } from "./project-pins"

describe("parsePinnedIds", () => {
  it("parses a stored list, deduped", () => {
    expect(parsePinnedIds('["a","b","a",""]')).toEqual(["a", "b"])
  })
  it("falls back to no pins on anything malformed", () => {
    expect(parsePinnedIds(null)).toEqual([])
    expect(parsePinnedIds("not json")).toEqual([])
    expect(parsePinnedIds('{"a":1}')).toEqual([])
    expect(parsePinnedIds('[1,2]')).toEqual([])
  })
})

describe("togglePinnedId", () => {
  it("pins an unpinned id at the end and unpins a pinned one", () => {
    expect(togglePinnedId(["a"], "b")).toEqual(["a", "b"])
    expect(togglePinnedId(["a", "b"], "a")).toEqual(["b"])
  })
})

describe("orderPinnedFirst", () => {
  const projects = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }]
  it("puts pinned projects first in pin order, the rest stable", () => {
    expect(orderPinnedFirst(projects, ["c", "a"]).map((p) => p.id)).toEqual(["c", "a", "b", "d"])
  })
  it("ignores pins for projects that no longer exist", () => {
    expect(orderPinnedFirst(projects, ["zzz", "b"]).map((p) => p.id)).toEqual(["b", "a", "c", "d"])
  })
  it("is the identity with no pins", () => {
    expect(orderPinnedFirst(projects, []).map((p) => p.id)).toEqual(["a", "b", "c", "d"])
  })
})
