/// How many project invitations are waiting for ME (not the project's outgoing
/// invites). One shared store for the header bell, the account card and the
/// settings nav: fetched once, refreshed every minute and when the tab comes
/// back, and on demand after accepting or declining (`refreshMyInvites`).
import { useEffect, useSyncExternalStore } from "react"

import { fetchMyInvites } from "@/lib/taskflow-api"

const REFRESH_MS = 60_000

let count = 0
let fetchedAt = 0
let inFlight: Promise<void> | null = null
const listeners = new Set<() => void>()

function emit() {
  for (const l of listeners) l()
}

export function refreshMyInvites(): Promise<void> {
  if (inFlight) return inFlight
  inFlight = fetchMyInvites()
    .then((rows) => {
      const next = rows.filter((i) => i.status === "pending").length
      fetchedAt = Date.now()
      if (next !== count) {
        count = next
        emit()
      }
    })
    // A failed check keeps the last known count; the next tick retries.
    .catch(() => undefined)
    .finally(() => {
      inFlight = null
    })
  return inFlight
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/// Pending invitations for the signed-in person (0 until the first answer).
export function useMyInviteCount(): number {
  useEffect(() => {
    if (Date.now() - fetchedAt > REFRESH_MS) void refreshMyInvites()
    const timer = window.setInterval(() => void refreshMyInvites(), REFRESH_MS)
    const onVisible = () => document.visibilityState === "visible" && void refreshMyInvites()
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [])
  return useSyncExternalStore(subscribe, () => count, () => 0)
}
