/// Server thumbnails for the canvas (design page performance, 2026-12-06).
///
/// Every board without a live iframe shows a picture. The server renders each
/// screen once per version and hands back an image url, so this device does no
/// rendering at all: that is what lets a phone open 150 screens. Boards ask
/// here; calls made within 50 ms go out as ONE request, screens still being
/// rendered are re-asked every 2 s (for at most 3 minutes), and a server with
/// no renderer is remembered as `unavailable`, which sends the canvas back to
/// its in-browser capture.
///
/// A url is held with the STAMP it was asked under: when a board's stamp moves
/// (the page was edited) the old picture is not shown and the board asks again.
import { fetchThumbnails } from "@/lib/design-api"
import { mediaUrlFromKey } from "@/lib/media-items"

const BATCH_MS = 50
const POLL_MS = 2000
const GIVE_UP_MS = 3 * 60 * 1000
const CHUNK = 200

type Want = { project: number; route: string; device: string; theme: string; stamp: string; since: number; rank: number }

const itemKey = (route: string, device: string, theme: string) => `${route}|${device}|${theme}`
const fullKey = (project: number, route: string, device: string, theme: string) => `${project}|${itemKey(route, device, theme)}`

let urls = new Map<string, { url: string; stamp: string }>()
let queued = new Map<string, Want>()
let pending = new Map<string, Want>()
let unavailable = new Set<number>()
let listeners = new Set<() => void>()
let flushTimer: ReturnType<typeof setTimeout> | null = null
let pollTimer: ReturnType<typeof setTimeout> | null = null

const notify = () => listeners.forEach((l) => l())

export function subscribeThumbs(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function thumbUrl(project: number, route: string, device: string, theme: string, stamp: string): string | null {
  const hit = urls.get(fullKey(project, route, device, theme))
  return hit && hit.stamp === stamp ? hit.url : null
}

export function serverUnavailable(project: number): boolean {
  return unavailable.has(project)
}

/// Ask for one screen's picture. `rank` is its distance order from the view's
/// centre (0 = nearest): each request goes out nearest-first, and a screen
/// already waiting is asked again when a pan changes its rank, which moves it
/// to the front of the server's queue.
export function requestThumb(project: number, route: string, device: string, theme: string, stamp: string, rank = 0): void {
  if (unavailable.has(project)) return
  const key = fullKey(project, route, device, theme)
  if (urls.get(key)?.stamp === stamp) return
  const waiting = pending.get(key) ?? queued.get(key)
  if (waiting?.stamp === stamp) {
    if (waiting.rank === rank) return
    waiting.rank = rank
    if (queued.has(key)) return
  }
  queued.set(key, { project, route, device, theme, stamp, since: waiting?.stamp === stamp ? waiting.since : Date.now(), rank })
  flushTimer ??= setTimeout(() => {
    flushTimer = null
    void send([...queued.values()].sort((a, b) => a.rank - b.rank))
    queued = new Map()
  }, BATCH_MS)
}

async function send(wants: Want[]): Promise<void> {
  const byProject = new Map<number, Want[]>()
  for (const w of wants) byProject.set(w.project, [...(byProject.get(w.project) ?? []), w])
  for (const [project, list] of byProject) {
    for (let i = 0; i < list.length; i += CHUNK) {
      const chunk = list.slice(i, i + CHUNK)
      let answer: Awaited<ReturnType<typeof fetchThumbnails>>
      try {
        answer = await fetchThumbnails(project, chunk.map(({ route, device, theme }) => ({ route, device, theme })))
      } catch {
        continue // a failed request: the boards keep their placeholder and ask again on their next render
      }
      if (answer.unavailable) unavailable.add(project)
      const stillPending = new Set(answer.pending)
      for (const w of chunk) {
        const key = fullKey(w.project, w.route, w.device, w.theme)
        const url = answer.ready[itemKey(w.route, w.device, w.theme)]
        if (url) {
          urls.set(key, { url: mediaUrlFromKey(url), stamp: w.stamp })
          pending.delete(key)
        } else if (stillPending.has(itemKey(w.route, w.device, w.theme)) && Date.now() - w.since < GIVE_UP_MS) {
          pending.set(key, w)
        } else {
          pending.delete(key)
        }
      }
    }
  }
  notify()
  schedulePoll()
}

function schedulePoll() {
  if (pollTimer || pending.size === 0) return
  pollTimer = setTimeout(() => {
    pollTimer = null
    void send([...pending.values()].sort((a, b) => a.rank - b.rank))
  }, POLL_MS)
}

/** Test-only: forget everything. */
export function __resetThumbs(): void {
  urls = new Map()
  queued = new Map()
  pending = new Map()
  unavailable = new Set()
  listeners = new Set()
  if (flushTimer) clearTimeout(flushTimer)
  if (pollTimer) clearTimeout(pollTimer)
  flushTimer = null
  pollTimer = null
}
