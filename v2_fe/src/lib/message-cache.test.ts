import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it } from "vitest"

import type { TaskflowAgentMessage, TaskflowMessageAttachment } from "@/api/client"
import {
  MAX_PER_CHANNEL,
  clearMessageCache,
  forgetChannel,
  forgetMessage,
  newestCached,
  readChannel,
  storeMessages,
} from "@/lib/message-cache"

const msg = (id: number, channel = 1, body = `m${id}`): TaskflowAgentMessage =>
  ({ id, channel, body_markdown: body, created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, id)).toISOString() }) as TaskflowAgentMessage
const att = (id: number, message: number): TaskflowMessageAttachment => ({ id, message }) as TaskflowMessageAttachment

beforeEach(async () => {
  await clearMessageCache()
})

describe("message cache", () => {
  it("returns a channel's newest rows oldest-first, with their attachments", async () => {
    await storeMessages(7, [msg(1), msg(2), msg(3), msg(4, 2)], [att(10, 3)])
    const page = await readChannel(7, 1, 2)
    expect(page.rows.map((r) => r.id)).toEqual([2, 3])
    expect(page.attachments.map((a) => a.id)).toEqual([10])
    expect((await newestCached(7, 1))?.id).toBe(3)
  })

  it("pages older rows before a given id", async () => {
    await storeMessages(7, [msg(1), msg(2), msg(3)])
    expect((await readChannel(7, 1, 10, 3)).rows.map((r) => r.id)).toEqual([1, 2])
  })

  it("keeps users apart", async () => {
    await storeMessages(7, [msg(1)])
    expect((await readChannel(8, 1)).rows).toEqual([])
  })

  it("replaces an edited row and skips unsaved ones", async () => {
    await storeMessages(7, [msg(1, 1, "old"), { ...msg(0), id: 0 }])
    await storeMessages(7, [msg(1, 1, "new")])
    const rows = (await readChannel(7, 1)).rows
    expect(rows.map((r) => r.body_markdown)).toEqual(["new"])
  })

  it("forgets deleted messages and channels, and clears on sign-out", async () => {
    await storeMessages(7, [msg(1), msg(2), msg(3, 2)])
    await forgetMessage(1)
    expect((await readChannel(7, 1)).rows.map((r) => r.id)).toEqual([2])
    await forgetChannel(2)
    expect((await readChannel(7, 2)).rows).toEqual([])
    await clearMessageCache()
    expect((await readChannel(7, 1)).rows).toEqual([])
  })

  it("trims a channel to the cap, dropping the oldest", async () => {
    const rows = Array.from({ length: MAX_PER_CHANNEL + 5 }, (_, i) => msg(i + 1))
    await storeMessages(7, rows)
    const kept = await readChannel(7, 1, MAX_PER_CHANNEL + 10)
    expect(kept.rows.length).toBe(MAX_PER_CHANNEL)
    expect(kept.rows[0].id).toBe(6)
  })
})
