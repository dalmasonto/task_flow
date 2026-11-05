/// #1081 phase 1: chat messages kept in IndexedDB, so opening a channel paints
/// what this browser already has and only asks the server for what is newer.
///
/// A cache, never the truth: every row also goes through the workspace like
/// before, and anything here can be dropped (sign-out, schema bump, quota) with
/// no effect beyond a slower first paint. Rows are keyed per USER, so a shared
/// browser never shows one person's DMs to the next.

import Dexie, { type Table } from "dexie"

import type { TaskflowAgentMessage, TaskflowMessageAttachment } from "@/api/client"

type CachedMessage = {
  userId: number
  channel: number
  id: number
  createdAt: string
  row: TaskflowAgentMessage
  attachments: TaskflowMessageAttachment[]
}

/// Most messages kept per channel; the oldest beyond this are trimmed.
export const MAX_PER_CHANNEL = 2000

class MessageCacheDb extends Dexie {
  messages!: Table<CachedMessage, [number, number, number]>
  constructor() {
    super("taskflow_message_cache")
    // Bump the version (with a new store definition) to drop and refill the
    // cache when the stored shape changes — never migrate a cache.
    this.version(1).stores({ messages: "[userId+channel+id], userId" })
  }
}

let db: MessageCacheDb | null | undefined
function cacheDb(): MessageCacheDb | null {
  if (db !== undefined) return db
  try {
    db = typeof indexedDB === "undefined" ? null : new MessageCacheDb()
  } catch {
    db = null
  }
  return db
}

export type CachedPage = { rows: TaskflowAgentMessage[]; attachments: TaskflowMessageAttachment[] }

const EMPTY: CachedPage = { rows: [], attachments: [] }

function toPage(entries: CachedMessage[]): CachedPage {
  return { rows: entries.map((e) => e.row), attachments: entries.flatMap((e) => e.attachments) }
}

/// The newest `limit` cached messages of a channel, oldest first. Optionally
/// only those older than `beforeId` (scroll-up served from the cache).
export async function readChannel(
  userId: number,
  channel: number,
  limit = 50,
  beforeId?: number
): Promise<CachedPage> {
  const d = cacheDb()
  if (!d) return EMPTY
  try {
    const upper = beforeId === undefined ? Dexie.maxKey : beforeId
    const entries = await d.messages
      .where("[userId+channel+id]")
      .between([userId, channel, Dexie.minKey], [userId, channel, upper], true, false)
      .reverse()
      .limit(limit)
      .toArray()
    return toPage(entries.reverse())
  } catch {
    return EMPTY
  }
}

/// Store server rows (saved ones only: optimistic sends have no id) with the
/// attachments that belong to them. Later writes win, so an edit replaces.
export async function storeMessages(
  userId: number,
  rows: TaskflowAgentMessage[],
  attachments: TaskflowMessageAttachment[] = []
): Promise<void> {
  const d = cacheDb()
  if (!d || !rows.length) return
  const byMessage = new Map<number, TaskflowMessageAttachment[]>()
  for (const a of attachments) {
    const list = byMessage.get(a.message) ?? []
    list.push(a)
    byMessage.set(a.message, list)
  }
  try {
    await d.messages.bulkPut(
      rows
        .filter((row) => typeof row.id === "number" && row.id > 0)
        .map((row) => ({
          userId,
          channel: row.channel,
          id: row.id,
          createdAt: row.created_at ?? "",
          row,
          attachments: byMessage.get(row.id) ?? [],
        }))
    )
    for (const channel of new Set(rows.map((r) => r.channel))) await trimChannel(d, userId, channel)
  } catch {
    /* quota or a closed DB: the cache just stays behind */
  }
}

async function trimChannel(d: MessageCacheDb, userId: number, channel: number) {
  const range = d.messages.where("[userId+channel+id]").between([userId, channel, Dexie.minKey], [userId, channel, Dexie.maxKey])
  const count = await range.count()
  if (count <= MAX_PER_CHANNEL) return
  const oldest = await range.limit(count - MAX_PER_CHANNEL).primaryKeys()
  await d.messages.bulkDelete(oldest)
}

/// The newest cached message of a channel: where "newer than" starts.
export async function newestCached(userId: number, channel: number): Promise<TaskflowAgentMessage | null> {
  const d = cacheDb()
  if (!d) return null
  try {
    const last = await d.messages
      .where("[userId+channel+id]")
      .between([userId, channel, Dexie.minKey], [userId, channel, Dexie.maxKey])
      .last()
    return last?.row ?? null
  } catch {
    return null
  }
}

/// A message deleted on the server (realtime) must not come back on reload.
export async function forgetMessage(messageId: number): Promise<void> {
  const d = cacheDb()
  if (!d) return
  try {
    // A scan, bounded by the per-channel cap; deletes are rare.
    await d.messages.filter((m) => m.id === messageId).delete()
  } catch {
    /* best effort */
  }
}

/// A channel removed on the server takes its cached messages with it.
export async function forgetChannel(channel: number): Promise<void> {
  const d = cacheDb()
  if (!d) return
  try {
    await d.messages.filter((m) => m.channel === channel).delete()
  } catch {
    /* best effort */
  }
}

/// Sign-out: nothing of this user's chat stays in the browser.
export async function clearMessageCache(): Promise<void> {
  const d = cacheDb()
  if (!d) return
  try {
    await d.messages.clear()
  } catch {
    /* best effort */
  }
}
