import { describe, expect, it } from "vitest"

import { machineFormError, profileSlug, startFormError } from "./remote-logic"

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
