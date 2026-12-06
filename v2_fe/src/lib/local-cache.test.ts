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
