import { describe, expect, it } from "vitest"

import { appOfRoute, appsOf, isAppSlug, layoutForApp, mergeAppLayout, routesInApp, slugifyApp } from "./design-apps"
import { moveRoute, normalizeLayout, type LayoutDoc } from "./design-layout"
import { sandboxUrl, type RouteEntry } from "./design-api"

const route = (path: string, app?: string | null): RouteEntry => ({ path, file: "", title: path, ...(app !== undefined ? { app } : {}) })
const ALL = ["/", "/pricing", "/admin/", "/admin/users", "/admin/billing"]
const ADMIN = ["/admin/", "/admin/users", "/admin/billing"]
const MAIN = ["/", "/pricing"]

const doc = (over: Partial<LayoutDoc> = {}): LayoutDoc => ({
  view: "rows",
  routeOrder: ["/pricing", "/", "/admin/billing", "/admin/", "/admin/users"],
  groups: [
    { id: "g1", name: "Marketing", routes: ["/", "/pricing"] },
    { id: "g2", name: "Admin area", routes: ["/admin/users", "/admin/billing"] },
    { id: "g3", name: "Empty", routes: [] },
  ],
  pageLabels: { "/pricing": "Plans", "/admin/users": "People" },
  edges: [
    { id: "e1", from: "/", to: "/pricing" },
    { id: "e2", from: "/admin/", to: "/admin/users" },
  ],
  positions: { "/": { x: 1, y: 1 }, "/admin/": { x: 9, y: 9 } },
  apps: [{ slug: "admin", name: "Admin" }],
  ...over,
})

describe("app routes", () => {
  it("reads the app off a route, preferring the manifest's", () => {
    expect(appOfRoute("/admin/users")).toBe("admin")
    expect(appOfRoute("/admin/")).toBe("admin")
    expect(appOfRoute("/pricing")).toBeNull()
    expect(appOfRoute("/")).toBeNull()
    expect(appOfRoute(route("/admin/users", null))).toBeNull()
    expect(routesInApp(ALL, "admin")).toEqual(ADMIN)
    expect(routesInApp(ALL, null)).toEqual(MAIN)
  })

  it("checks and makes slugs the way the server does", () => {
    expect(isAppSlug("user-app")).toBe(true)
    expect(isAppSlug("Admin")).toBe(false)
    expect(isAppSlug("preview")).toBe(false)
    expect(slugifyApp(" User app! ")).toBe("user-app")
  })

  it("lists the default app, then listed apps in order, then unlisted ones with pages", () => {
    const apps = appsOf([route("/"), route("/admin/"), route("/shop/cart")], [{ slug: "site", name: "Website" }, { slug: "admin", name: "Admin" }])
    expect(apps.map((a) => [a.slug, a.name, a.pages])).toEqual([
      [null, "Main", 1],
      ["site", "Website", 0],
      ["admin", "Admin", 1],
      ["shop", "shop", 1],
    ])
  })
})

describe("one app's view of the layout", () => {
  it("hides groups that only hold other apps' pages, keeps empty ones", () => {
    expect(layoutForApp(doc(), MAIN).groups.map((g) => g.id)).toEqual(["g1", "g3"])
    expect(layoutForApp(doc(), ADMIN).groups.map((g) => g.id)).toEqual(["g2", "g3"])
  })
})

describe("mergeAppLayout", () => {
  it("a reorder in one app keeps every other app's order", () => {
    const prev = doc()
    // In the admin view: move /admin/users up one (what the panel does).
    const edited = moveRoute(layoutForApp(prev, ADMIN), "/admin/users", -1, ADMIN)
    const merged = mergeAppLayout(prev, edited, ADMIN, ALL)
    expect(merged.routeOrder).toEqual(["/pricing", "/", "/admin/billing", "/admin/users", "/admin/"])
  })

  it("keeps other apps' groups and members, and honours deletes in this app", () => {
    const prev = doc({ groups: [...doc().groups, { id: "g4", name: "Mixed", routes: ["/", "/admin/billing"] }] })
    const view = layoutForApp(prev, MAIN)
    // Delete "Empty", drop "/" from Mixed, leave Marketing.
    const edited: LayoutDoc = { ...view, groups: view.groups.filter((g) => g.id !== "g3").map((g) => (g.id === "g4" ? { ...g, routes: [] } : g)) }
    const merged = mergeAppLayout(prev, edited, MAIN, ALL)
    const byId = Object.fromEntries(merged.groups.map((g) => [g.id, g.routes]))
    expect(byId.g1).toEqual(["/", "/pricing"])
    expect(byId.g2).toEqual(["/admin/users", "/admin/billing"]) // another app's group: untouched
    expect(byId.g4).toEqual(["/admin/billing"]) // its admin member survives
    expect("g3" in byId).toBe(false) // the delete stands
  })

  it("takes labels, positions and arrows for this app from the edit, the rest from before", () => {
    const prev = doc()
    const edited: LayoutDoc = {
      ...layoutForApp(prev, MAIN),
      pageLabels: { "/": "Home" }, // /pricing's label cleared, / labelled
      positions: { "/": { x: 5, y: 5 } },
      edges: [], // the main-app arrow removed
    }
    const merged = mergeAppLayout(prev, edited, MAIN, ALL)
    expect(merged.pageLabels).toEqual({ "/admin/users": "People", "/": "Home" })
    expect(merged.positions).toEqual({ "/admin/": { x: 9, y: 9 }, "/": { x: 5, y: 5 } })
    expect(merged.edges).toEqual([{ id: "e2", from: "/admin/", to: "/admin/users" }])
    expect(merged.apps).toEqual([{ slug: "admin", name: "Admin" }])
  })

  it("normalizeLayout carries the app list through a save", () => {
    expect(normalizeLayout({ view: "rows", routeOrder: [], groups: [], pageLabels: {}, apps: [{ slug: "admin", name: "Admin" }, { bad: 1 }] }).apps).toEqual([
      { slug: "admin", name: "Admin" },
    ])
  })
})

describe("sandboxUrl", () => {
  it("keeps an app home's slash and trims any other", () => {
    expect(sandboxUrl("tok", "/admin/")).toMatch(/\/s\/tok\/admin\/$/)
    expect(sandboxUrl("tok", "/admin/users")).toMatch(/\/s\/tok\/admin\/users$/)
    // One segment with a slash IS an app home; deeper, the slash goes.
    expect(sandboxUrl("tok", "/admin/users/")).toMatch(/\/s\/tok\/admin\/users$/)
    expect(sandboxUrl("tok", "/")).toMatch(/\/s\/tok$/)
  })
})
