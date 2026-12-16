/// #1576: what happens in projects OTHER than the open one.
///
/// App's single stream joins only the open project's groups in full. The shell
/// still needs two cross-project facts: agents waiting on me anywhere, and the
/// unread totals in the tab title. Those used to be polled every 20 s / 30 s.
/// Now the stream also joins every other project's prompts, messages and read
/// cursor groups (all id-only, so nothing private is broadcast), and those
/// events land here instead of in the open workspace. The shell re-reads
/// on a tick, not on a timer.
import { useEffect, useState } from "react"

export type CrossProjectKind = "prompts" | "messages"

/// Suffix → kind. Suffixes are a contract with backend/src/realtime.rs (see
/// realtimeGroupSuffixes); read cursors move the unread totals, so they count
/// as `messages`.
const KIND_BY_SUFFIX: Record<string, CrossProjectKind> = {
  prompts: "prompts",
  messages: "messages",
  read_cursors: "messages",
}

export const CROSS_PROJECT_SUFFIXES = Object.keys(KIND_BY_SUFFIX)

/// The groups to join for the projects that are NOT open.
export function crossProjectGroups(projectIds: readonly number[], openProject: number | null): string[] {
  return projectIds
    .filter((id) => id !== openProject)
    .flatMap((id) => CROSS_PROJECT_SUFFIXES.map((suffix) => `project:${id}:${suffix}`))
}

/// Which kind a stream channel (`project:7:prompts`) belongs to, if any.
export function crossProjectKindOf(channel: string): CrossProjectKind | null {
  return KIND_BY_SUFFIX[channel.slice(channel.lastIndexOf(":") + 1)] ?? null
}

/// A busy project sends many events. Re-reads run at most once per window,
/// with a trailing tick so the last event in a burst is never missed.
export const CROSS_PROJECT_THROTTLE_MS = 3_000

const ticks: Record<CrossProjectKind, number> = { prompts: 0, messages: 0 }
const listeners = new Set<() => void>()
const lastFired: Record<CrossProjectKind, number> = { prompts: 0, messages: 0 }
const pending: Record<CrossProjectKind, ReturnType<typeof setTimeout> | null> = { prompts: null, messages: null }

function fire(kind: CrossProjectKind) {
  lastFired[kind] = Date.now()
  ticks[kind] += 1
  for (const l of listeners) {
    try {
      l()
    } catch {
      // one bad listener must not stop the others
    }
  }
}

export function publishCrossProject(kind: CrossProjectKind): void {
  if (pending[kind]) return
  const wait = lastFired[kind] + CROSS_PROJECT_THROTTLE_MS - Date.now()
  if (wait <= 0) return fire(kind)
  pending[kind] = setTimeout(() => {
    pending[kind] = null
    fire(kind)
  }, wait)
}

export function subscribeCrossProject(l: () => void): () => void {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

export function crossProjectTick(kind: CrossProjectKind): number {
  return ticks[kind]
}

/// A counter that moves whenever `kind` happened somewhere else: put it in an
/// effect's deps to re-read on it.
export function useCrossProjectTick(kind: CrossProjectKind): number {
  const [tick, setTick] = useState(ticks[kind])
  useEffect(() => subscribeCrossProject(() => setTick(ticks[kind])), [kind])
  return tick
}
