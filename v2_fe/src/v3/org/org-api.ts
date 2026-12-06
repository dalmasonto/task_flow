/// #1111 / #1133: the organisation API (Stage A): orgs, members, invites.
/// Licence, seats billing, spend and the audit log have no backend yet.
import { API_BASE_URL, withBearer } from "@/lib/auth-api"

import { orgErrorMessage, type OrgRole } from "./org-logic"

export type Org = {
  id: number
  name: string
  slug: string
  /// A user's own one-person org, made for them automatically.
  personal: boolean
  created_at: string | null
  my_role: OrgRole
}

export type OrgDetail = Org & {
  seats_used: number
  /// Every project linked to the org, including ones you can't open.
  project_count: number
  /// Only the linked projects YOU can open (by project membership).
  projects: { id: number; name: string; slug: string }[]
}

export type OrgMember = {
  user: number
  username: string | null
  email: string | null
  role: OrgRole
  joined_at: string | null
  last_login: string | null
}

export type OrgInvite = {
  id: number
  org: number
  email: string
  role: OrgRole
  status: "pending" | "accepted" | "revoked"
  invited_by: number | null
  expires_at: string
  sent_at: string
  created_at: string | null
}

const base = `${API_BASE_URL}/api/taskflow/orgs`

async function call<T>(path: string, init: RequestInit = {}, fallback = "Something went wrong"): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.body) headers.set("content-type", "application/json")
  const res = await fetch(`${base}${path}`, withBearer({ ...init, headers }))
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string; reason?: string } | null
    throw new Error(orgErrorMessage(body?.error, res.status, body?.reason ?? fallback))
  }
  return (res.status === 204 ? undefined : await res.json()) as T
}

export const listMyOrgs = (signal?: AbortSignal) =>
  call<{ results: Org[] }>("", { signal }, "Couldn't load your organisations").then((r) => r.results)

export const getOrg = (org: number, signal?: AbortSignal) => call<OrgDetail>(`/${org}`, { signal }, "Couldn't load the organisation")

export const renameOrg = (org: number, name: string) =>
  call<Org>(`/${org}`, { method: "PATCH", body: JSON.stringify({ name }) }, "Couldn't rename the organisation")

export const listOrgMembers = (org: number, signal?: AbortSignal) =>
  call<{ results: OrgMember[]; seats_used: number }>(`/${org}/members`, { signal }, "Couldn't load the members")

export const setOrgRole = (org: number, user: number, role: OrgRole) =>
  call<{ user: number; role: OrgRole }>(`/${org}/members/${user}`, { method: "PATCH", body: JSON.stringify({ role }) }, "Couldn't change the role")

export const removeOrgMember = (org: number, user: number) =>
  call<void>(`/${org}/members/${user}`, { method: "DELETE" }, "Couldn't remove them")

export const listOrgInvites = (org: number, signal?: AbortSignal) =>
  call<{ results: OrgInvite[] }>(`/${org}/invites`, { signal }, "Couldn't load the invites").then((r) => r.results)

export const inviteToOrg = (org: number, email: string, role: OrgRole) =>
  call<OrgInvite>(`/${org}/invites`, { method: "POST", body: JSON.stringify({ email, role }) }, "Couldn't send the invite")

export const resendOrgInvite = (org: number, id: number) =>
  call<unknown>(`/${org}/invites/${id}/resend`, { method: "POST" }, "Couldn't resend the invite")

export const revokeOrgInvite = (org: number, id: number) =>
  call<unknown>(`/${org}/invites/${id}`, { method: "DELETE" }, "Couldn't revoke the invite")
