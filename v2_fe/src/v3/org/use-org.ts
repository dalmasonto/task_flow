/// #1111: the organisation a page shows. `?org=<id>` picks one; otherwise the
/// last one used in this browser, else your first shared org (see pickOrg).
import { useCallback, useEffect, useState } from "react"
import { useSearchParams } from "react-router-dom"

import { getOrg, listMyOrgs, type Org, type OrgDetail } from "./org-api"
import { pickOrg } from "./org-logic"

const LAST_KEY = "taskflow.v3.org"

function readLast(): number | null {
  try {
    const n = Number(localStorage.getItem(LAST_KEY))
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

export function useOrg() {
  const [params, setParams] = useSearchParams()
  const wanted = Number(params.get("org")) || null
  const [orgs, setOrgs] = useState<Org[] | null>(null)
  const [org, setOrg] = useState<OrgDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    const ac = new AbortController()
    ;(async () => {
      const list = await listMyOrgs(ac.signal)
      setOrgs(list)
      const chosen = pickOrg(list, wanted, readLast())
      if (!chosen) return setOrg(null)
      try {
        localStorage.setItem(LAST_KEY, String(chosen.id))
      } catch {
        /* private window: not remembered */
      }
      setOrg(await getOrg(chosen.id, ac.signal))
      setError(null)
    })().catch((e: unknown) => {
      if (!ac.signal.aborted) setError(e instanceof Error ? e.message : String(e))
    })
    return () => ac.abort()
  }, [wanted, version])

  const choose = useCallback(
    (id: number) =>
      setParams((p) => {
        const next = new URLSearchParams(p)
        next.set("org", String(id))
        return next
      }),
    [setParams],
  )
  const reload = useCallback(() => setVersion((v) => v + 1), [])

  return { orgs, org, error, loading: orgs === null && !error, choose, reload }
}
