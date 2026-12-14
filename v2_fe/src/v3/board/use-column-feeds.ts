/// Each board column pages ON ITS OWN, by its flat status and the board's
/// filter, so its count is the server's and "load more" fetches that
/// column's next page, never another status's.
///
/// Unfiltered, page 1 of every status already came with the board slice
/// (App's per-status pages, also cached locally), so nothing is fetched until
/// "load more". With a filter, page 1 of each status is fetched (debounced)
/// and the counts follow the filter.
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { TaskStatus } from "../lib/task-status"
import { useWorkspace } from "../workspace"
import { filterIsActive, filterParams, serverCounts, type BoardFilter } from "./board-logic"

type Feed = { count: number | null; page: number; pageSize: number; loading: boolean }

/// The backend's paginator size (backend/src/main.rs), until a response says.
const DEFAULT_PAGE = 25
const DEBOUNCE_MS = 300

export function useColumnFeeds(kinds: TaskStatus[], filter: BoardFilter) {
  const { board, currentUser, live } = useWorkspace()
  const me = currentUser?.id ?? null
  const filtered = filterIsActive(filter) && serverCounts(filter)
  // The params' signature, not the object: a new filter object with the same
  // meaning mustn't refetch.
  const sig = useMemo(() => JSON.stringify(filterParams(filter, me)), [filter, me])
  const kindsSig = kinds.join(",")
  const project = live?.project.id ?? null
  const [feeds, setFeeds] = useState<{ key: string; byKind: Partial<Record<TaskStatus, Feed>> }>({ key: "", byKind: {} })
  const key = `${project}|${sig}`
  const current = feeds.key === key ? feeds.byKind : {}
  const sigRef = useRef(key)
  useEffect(() => {
    sigRef.current = key
  }, [key])

  const patch = useCallback(
    (k: string, kind: TaskStatus, f: Partial<Feed>) =>
      setFeeds((cur) => {
        const base = cur.key === k ? cur.byKind : {}
        const prev = base[kind] ?? { count: null, page: 1, pageSize: DEFAULT_PAGE, loading: false }
        return { key: k, byKind: { ...base, [kind]: { ...prev, ...f } } }
      }),
    [],
  )

  const fetchPage = useCallback(
    (kind: TaskStatus, page: number) => {
      const k = key
      patch(k, kind, { loading: true })
      board
        .fetchTasks({ ...JSON.parse(sig), status: kind }, page)
        .then(({ count, pageSize }) => {
          if (sigRef.current === k) patch(k, kind, { count, page, pageSize, loading: false })
        })
        .catch(() => {
          if (sigRef.current === k) patch(k, kind, { loading: false })
        })
    },
    // board.fetchTasks changes with the workspace; the key pins what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, sig, patch],
  )

  // A filter: page 1 of every visible column under it. Re-read when the
  // board's totals move (#1523), so filtered counts follow task changes too.
  const totalsSig = JSON.stringify(board.statusCounts ?? null)
  useEffect(() => {
    if (!filtered || project == null) return
    const t = setTimeout(() => {
      for (const kind of kindsSig.split(",") as TaskStatus[]) fetchPage(kind, 1)
    }, DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [filtered, project, kindsSig, fetchPage, totalsSig])

  /// The column's total (null = not known), and whether more pages exist,
  /// given how many of its rows are loaded and match.
  const stat = (kind: TaskStatus, loaded: number) => {
    const f = current[kind]
    // #1523: unfiltered, the workspace's totals win: they follow every task
    // change, where a page's own count is as old as that page.
    const count = filtered ? (f?.count ?? null) : (board.statusCounts?.[kind] ?? f?.count ?? null)
    return { count, more: count != null && loaded < count, loading: !!f?.loading, pending: filtered && f?.count == null }
  }
  const loadMore = (kind: TaskStatus, loaded: number) => {
    const f = current[kind]
    if (f?.loading) return
    const size = f?.pageSize ?? DEFAULT_PAGE
    // The page after what's loaded (rows can also arrive by realtime).
    fetchPage(kind, Math.max((f?.page ?? 1) + 1, Math.floor(loaded / size) + 1))
  }
  return { stat, loadMore }
}
