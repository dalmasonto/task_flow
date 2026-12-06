/// Organisation members (design: org-members.html), on the #1133 org API:
/// people and their org roles, role changes, removal, and email invites.
/// Owners and admins see the roster; anyone may leave.
import { useCallback, useEffect, useState, type FormEvent } from "react"
import { useNavigate } from "react-router-dom"
import { toast } from "sonner"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"

import { useLivenessNow } from "@/hooks/use-liveness-now"

import { timeAgo } from "../lib/time"
import { useWorkspace } from "../workspace"
import {
  inviteToOrg,
  listOrgInvites,
  listOrgMembers,
  removeOrgMember,
  resendOrgInvite,
  revokeOrgInvite,
  setOrgRole,
  type OrgDetail,
  type OrgInvite,
  type OrgMember,
} from "./org-api"
import { assignableRoles, manages, mayRemove, ORG_ROLE_HINT, ORG_ROLE_LABEL, type OrgRole } from "./org-logic"
import { OrgFrame } from "./OrgFrame"

const err = (e: unknown) => toast.error(e instanceof Error ? e.message : String(e))

function RoleSelect({ value, options, onChange, label }: { value: OrgRole; options: OrgRole[]; onChange: (r: OrgRole) => void; label: string }) {
  const items = Object.fromEntries(options.map((r) => [r, ORG_ROLE_LABEL[r]]))
  return (
    <Select items={items} value={value} onValueChange={(v) => v && onChange(v as OrgRole)}>
      <SelectTrigger className="h-8 w-32" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((r) => (
          <SelectItem key={r} value={r}>
            {ORG_ROLE_LABEL[r]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function Roster({ org, me, reloadOrg }: { org: OrgDetail; me: number; reloadOrg: () => void }) {
  const navigate = useNavigate()
  const [members, setMembers] = useState<OrgMember[] | null>(null)
  const [invites, setInvites] = useState<OrgInvite[]>([])
  const [removing, setRemoving] = useState<OrgMember | null>(null)
  const [email, setEmail] = useState("")
  const [role, setRole] = useState<OrgRole>("member")
  const [sending, setSending] = useState(false)
  const canManage = manages(org.my_role)
  const now = useLivenessNow()

  const [version, setVersion] = useState(0)
  const load = useCallback(() => setVersion((v) => v + 1), [])

  useEffect(() => {
    if (!canManage) return
    let live = true
    Promise.all([listOrgMembers(org.id), listOrgInvites(org.id)]).then(([m, i]) => {
      if (!live) return
      setMembers(m.results)
      setInvites(i.filter((x) => x.status === "pending"))
    }, err)
    return () => {
      live = false
    }
  }, [org.id, canManage, version])

  const changeRole = async (m: OrgMember, next: OrgRole) => {
    try {
      await setOrgRole(org.id, m.user, next)
      toast.success(`${m.username ?? "They"} ${m.user === me ? "are" : "is"} now ${ORG_ROLE_LABEL[next].toLowerCase()}`)
      load()
      if (m.user === me) reloadOrg()
    } catch (e) {
      err(e)
    }
  }

  const remove = async (m: OrgMember) => {
    try {
      await removeOrgMember(org.id, m.user)
      setRemoving(null)
      if (m.user === me) {
        toast.success(`You left ${org.name}`)
        navigate("/v3/org", { replace: true })
        return reloadOrg()
      }
      toast.success(`Removed ${m.username ?? "them"}`)
      load()
      reloadOrg()
    } catch (e) {
      setRemoving(null)
      err(e)
    }
  }

  const invite = async (e: FormEvent) => {
    e.preventDefault()
    if (!email.trim()) return
    setSending(true)
    try {
      await inviteToOrg(org.id, email.trim(), role)
      toast.success(`Invite sent to ${email.trim()}`)
      setEmail("")
      load()
    } catch (e) {
      err(e)
    } finally {
      setSending(false)
    }
  }

  const self: OrgMember = { user: me, username: "you", email: null, role: org.my_role, joined_at: null, last_login: null }
  const confirmDialog = (
    <AlertDialog open={removing != null} onOpenChange={(open) => !open && setRemoving(null)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{removing?.user === me ? `Leave ${org.name}?` : `Remove ${removing?.username ?? "this member"}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {removing?.user === me
              ? "You lose the organisation's role. Project memberships are separate and stay as they are."
              : "They lose their organisation role. Their project memberships are separate and stay as they are."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => removing && void remove(removing)}>
            {removing?.user === me ? "Leave" : "Remove"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  if (!canManage) {
    return (
      <div className="rounded-xl border border-border bg-card p-4">
        <p className="text-sm">
          You're a <strong>{ORG_ROLE_LABEL[org.my_role].toLowerCase()}</strong> here. Only owners and admins see the member list and send invites.
        </p>
        <Button size="sm" variant="outline" className="mt-3" onClick={() => setRemoving(self)}>
          Leave organisation
        </Button>
        {confirmDialog}
      </div>
    )
  }

  if (!members) {
    return (
      <div className="flex justify-center py-16 text-muted-foreground">
        <Spinner />
      </div>
    )
  }

  const inviteRoles = assignableRoles(org.my_role, null)
  return (
    <>
      <section aria-labelledby="org-members">
        <h2 id="org-members" className="text-sm font-medium">
          {members.length} {members.length === 1 ? "member" : "members"}
        </h2>
        <ul className="mt-3 divide-y divide-border rounded-xl border border-border bg-card">
          {members.map((m) => {
            const options = assignableRoles(org.my_role, m.role)
            return (
              <li key={m.user} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">
                    {m.username ?? `User ${m.user}`} {m.user === me ? <Badge variant="outline">You</Badge> : null}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {m.email ?? ""}
                    {m.last_login ? ` · last seen ${timeAgo(m.last_login, now)}` : ""}
                  </p>
                </div>
                {options.length ? (
                  <RoleSelect value={m.role} options={options} onChange={(r) => r !== m.role && void changeRole(m, r)} label={`Role of ${m.username ?? m.user}`} />
                ) : (
                  <span className="w-32 text-sm text-muted-foreground" title={ORG_ROLE_HINT[m.role]}>
                    {ORG_ROLE_LABEL[m.role]}
                  </span>
                )}
                {mayRemove(org.my_role, me, m.user, m.role) ? (
                  <Button size="sm" variant="ghost" onClick={() => setRemoving(m)}>
                    {m.user === me ? "Leave" : "Remove"}
                  </Button>
                ) : (
                  <span className="w-[4.5rem]" />
                )}
              </li>
            )
          })}
        </ul>
      </section>

      <section className="mt-8" aria-labelledby="org-invite">
        <h2 id="org-invite" className="text-sm font-medium">
          Invite someone
        </h2>
        <form onSubmit={invite} className="mt-3 flex flex-wrap items-center gap-2">
          <Input type="email" required placeholder="name@company.com" value={email} onChange={(e) => setEmail(e.target.value)} className="w-72" aria-label="Email" />
          <RoleSelect value={role} options={inviteRoles} onChange={setRole} label="Role for the invite" />
          <Button size="sm" type="submit" disabled={sending || !email.trim()}>
            {sending ? <Spinner /> : null}
            Send invite
          </Button>
        </form>
        <p className="mt-2 text-xs text-muted-foreground">{ORG_ROLE_HINT[role]}</p>

        {invites.length ? (
          <ul className="mt-4 divide-y divide-border rounded-xl border border-border bg-card">
            {invites.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate">{i.email}</p>
                  <p className="text-xs text-muted-foreground">
                    {ORG_ROLE_LABEL[i.role]} · sent {timeAgo(i.sent_at, now)}
                  </p>
                </div>
                <Button size="sm" variant="ghost" onClick={() => resendOrgInvite(org.id, i.id).then(() => toast.success("Invite resent"), err)}>
                  Resend
                </Button>
                <Button size="sm" variant="ghost" onClick={() => revokeOrgInvite(org.id, i.id).then(load, err)}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
      {confirmDialog}
    </>
  )
}

export function OrgMembersPage() {
  const { currentUser } = useWorkspace()
  return (
    <OrgFrame tab="members" title="Members">
      {(org, reload) => (currentUser ? <Roster key={org.id} org={org} me={currentUser.id} reloadOrg={reload} /> : null)}
    </OrgFrame>
  )
}
