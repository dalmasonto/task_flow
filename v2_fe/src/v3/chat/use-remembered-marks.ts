/// #1511: my archive / favorite marks from the last room summary, kept in
/// IndexedDB (Dexie `meta`, per user and project) and used until the real
/// summary loads. The summary arrives a debounce and a request after the chat
/// list could paint; with nothing to go on until then, archived chats were
/// drawn in the main list and then pulled out.
///
/// IndexedDB reads are async, so `ready` is false for the few milliseconds the
/// read takes: callers hold their list until then instead of painting it
/// unmarked.
import { useEffect, useMemo, useState } from "react"

import { marksOf, type ChannelMark, type RoomSummary } from "@/lib/chat-summary-api"
import { loadMeta, saveMeta } from "@/lib/local-cache"

type Marks = Record<string, ChannelMark>

export const marksKey = (project: number) => `channel-marks:${project}`

/// The remembered marks as a stand-in summary (marks only: stale counts would
/// draw badges for messages already read).
export function marksAsSummary(marks: Marks | null): RoomSummary[] | null {
  if (!marks) return null
  return Object.entries(marks)
    .filter(([, mark]) => mark === "favorite" || mark === "archived")
    .map(([channel, my_mark]) => ({ channel: Number(channel), is_design: false, archived: false, unread: 0, mentions: 0, my_mark, last: null }))
}

/// `summary` is the live room summary (null until it loads). Returns the
/// summary to use for MARKS — the live one, else the remembered one — and
/// whether the remembered read has answered. Saves the live marks as they come.
export function useRememberedMarks(userId: number | null, project: number | null, summary: RoomSummary[] | null): { ready: boolean; marks: RoomSummary[] | null } {
  const scope = userId != null && project != null ? `${userId}:${project}` : null
  const [loaded, setLoaded] = useState<{ scope: string; marks: Marks | null } | null>(null)

  useEffect(() => {
    if (userId == null || project == null) return
    let alive = true
    const mine = `${userId}:${project}`
    void loadMeta<Marks>(userId, marksKey(project))
      .catch(() => null)
      .then((marks) => (alive ? setLoaded({ scope: mine, marks }) : undefined))
    return () => {
      alive = false
    }
  }, [userId, project])

  useEffect(() => {
    if (userId == null || project == null || !summary) return
    void saveMeta(userId, marksKey(project), marksOf(summary))
  }, [userId, project, summary])

  const remembered = loaded && loaded.scope === scope ? loaded.marks : null
  const stand = useMemo(() => marksAsSummary(remembered), [remembered])
  return { ready: summary != null || (loaded != null && loaded.scope === scope), marks: summary ?? stand }
}
