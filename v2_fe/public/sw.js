// Local-first cache, stage 5: the app shell offline. Data never comes from
// here (it is in IndexedDB, see src/lib/local-cache.ts); this only keeps the
// page and its built assets so a reload with no connection still opens.
//
// - Navigations: network first (a new deploy shows on the next load), the
//   last good copy when offline.
// - /assets/*: content-hashed, so cache first; trimmed to the newest 300.
//   Matched ignoring Vary: module scripts send Origin, the cached copies didn't.
// - Everything else (API, realtime, media, oauth, other origins): untouched.
const SHELL = "taskflow-shell-v1"
const ASSETS = "taskflow-assets-v1"
const KEEP = new Set([SHELL, ASSETS])
const BYPASS = /^\/(api|oauth|media|realtime|landing)(\/|$)/

// The first visit loads before this worker controls the page, so nothing of
// it went through "fetch": take the shell now, and the assets that page
// already loaded when it posts them ({type: "cache-assets", urls}).
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.add("/index.html"))
      .catch(() => {})
      .then(() => self.skipWaiting())
  )
})
self.addEventListener("message", (event) => {
  const data = event.data
  if (data?.type !== "cache-assets" || !Array.isArray(data.urls)) return
  const urls = data.urls.filter((u) => {
    try {
      const url = new URL(u, self.location.origin)
      return url.origin === self.location.origin && url.pathname.startsWith("/assets/")
    } catch {
      return false
    }
  })
  event.waitUntil(caches.open(ASSETS).then((c) => Promise.all(urls.map((u) => c.match(u, { ignoreVary: true }).then((hit) => hit || c.add(u).catch(() => {}))))))
})
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n.startsWith("taskflow-") && !KEEP.has(n)).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  )
})

async function trim(cache, max) {
  const keys = await cache.keys()
  await Promise.all(keys.slice(0, Math.max(0, keys.length - max)).map((k) => cache.delete(k)))
}

self.addEventListener("fetch", (event) => {
  const req = event.request
  if (req.method !== "GET") return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin || BYPASS.test(url.pathname)) return

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone()
            void caches.open(SHELL).then((c) => c.put("/index.html", copy))
          }
          return res
        })
        .catch(() => caches.open(SHELL).then((c) => c.match("/index.html", { ignoreVary: true })).then((r) => r ?? Response.error()))
    )
    return
  }

  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.open(ASSETS).then((cache) =>
        cache.match(req, { ignoreVary: true }).then(
          (hit) =>
            hit ??
            fetch(req).then((res) => {
              if (res.ok) void cache.put(req, res.clone()).then(() => trim(cache, 300))
              return res
            })
        )
      )
    )
  }
})
