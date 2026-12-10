import { describe, expect, it } from "vitest"

import { headerRowsError, machineFormError, profileSlug, startFormError } from "./remote-logic"

describe("profileSlug", () => {
  it("takes the profile segment off an agent identifier", () => {
    expect(profileSlug("agent:2:x:main")).toBe("main")
    expect(profileSlug("agent:2:abc:reviewer-1")).toBe("reviewer-1")
    expect(profileSlug(null)).toBe("")
    expect(profileSlug("")).toBe("")
    expect(profileSlug("agent:2:x:Bad Slug")).toBe("")
  })
})

describe("machineFormError", () => {
  const ok = { name: "VPS-1", base_url: "https://vps.example.test:8799", auth_header: "X-Taskflow-Machine-Token" }
  it("accepts a clean form", () => {
    expect(machineFormError(ok)).toBeNull()
    expect(machineFormError({ ...ok, auth_header: "" })).toBeNull()
  })
  it("names the first problem", () => {
    expect(machineFormError({ ...ok, name: " " })).toContain("name")
    expect(machineFormError({ ...ok, base_url: "ftp://x.test" })).toContain("http(s)")
    expect(machineFormError({ ...ok, base_url: "https://x.test/a b" })).toContain("http(s)")
    expect(machineFormError({ ...ok, auth_header: "Bad Header!" })).toContain("header")
  })
})

describe("startFormError", () => {
  it("requires a profile slug and a command", () => {
    expect(startFormError({ profile: "main", command: "claude --go" })).toBeNull()
    expect(startFormError({ profile: "Bad Slug", command: "claude" })).not.toBeNull()
    expect(startFormError({ profile: "main", command: " " })).not.toBeNull()
  })
})


describe("headerRowsError", () => {
  const row = (name: string, value = "", stored = false) => ({ key: Math.random(), name, value, stored })
  it("accepts a gateway's pair, and a stored value left blank", () => {
    expect(headerRowsError([row("CF-Access-Client-Id", "id"), row("CF-Access-Client-Secret", "", true)], "X-Taskflow-Machine-Token")).toBeNull()
  })
  it("refuses what the server refuses", () => {
    expect(headerRowsError([row("X-New")], "X")).toMatch(/needs a value/)
    expect(headerRowsError([row("Host", "h")], "X")).toMatch(/set by TaskFlow/)
    expect(headerRowsError([row("X-A", "1"), row("x-a", "2")], "X")).toMatch(/twice/)
    expect(headerRowsError([row("X-Taskflow-Machine-Token", "1")], "X-Taskflow-Machine-Token")).toMatch(/twice/)
    expect(headerRowsError([row("Bad Name", "1")], "X")).toMatch(/plain HTTP/)
    expect(headerRowsError([row("X-A", "a\nb")], "X")).toMatch(/one line/)
  })
})
