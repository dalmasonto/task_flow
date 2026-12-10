/// #1190: pinned projects for quick switching, in the v3 shell.
///
/// A pin is a per-device preference (like the sidebar's fold state): the ids
/// live in localStorage and a tiny module store shares them between the
/// header pin toggle, the switcher popover and the floating stack, so pinning
/// in one place updates the others immediately.
///
/// The sidebar's arrangement is unchanged (dalmas: the current code sidebar
/// is correct; the design mockup's is behind). Pins only ADD affordances:
/// a pin button in the existing top bar, a pin toggle per switcher row,
/// pinned-first ordering in the switcher, and a floating quick-switch stack
/// on wider screens.
import { useSyncExternalStore } from "react"

export const PINNED_PROJECTS_KEY = "v3.pinnedProjects"

let cache: string[] | null = null
const listeners = new Set<() => void>()

/** Parse a stored pin list defensively: anything malformed is "no pins". */
export function parsePinnedIds(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((v): v is string => typeof v === "string" && v.length > 0))]
  } catch {
    return []
  }
}

function load(): string[] {
  if (cache) return cache
  try {
    cache = parsePinnedIds(localStorage.getItem(PINNED_PROJECTS_KEY))
  } catch {
    cache = []
  }
  return cache
}

function store(ids: string[]): void {
  cache = ids
  try {
    localStorage.setItem(PINNED_PROJECTS_KEY, JSON.stringify(ids))
  } catch {
    /* private mode: pins last for this visit only */
  }
  for (const fn of listeners) fn()
}

/** Pure toggle on an id list: pinned → unpinned and back, order preserved. */
export function togglePinnedId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((p) => p !== id) : [...ids, id]
}

/** Pinned projects first (in pin order), the rest in their original order. */
export function orderPinnedFirst<T extends { id: string }>(projects: readonly T[], pinnedIds: readonly string[]): T[] {
  const byId = new Map(projects.map((p) => [p.id, p]))
  const pinned = pinnedIds.flatMap((id) => {
    const p = byId.get(id)
    return p ? [p] : []
  })
  const pinnedSet = new Set(pinned.map((p) => p.id))
  return [...pinned, ...projects.filter((p) => !pinnedSet.has(p.id))]
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function usePinnedProjects(): { pinnedIds: string[]; isPinned: (id: string) => boolean; togglePin: (id: string) => void } {
  const pinnedIds = useSyncExternalStore(subscribe, load, load)
  return {
    pinnedIds,
    isPinned: (id) => pinnedIds.includes(id),
    togglePin: (id) => store(togglePinnedId(load(), id)),
  }
}
