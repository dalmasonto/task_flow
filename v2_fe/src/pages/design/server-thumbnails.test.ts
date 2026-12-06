import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const fetchThumbnails = vi.fn()
vi.mock("@/lib/design-api", () => ({ fetchThumbnails: (...a: unknown[]) => fetchThumbnails(...a) }))

import { __resetThumbs, requestThumb, serverUnavailable, subscribeThumbs, thumbUrl } from "./server-thumbnails"

const k = (route: string) => `${route}|iphone-16-pro|light`

describe("server thumbnails", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    fetchThumbnails.mockReset()
    __resetThumbs()
  })
  afterEach(() => vi.useRealTimers())

  it("batches calls within 50 ms into one request", async () => {
    fetchThumbnails.mockResolvedValue({ ready: { [k("/")]: "/media/a.webp", [k("/b")]: "/media/b.webp" }, pending: [], unavailable: false })
    requestThumb(7, "/", "iphone-16-pro", "light", "s1")
    requestThumb(7, "/b", "iphone-16-pro", "light", "s1")
    requestThumb(7, "/", "iphone-16-pro", "light", "s1")
    await vi.advanceTimersByTimeAsync(60)
    expect(fetchThumbnails).toHaveBeenCalledTimes(1)
    expect(fetchThumbnails.mock.calls[0][1]).toHaveLength(2)
    expect(thumbUrl(7, "/", "iphone-16-pro", "light", "s1")).toMatch(/a\.webp$/)
  })

  it("polls pending every 2 s until ready", async () => {
    fetchThumbnails
      .mockResolvedValueOnce({ ready: {}, pending: [k("/")], unavailable: false })
      .mockResolvedValueOnce({ ready: { [k("/")]: "/media/a.webp" }, pending: [], unavailable: false })
    const seen = vi.fn()
    subscribeThumbs(seen)
    requestThumb(7, "/", "iphone-16-pro", "light", "s1")
    await vi.advanceTimersByTimeAsync(60)
    expect(thumbUrl(7, "/", "iphone-16-pro", "light", "s1")).toBeNull()
    await vi.advanceTimersByTimeAsync(1900)
    expect(fetchThumbnails).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(fetchThumbnails).toHaveBeenCalledTimes(2)
    expect(thumbUrl(7, "/", "iphone-16-pro", "light", "s1")).toMatch(/a\.webp$/)
    expect(seen).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20000)
    expect(fetchThumbnails).toHaveBeenCalledTimes(2)
  })

  it("marks the project unavailable", async () => {
    fetchThumbnails.mockResolvedValue({ ready: {}, pending: [], unavailable: true })
    requestThumb(9, "/", "iphone-16-pro", "light", "s1")
    await vi.advanceTimersByTimeAsync(60)
    expect(serverUnavailable(9)).toBe(true)
    expect(serverUnavailable(7)).toBe(false)
  })

  it("drops a stale url when the stamp for that key changes", async () => {
    fetchThumbnails.mockResolvedValue({ ready: { [k("/")]: "/media/a.webp" }, pending: [], unavailable: false })
    requestThumb(7, "/", "iphone-16-pro", "light", "s1")
    await vi.advanceTimersByTimeAsync(60)
    expect(thumbUrl(7, "/", "iphone-16-pro", "light", "s2")).toBeNull()
    requestThumb(7, "/", "iphone-16-pro", "light", "s2")
    await vi.advanceTimersByTimeAsync(60)
    expect(fetchThumbnails).toHaveBeenCalledTimes(2)
  })

  it("sends nearest first, and re-sends a pending screen when a pan changes its rank", async () => {
    fetchThumbnails.mockResolvedValue({ ready: {}, pending: [k("/far"), k("/near")], unavailable: false })
    requestThumb(7, "/far", "iphone-16-pro", "light", "s1", 9)
    requestThumb(7, "/near", "iphone-16-pro", "light", "s1", 0)
    await vi.advanceTimersByTimeAsync(60)
    expect(fetchThumbnails.mock.calls[0][1].map((i: { route: string }) => i.route)).toEqual(["/near", "/far"])
    // A pan: /far is now in the middle of the view.
    requestThumb(7, "/far", "iphone-16-pro", "light", "s1", 0)
    requestThumb(7, "/near", "iphone-16-pro", "light", "s1", 0)
    await vi.advanceTimersByTimeAsync(60)
    expect(fetchThumbnails).toHaveBeenCalledTimes(2)
    expect(fetchThumbnails.mock.calls[1][1].map((i: { route: string }) => i.route)).toEqual(["/far"])
  })
})
