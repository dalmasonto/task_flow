/// Keep a read fresh on a surface that has no realtime group: call `refresh`
/// every `everyMs` while the tab is visible, and at once when it becomes
/// visible or the window regains focus. Hidden tabs do nothing.
import { useEffect, useRef } from "react"

export function useAutoRefresh(refresh: () => void, everyMs: number, enabled = true): void {
  const latest = useRef(refresh)
  useEffect(() => {
    latest.current = refresh
  }, [refresh])
  useEffect(() => {
    if (!enabled) return
    const run = () => {
      if (document.visibilityState === "visible") latest.current()
    }
    const iv = setInterval(run, everyMs)
    document.addEventListener("visibilitychange", run)
    window.addEventListener("focus", run)
    return () => {
      clearInterval(iv)
      document.removeEventListener("visibilitychange", run)
      window.removeEventListener("focus", run)
    }
  }, [everyMs, enabled])
}
