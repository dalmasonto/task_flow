/// #661: when a chat thread should follow new messages to the bottom.
///
/// The thread used to jump to the bottom whenever the message COUNT changed,
/// which yanked a reader who had scrolled up, both on a realtime arrival and on
/// fetching older history (a prepend changes the count too). These helpers look
/// at the TAIL instead: only messages appended after the last one the thread
/// had are "new".

/// Distance from the bottom, in px, still treated as "at the bottom": a reader
/// a few pixels off (rounding, a late-loading image) is still following.
export const AT_BOTTOM_SLACK_PX = 80

export const isAtBottom = (el: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">) =>
  el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_SLACK_PX

export type TailChange = {
  /// Messages appended after `prevLastId` (0 for none, a prepend, or a first load).
  appended: number
  /// One of them is the current user's own (`from === "user"`).
  ownAppended: boolean
}

/// What changed at the end of the thread since its last message was
/// `prevLastId`. A `prevLastId` no longer in the list means the last message was
/// swapped in place, which is an optimistic bubble acknowledged under its server
/// id, so it counts as one appended message.
export function tailChange(prevLastId: string | null, messages: readonly { id: string; from: string }[]): TailChange {
  const last = messages[messages.length - 1]
  if (prevLastId == null || !last || last.id === prevLastId) return { appended: 0, ownAppended: false }
  const index = messages.findIndex((m) => m.id === prevLastId)
  const added = index === -1 ? [last] : messages.slice(index + 1)
  return { appended: added.length, ownAppended: added.some((m) => m.from === "user") }
}

/// #1494 (v3 only): the read/unread boundary inside a loaded thread.
///
/// A message is *unread* for the viewer when it has a server id greater than
/// the snapshot of the viewer's read cursor taken when the room was opened,
/// it was not authored by the viewer (`from === "user"`), and it is posted
/// (pending/failed optimistic bubbles have no server id yet and never count).
/// Own messages past the cursor — sent from another device, say — are skipped,
/// matching `channelUnreadCount` in live-mappers.
export type UnreadBoundaryMessage = { id: string; from: string; status?: string }

const numericId = (id: string): number | null => {
  const n = Number(id)
  return /^\d+$/.test(id) && Number.isInteger(n) ? n : null
}

const isUnread = (m: UnreadBoundaryMessage, lastReadId: number): boolean => {
  if (m.from === "user") return false
  if (m.status != null && m.status !== "posted") return false
  const id = numericId(m.id)
  return id != null && id > lastReadId
}

/// Index of the first unread message, or -1 when everything loaded is read.
/// `lastReadId` of 0/null (never read) makes the first loaded message the
/// boundary.
export function firstUnreadIndex(messages: readonly UnreadBoundaryMessage[], lastReadId: number | null | undefined): number {
  const cursor = lastReadId ?? 0
  return messages.findIndex((m) => isUnread(m, cursor))
}

/// How many loaded messages are unread (after the cursor, not the viewer's own).
export function unreadCountFrom(messages: readonly UnreadBoundaryMessage[], lastReadId: number | null | undefined): number {
  const cursor = lastReadId ?? 0
  return messages.reduce((n, m) => (isUnread(m, cursor) ? n + 1 : n), 0)
}

/// The rendered window is the LAST `visibleCount` messages, so revealing a
/// boundary older than the window means growing it to reach back to (and one
/// message before) the boundary. Capped: a room missed for weeks should not
/// render its entire history at once — past the cap the divider falls back to
/// the top of the rendered window.
export const OPEN_AT_LAST_READ_WINDOW_CAP = 200
export function windowCountToRevealBoundary(
  messageCount: number,
  visibleCount: number,
  boundaryIndex: number,
  cap: number = OPEN_AT_LAST_READ_WINDOW_CAP,
): number {
  if (boundaryIndex < 0 || messageCount <= 0) return visibleCount
  const needed = messageCount - boundaryIndex + 1 // +1: one read message of context above the divider
  return Math.min(messageCount, Math.max(visibleCount, Math.min(needed, cap)))
}
