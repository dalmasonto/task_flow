import { afterEach, describe, expect, it, vi } from "vitest"

const json = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": typeof body === "string" ? "text/html" : "application/json" } })

describe("chat summary reads (#5983)", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it("an older server's 404 (no handler error) answers null and isn't asked again", async () => {
    const f = vi.fn(async () => json(404, "<!doctype html>Not found"))
    vi.stubGlobal("fetch", f)
    const { fetchRoomSummaries } = await import("./chat-summary-api")
    expect(await fetchRoomSummaries(2)).toBeNull()
    expect(await fetchRoomSummaries(2)).toBeNull()
    expect(f).toHaveBeenCalledTimes(1)
  })

  it("a not-a-member 404 answers null but asks again next time", async () => {
    const f = vi.fn(async () => json(404, { error: "not_found" }))
    vi.stubGlobal("fetch", f)
    const { fetchFollowedThreads } = await import("./chat-summary-api")
    expect(await fetchFollowedThreads(9)).toBeNull()
    await fetchFollowedThreads(9)
    expect(f).toHaveBeenCalledTimes(2)
  })

  it("returns the rows, and throws a sentence on a server error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(200, [{ channel: 1, mentions: 2 }])))
    const { fetchRoomSummaries } = await import("./chat-summary-api")
    expect(await fetchRoomSummaries(2)).toEqual([{ channel: 1, mentions: 2 }])
    vi.stubGlobal("fetch", vi.fn(async () => json(500, { error: "internal" })))
    await expect(fetchRoomSummaries(2)).rejects.toThrow("Couldn't load unread counts (500).")
  })
})

describe("remembered marks (#1511)", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it("a loaded summary's marks are there before the next one loads", async () => {
    const store = new Map<string, string>()
    vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) })
    vi.stubGlobal("fetch", vi.fn(async () => json(200, [{ channel: 8, unread: 3, mentions: 1, my_mark: "archived" }, { channel: 9, unread: 0, mentions: 0, my_mark: null }, { channel: 4, unread: 0, mentions: 0, my_mark: "favorite" }])))
    const { fetchRoomSummaries, rememberedMarkSummary } = await import("./chat-summary-api")
    expect(rememberedMarkSummary(2)).toBeNull()
    await fetchRoomSummaries(2)
    const remembered = rememberedMarkSummary(2)!
    expect(remembered.map((s) => [s.channel, s.my_mark]).sort()).toEqual([[4, "favorite"], [8, "archived"]])
    // Marks only: stale counts would draw badges for messages already read.
    expect(remembered.every((s) => s.unread === 0 && s.mentions === 0)).toBe(true)
    expect(rememberedMarkSummary(3)).toBeNull()
  })
})
