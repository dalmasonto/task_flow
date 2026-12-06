import { useEffect, useState } from "react"

import { peekDbRoom } from "@/lib/db-api"

/// The project's database room id, or null when it has none (looked up once
/// per project, without creating one).
const dbRoomCache = new Map<number, Promise<number | null>>()

export function useDbRoomId(projectId: number | null | undefined): number | null {
  const [id, setId] = useState<number | null>(null)
  useEffect(() => {
    if (!projectId) return
    let live = true
    let p = dbRoomCache.get(projectId)
    if (!p) {
      p = peekDbRoom(projectId).catch(() => null)
      dbRoomCache.set(projectId, p)
    }
    void p.then((v) => {
      if (live) setId(v)
    })
    return () => {
      live = false
    }
  }, [projectId])
  return projectId ? id : null
}
