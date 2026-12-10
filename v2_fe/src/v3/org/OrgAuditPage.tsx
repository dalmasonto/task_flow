/// Organisation audit log (design: org-audit.html), honestly: there is no
/// organisation-level audit backend yet. Access, key and spend events are
/// recorded per project today, so this page points at each linked project's
/// own Activity instead of inventing a merged log. The unified, exportable
/// org audit trail comes with the Companies backend (#36).
import { useNavigate } from "react-router-dom"

import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"

import { useWorkspace } from "../workspace"
import type { OrgDetail } from "./org-api"
import { OrgFrame } from "./OrgFrame"

function AuditBody({ org }: { org: OrgDetail }) {
  const { chooseProject } = useWorkspace()
  const navigate = useNavigate()
  const openActivity = (projectId: number) => {
    chooseProject(String(projectId))
    navigate("/v3/activity")
  }
  return (
    <>
      <p className="max-w-2xl text-sm text-muted-foreground">
        Every action that changes access, keys or spend is recorded today — per project, in each project&apos;s
        Activity. A single organisation-wide, exportable audit log has no backend yet (#36); until then, start from a
        project below.
      </p>
      {org.projects.length === 0 ? (
        <Empty className="mt-6 border border-dashed">
          <EmptyHeader>
            <EmptyTitle>No projects you can open</EmptyTitle>
            <EmptyDescription>Projects linked to this organisation (and open to you) keep their activity here.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ul className="mt-6 divide-y divide-border rounded-xl border border-border bg-card">
          {org.projects.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="truncate font-medium">{p.name}</p>
                <p className="truncate font-mono text-xs text-muted-foreground">{p.slug}</p>
              </div>
              <Button size="sm" variant="outline" onClick={() => openActivity(p.id)}>
                Activity
              </Button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

export function OrgAuditPage() {
  return (
    <OrgFrame tab="audit" title="Organisation audit log">
      {(org) => <AuditBody org={org} />}
    </OrgFrame>
  )
}
