/// Organisation overview (design: org.html), on the #1133 org API: your role,
/// seats in use, the org's projects (the ones you can open are listed). Spend,
/// the licence card and recent audit entries wait for their backend.
import { useNavigate } from "react-router-dom"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"

import { useWorkspace } from "../workspace"
import { ORG_ROLE_HINT, ORG_ROLE_LABEL } from "./org-logic"
import { OrgFrame } from "./OrgFrame"

function Stat({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="bg-card p-4">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
      {hint ? <p className="mt-1 text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  )
}

export function OrgPage() {
  const { chooseProject } = useWorkspace()
  const navigate = useNavigate()
  return (
    <OrgFrame tab="overview" title="Organisation">
      {(org) => {
        const hidden = org.project_count - org.projects.length
        return (
          <>
            <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-3">
              <Stat label="Your role" value={ORG_ROLE_LABEL[org.my_role]} hint={ORG_ROLE_HINT[org.my_role]} />
              <Stat label="Seats in use" value={org.seats_used} hint="People in the organisation." />
              <Stat label="Projects" value={org.project_count} hint={hidden > 0 ? `${hidden} you're not a member of.` : undefined} />
            </div>

            <section className="mt-8" aria-labelledby="org-projects">
              <div className="flex items-center gap-2">
                <h2 id="org-projects" className="text-sm font-medium">
                  Projects
                </h2>
                {org.personal ? <Badge variant="outline">Personal</Badge> : null}
              </div>
              {org.projects.length === 0 ? (
                <Empty className="mt-3 border border-dashed">
                  <EmptyHeader>
                    <EmptyTitle>No projects you can open</EmptyTitle>
                    <EmptyDescription>
                      {org.project_count > 0
                        ? "This organisation's projects only open for their members. Ask a project's owner to add you."
                        : "Projects linked to this organisation show here."}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <ul className="mt-3 divide-y divide-border rounded-xl border border-border bg-card">
                  {org.projects.map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-3 px-4 py-3">
                      <div className="min-w-0">
                        <p className="truncate font-medium">{p.name}</p>
                        <p className="truncate font-mono text-xs text-muted-foreground">{p.slug}</p>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          chooseProject(String(p.id))
                          navigate("/v3/board")
                        }}
                      >
                        Open board
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )
      }}
    </OrgFrame>
  )
}
