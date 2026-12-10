import { describe, expect, it } from "vitest"

import { legacyRedirect, safeNextPath, sectionOf, v3GatePath, v3RouteKind } from "./routes"

describe("v3RouteKind", () => {
  it("treats the landing, auth and docs as public", () => {
    for (const p of ["/", "/login", "/signup", "/docs", "/docs/getting-started", "/confirm-password/abc"]) {
      expect(v3RouteKind(p)).toBe("public")
    }
  })
  it("treats everything else as the app", () => {
    for (const p of ["/board", "/tasks/12", "/chat/63", "/loginx", "/docsx"]) expect(v3RouteKind(p)).toBe("app")
  })
})

describe("v3GatePath", () => {
  it("maps v3 surfaces onto the v2 routes the slice gates know", () => {
    expect(v3GatePath("/board")).toBe("/dashboard/board")
    expect(v3GatePath("/tasks/886")).toBe("/dashboard/board")
    expect(v3GatePath("/chat/63")).toBe("/dashboard/agents")
    expect(v3GatePath("/design")).toBe("/dashboard/design")
  })
  it("does not match on a bare prefix", () => {
    expect(v3GatePath("/boardroom")).toBe("/boardroom")
  })
  it("passes unmapped paths through", () => {
    expect(v3GatePath("/activity")).toBe("/activity")
  })
})

describe("safeNextPath", () => {
  it("honours in-app paths", () => {
    expect(safeNextPath("/chat/63", "/x")).toBe("/chat/63")
    expect(safeNextPath("/dashboard/usage?range=7d", "/x")).toBe("/dashboard/usage?range=7d")
  })
  it("refuses anything that leaves the app", () => {
    for (const n of ["//evil.com", "/\\evil.com", "https://evil.com", "evil.com", null, ""]) expect(safeNextPath(n, "/x")).toBe("/x")
  })
})

describe("v3GatePaths", () => {
  it("lets a page draw on several slices", async () => {
    const { v3GatePaths } = await import("./routes")
    expect(v3GatePaths("/agents/1")).toEqual(["/dashboard/api", "/dashboard/board", "/dashboard/design"])
    expect(v3GatePaths("/board")).toEqual(["/dashboard/board", "/dashboard/design"])
    expect(v3GatePaths("/media")).toEqual(["/dashboard/design"])
    expect(v3GatePaths("/project/workflow")).toEqual(["/dashboard/api", "/dashboard/board", "/dashboard/design"])
    expect(v3GatePaths("/project/settings")).toEqual(["/dashboard/api", "/dashboard/design"])
    // Public pages have no sidebar, so no channel list.
    expect(v3GatePaths("/login")).toEqual(["/login"])
    expect(v3GatePaths("/dashboard/usage")).toEqual(["/dashboard/api", "/dashboard/board", "/dashboard/design"])
  })
})

describe("legacyRedirect", () => {
  it("drops the old /v3 prefix", () => {
    expect(legacyRedirect("/v3")).toBe("/")
    expect(legacyRedirect("/v3/chat/63")).toBe("/chat/63")
    expect(legacyRedirect("/v3/tasks/12")).toBe("/tasks/12")
  })
  it("sends v2 dashboard pages to their v3 home", () => {
    expect(legacyRedirect("/dashboard/board")).toBe("/board")
    expect(legacyRedirect("/dashboard/agents/42")).toBe("/chat")
    expect(legacyRedirect("/dashboard/api/new")).toBe("/api-keys/new")
    expect(legacyRedirect("/dashboard/history")).toBe("/activity")
    expect(legacyRedirect("/dashboard/nope")).toBe("/dashboard")
  })
  it("leaves current paths alone", () => {
    for (const p of ["/", "/board", "/dashboard", "/dashboard/usage", "/v3x", "/account/profile"]) expect(legacyRedirect(p)).toBeNull()
  })
})

describe("sectionOf", () => {
  it("is the first segment, so rooms and tasks inside a page share it", () => {
    expect(sectionOf("/chat/channel-7")).toBe("/chat")
    expect(sectionOf("/chat")).toBe("/chat")
    expect(sectionOf("/tasks/12")).toBe("/tasks")
    expect(sectionOf("/")).toBe("/")
  })
})
