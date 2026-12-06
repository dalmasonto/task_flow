import { describe, expect, it } from "vitest"

import { assignableRoles, mayRemove, orgErrorMessage, pickOrg } from "./org-logic"

describe("assignableRoles", () => {
  it("an owner may give any role, to anyone", () => {
    expect(assignableRoles("owner", "owner")).toEqual(["owner", "admin", "member", "billing"])
    expect(assignableRoles("owner", null)).toContain("owner")
  })
  it("an admin may not grant owner, nor touch an owner", () => {
    expect(assignableRoles("admin", "member")).toEqual(["admin", "member", "billing"])
    expect(assignableRoles("admin", null)).not.toContain("owner")
    expect(assignableRoles("admin", "owner")).toEqual([])
  })
  it("members and billing manage nobody", () => {
    expect(assignableRoles("member", "member")).toEqual([])
    expect(assignableRoles("billing", null)).toEqual([])
  })
})

describe("mayRemove", () => {
  it("anyone may leave", () => {
    expect(mayRemove("member", 7, 7, "member")).toBe(true)
  })
  it("managers remove others, but only an owner removes an owner", () => {
    expect(mayRemove("admin", 1, 2, "member")).toBe(true)
    expect(mayRemove("admin", 1, 2, "owner")).toBe(false)
    expect(mayRemove("owner", 1, 2, "owner")).toBe(true)
    expect(mayRemove("member", 1, 2, "billing")).toBe(false)
  })
})

describe("pickOrg", () => {
  const orgs = [
    { id: 1, personal: true },
    { id: 2, personal: false },
    { id: 3, personal: false },
  ]
  it("prefers the asked-for org, then the last used, then the first shared one", () => {
    expect(pickOrg(orgs, 3, 1)?.id).toBe(3)
    expect(pickOrg(orgs, 99, 1)?.id).toBe(1)
    expect(pickOrg(orgs, null, null)?.id).toBe(2)
    expect(pickOrg([orgs[0]], null, null)?.id).toBe(1)
    expect(pickOrg([], 1, 1)).toBeNull()
  })
})

describe("orgErrorMessage", () => {
  it("names a known code, else falls back with the status", () => {
    expect(orgErrorMessage("last_owner", 409, "x")).toMatch(/at least one owner/)
    expect(orgErrorMessage(undefined, 500, "Couldn't load")).toBe("Couldn't load (500).")
  })
})
