/// #1111: the organisation rules the pages need, kept pure so they're tested.
/// They mirror the server's (taskflow-orgs views.rs); the server still decides.

export type OrgRole = "owner" | "admin" | "member" | "billing"

export const ORG_ROLES: OrgRole[] = ["owner", "admin", "member", "billing"]

export const ORG_ROLE_LABEL: Record<OrgRole, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  billing: "Billing",
}

export const ORG_ROLE_HINT: Record<OrgRole, string> = {
  owner: "Everything, including the licence and deleting the organisation.",
  admin: "Manages people, settings and agents.",
  member: "Works in the projects they're added to.",
  billing: "Sees the licence, seats and spend. No project access.",
}

/// Owners and admins manage people, invites and settings.
export const manages = (role: OrgRole | null | undefined) => role === "owner" || role === "admin"

/// The roles `mine` may give, to someone who now has `theirs` (null: a new
/// invite). Only an owner may grant the owner role or change an owner's role.
export function assignableRoles(mine: OrgRole, theirs: OrgRole | null): OrgRole[] {
  if (!manages(mine)) return []
  if (mine === "owner") return ORG_ROLES
  if (theirs === "owner") return []
  return ORG_ROLES.filter((r) => r !== "owner")
}

/// May `mine` (user `me`) remove the member `target` with `theirs`? Anyone may
/// leave; managers remove others; only an owner removes an owner. Keeping one
/// owner is the server's check (`last_owner`): it needs the full roster.
export function mayRemove(mine: OrgRole, me: number, target: number, theirs: OrgRole): boolean {
  if (me === target) return true
  if (!manages(mine)) return false
  return theirs !== "owner" || mine === "owner"
}

/// Which org a page shows: the one asked for, else the last one used, else
/// your first shared (non-personal) org, else your personal one.
export function pickOrg<O extends { id: number; personal: boolean }>(orgs: O[], wanted: number | null, last: number | null): O | null {
  return (
    orgs.find((o) => o.id === wanted) ??
    orgs.find((o) => o.id === last) ??
    orgs.find((o) => !o.personal) ??
    orgs[0] ??
    null
  )
}

const MESSAGES: Record<string, string> = {
  not_an_org_admin: "Only the organisation's owners and admins can do that.",
  owner_only: "Only an owner can give or change the owner role.",
  last_owner: "An organisation needs at least one owner. Make someone else owner first.",
  already_a_member: "They're already a member.",
  already_invited: "There's already a pending invite for that email.",
  too_many_invites: "Too many invites sent recently. Try again later.",
  too_many_pending: "Too many invites are pending. Revoke some first.",
  resent_too_soon: "That invite was just sent. Wait a few minutes before resending.",
  not_found: "Not found, or you're not in that organisation.",
  changed: "It changed meanwhile. Reload and try again.",
}

/// A person-readable message for an org API error code.
export function orgErrorMessage(code: string | undefined, status: number, fallback: string): string {
  return (code && MESSAGES[code]) || `${fallback} (${status}).`
}
