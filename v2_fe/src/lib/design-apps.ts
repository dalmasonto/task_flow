/// #1061: several apps in one design project (a landing site, an admin, a user
/// app). The Design page shows ONE app at a time, but the layout document
/// (order, groups, labels, arrows, positions) is one file for all of them. The
/// canvas and panels edit it through a view filtered to the app on screen, and
/// every save goes through `mergeAppLayout` so the other apps' arrangement is
/// never touched. The server's rules live in taskflow-design `manifest.rs`.
import { resolveRouteOrder, type LayoutApp, type LayoutDoc } from "@/lib/design-layout"
import type { RouteEntry } from "@/lib/design-api"

export type { LayoutApp }
/// An app to show in the switcher; the default app (pages at `/` and
/// `/<page>`) has `slug` null.
export type DesignApp = { slug: string | null; name: string; pages: number }

export const RESERVED_APPS = ["preview", "f"]
export const DEFAULT_APP_NAME = "Main"

/// The server's rule: lowercase letters, digits, `-`, `_`, starting with a
/// letter or digit, and not reserved.
export function isAppSlug(slug: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(slug) && !RESERVED_APPS.includes(slug)
}

/// A slug from a name people type: "User app" → "user-app".
export function slugifyApp(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 40)
}

/// The app a route is in: `/admin/` and `/admin/users` → "admin", `/` and
/// `/pricing` → null. Prefers the manifest's own `app` when present.
export function appOfRoute(route: string | RouteEntry): string | null {
  if (typeof route !== "string" && route.app !== undefined) return route.app ?? null
  const path = typeof route === "string" ? route : route.path
  const m = /^\/([a-z0-9][a-z0-9_-]*)\/(.*)$/.exec(path)
  return m && isAppSlug(m[1]) ? m[1] : null
}

/// An app's home route.
export const appHome = (slug: string | null) => (slug ? `/${slug}/` : "/")

/// Every app to offer in the switcher: the default app first, then the listed
/// apps in their order, then any app that has pages but isn't listed (named by
/// its slug). Each with its page count.
export function appsOf(routes: RouteEntry[], listed: LayoutApp[] = []): DesignApp[] {
  const count = new Map<string | null, number>()
  for (const r of routes) count.set(appOfRoute(r), (count.get(appOfRoute(r)) ?? 0) + 1)
  const out: DesignApp[] = [{ slug: null, name: DEFAULT_APP_NAME, pages: count.get(null) ?? 0 }]
  const seen = new Set<string>()
  for (const a of listed) {
    if (seen.has(a.slug)) continue
    seen.add(a.slug)
    out.push({ slug: a.slug, name: a.name, pages: count.get(a.slug) ?? 0 })
  }
  for (const slug of count.keys()) {
    if (slug && !seen.has(slug)) {
      seen.add(slug)
      out.push({ slug, name: slug, pages: count.get(slug) ?? 0 })
    }
  }
  return out
}

/// The routes of one app (null: the default app).
export function routesInApp<R extends string | RouteEntry>(routes: R[], app: string | null): R[] {
  return routes.filter((r) => appOfRoute(r) === app)
}

/// A group belongs to OTHER apps when it has pages and none of them are in
/// this app. An empty group shows in every app.
function isOtherAppGroup(routes: string[], app: Set<string>): boolean {
  return routes.length > 0 && !routes.some((r) => app.has(r))
}

/// The layout as one app's screens see it: groups that only hold other apps'
/// pages are left out (everything else is keyed by route and filtered by the
/// readers already).
export function layoutForApp(doc: LayoutDoc, appRoutes: string[]): LayoutDoc {
  const app = new Set(appRoutes)
  return { ...doc, groups: doc.groups.filter((g) => !isOtherAppGroup(g.routes, app)) }
}

const pick = <T,>(rec: Record<string, T> | undefined, keep: (route: string) => boolean): Record<string, T> =>
  Object.fromEntries(Object.entries(rec ?? {}).filter(([route]) => keep(route)))

/// Put an edit made in one app's view back into the whole document.
///
/// - order: this app's pages take the edited order, in the slots they held in
///   the full order; every other page keeps its place;
/// - groups: the edited groups, each keeping its other-app members; groups that
///   only hold other apps' pages are kept as they were;
/// - labels, positions, arrows: this app's from the edit, the rest as before;
/// - view and apps: from the edit (apps falling back to before).
export function mergeAppLayout(prev: LayoutDoc, next: LayoutDoc, appRoutes: string[], allRoutes: string[]): LayoutDoc {
  const app = new Set(appRoutes)
  const inApp = (r: string) => app.has(r)
  const notInApp = (r: string) => !app.has(r)

  const fullOrder = resolveRouteOrder(prev, allRoutes)
  const appOrder = resolveRouteOrder(next, appRoutes)
  let i = 0
  const routeOrder = fullOrder.map((r) => (inApp(r) ? (appOrder[i++] ?? r) : r))

  const prevById = new Map(prev.groups.map((g) => [g.id, g]))
  const edited = next.groups.map((g) => ({
    ...g,
    routes: [...g.routes.filter(inApp), ...(prevById.get(g.id)?.routes.filter(notInApp) ?? [])],
  }))
  const editedIds = new Set(edited.map((g) => g.id))
  const untouched = prev.groups.filter((g) => !editedIds.has(g.id) && isOtherAppGroup(g.routes, app))

  const merged: LayoutDoc = {
    ...next,
    routeOrder,
    groups: [...edited, ...untouched],
    pageLabels: { ...pick(prev.pageLabels, notInApp), ...pick(next.pageLabels, inApp) },
    apps: next.apps ?? prev.apps,
  }
  if (prev.positions || next.positions) {
    merged.positions = { ...pick(prev.positions, notInApp), ...pick(next.positions, inApp) }
  }
  if (prev.edges || next.edges) {
    const touchesOther = (e: { from: string; to: string }) => notInApp(e.from) || notInApp(e.to)
    merged.edges = [...(prev.edges ?? []).filter(touchesOther), ...(next.edges ?? []).filter((e) => !touchesOther(e))]
  }
  return merged
}
