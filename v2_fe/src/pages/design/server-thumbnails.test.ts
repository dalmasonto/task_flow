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

  it("polls pending every 5 s until ready", async () => {
    fetchThumbnails
      .mockResolvedValueOnce({ ready: {}, pending: [k("/")], unavailable: false })
      .mockResolvedValueOnce({ ready: { [k("/")]: "/media/a.webp" }, pending: [], unavailable: false })
    const seen = vi.fn()
    subscribeThumbs(seen)
    requestThumb(7, "/", "iphone-16-pro", "light", "s1")
    await vi.advanceTimersByTimeAsync(60)
    expect(thumbUrl(7, "/", "iphone-16-pro", "light", "s1")).toBeNull()
    await vi.advanceTimersByTimeAsync(5000)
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
})
