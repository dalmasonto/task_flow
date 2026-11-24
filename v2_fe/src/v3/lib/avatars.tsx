/// People's profile photos, for every avatar in v3 (chat, member lists, the
/// sidebar, the dashboard): one request per project
/// (`GET /api/taskflow/projects/{id}/avatars`), turned into a name → URL map
/// that ActorAvatar reads, so call sites that only know a name still get the
/// photo. Initials remain the fallback (no photo, an older server, a failed
/// image).
import { useEffect, useMemo, useState, type ReactNode } from "react"

import { API_BASE_URL, withBearer } from "@/lib/auth-api"

import { AvatarContext, EMPTY_AVATARS as EMPTY, type Avatars } from "./avatar-context"

const cache = new Map<number, Promise<{ user: number; avatar_url: string }[]>>()
function loadAvatars(project: number) {
  let p = cache.get(project)
  if (!p) {
    p = fetch(`${API_BASE_URL}/api/taskflow/projects/${project}/avatars`, withBearer())
      .then((r) => (r.ok ? r.json() : { avatars: [] }))
      .then((b: { avatars?: { user: number; avatar_url: string }[] }) => b.avatars ?? [])
      .catch(() => {
        cache.delete(project)
        return []
      })
    cache.set(project, p)
  }
  return p
}

const absoluteMedia = (url: string) => (url.startsWith("/") ? `${API_BASE_URL}${url}` : url)

export function AvatarProvider({ project, members, me, children }: { project: number | null; members: { user: number | null; display_name: string }[]; me: { id: number; username: string } | null; children: ReactNode }) {
  const [rows, setRows] = useState<{ project: number; list: { user: number; avatar_url: string }[] } | null>(null)
  useEffect(() => {
    if (project == null) return
    let alive = true
    // One request per project per session, shared by every mount.
    void loadAvatars(project).then((list) => alive && setRows({ project, list }))
    return () => {
      alive = false
    }
  }, [project])
  const value = useMemo<Avatars>(() => {
    if (!rows || rows.project !== project) return EMPTY
    const byUser = new Map(rows.list.map((r) => [r.user, absoluteMedia(r.avatar_url)]))
    const byName = new Map<string, string>()
    for (const m of members) if (m.user != null && byUser.has(m.user)) byName.set(m.display_name, byUser.get(m.user)!)
    if (me && byUser.has(me.id)) byName.set(me.username, byUser.get(me.id)!)
    return { byName, byUser }
  }, [rows, project, members, me])
  return <AvatarContext.Provider value={value}>{children}</AvatarContext.Provider>
}
