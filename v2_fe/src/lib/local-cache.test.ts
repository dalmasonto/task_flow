import "fake-indexeddb/auto"
import Dexie from "dexie"
import { describe, expect, it } from "vitest"

import { clearLocalCache, loadMeta, saveMeta } from "@/lib/local-cache"
import { cacheDb, readCachedManifest, writeCachedManifest } from "@/pages/design/design-cache"
import type { DesignManifest } from "@/lib/design-api"

const names = () => Dexie.getDatabaseNames()

describe("clearLocalCache", () => {
  it("drops this user's workspace copy and the design cache, and nobody else's", async () => {
    await saveMeta(1, "unread", 3)
    await saveMeta(2, "unread", 9)
    expect(cacheDb()).not.toBeNull()
    await writeCachedManifest(7, 1, { revision: 1 } as unknown as DesignManifest)
    expect(await readCachedManifest(7)).not.toBeNull()

    await clearLocalCache(1)

    expect(await loadMeta(1, "unread")).toBeNull()
    expect(await loadMeta(2, "unread")).toBe(9)
    // The design cache is keyed by project only, so it goes for everyone;
    // it reopens empty on the next read.
    expect(await readCachedManifest(7)).toBeNull()
    expect((await names()).some((n) => n.endsWith(":2"))).toBe(true)
  })

  it("clears a server you're not on by its URL", async () => {
    const other = "https://other.example.com"
    const name = "taskflow_cache:other.example.com:5"
    const seeded = new Dexie(name)
    seeded.version(1).stores({ meta: "key" })
    await seeded.open()
    seeded.close()
    expect(await names()).toContain(name)

    await clearLocalCache(5, other)

    expect(await names()).not.toContain(name)
  })
})

describe("a deleted channel leaves nothing behind", () => {
  it("withoutChannel drops the channel and everything hanging off it", async () => {
    const { withoutChannel } = await import("@/lib/local-cache")
    const ws = {
      agentChannels: [{ id: 8 }, { id: 9 }],
      agentChannelMembers: [{ id: 1, channel: 8 }, { id: 2, channel: 9 }],
      agentMessages: [{ id: 10, channel: 8 }, { id: 11, channel: 9 }],
      messageAttachments: [{ id: 20, channel: 8, message: 10 }, { id: 21, channel: 9, message: 11 }],
      channelReadCursors: [{ id: 30, channel: 8 }, { id: 31, channel: 9 }],
      tasks: ["kept"],
    } as never
    const out = withoutChannel(ws, 8) as unknown as Record<string, { id: number }[]>
    expect(out.agentChannels.map((r) => r.id)).toEqual([9])
    expect(out.agentChannelMembers.map((r) => r.id)).toEqual([2])
    expect(out.agentMessages.map((r) => r.id)).toEqual([11])
    expect(out.messageAttachments.map((r) => r.id)).toEqual([21])
    expect(out.channelReadCursors.map((r) => r.id)).toEqual([31])
    expect(out.tasks).toEqual(["kept"])
  })

  it("forgetChannel clears the remembered last chat and mark in IndexedDB, and only that channel's", async () => {
    const { forgetChannel } = await import("@/lib/local-cache")
    await saveMeta(5, "last-chat:2", "live:direct:8")
    await saveMeta(5, "channel-marks:2", { "8": "archived", "9": "favorite" })
    await saveMeta(5, "last-chat:4", "live:direct:18")
    await forgetChannel(5, 2, 8)
    expect(await loadMeta(5, "last-chat:2")).toBeNull()
    expect(await loadMeta(5, "channel-marks:2")).toEqual({ "9": "favorite" })
    // Another project's memory, and a channel whose id merely ends the same, stay.
    expect(await loadMeta(5, "last-chat:4")).toBe("live:direct:18")
    await saveMeta(5, "last-chat:2", "live:channel:9")
    await forgetChannel(5, 2, 8)
    expect(await loadMeta(5, "last-chat:2")).toBe("live:channel:9")
  })
})
