/// Organisation agents (design: org-agents.html), honestly: agents today
/// belong to ONE project — their key, capabilities and spend stay per
/// project — so there is no cross-project roster, cap or spend rollup to
/// show yet. What is real: this organisation's projects, each opening its
/// own Agents & keys page. The shared pool + organisation budget wait for
/// the Companies backend (#36).
import { useNavigate } from "react-router-dom"

import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"

import { useWorkspace } from "../workspace"
import type { OrgDetail } from "./org-api"
import { OrgFrame } from "./OrgFrame"

function AgentsBody({ org }: { org: OrgDetail }) {
  const { chooseProject } = useWorkspace()
  const navigate = useNavigate()
  const open = (projectId: number, to: string) => {
    chooseProject(String(projectId))
    navigate(to)
  }
  return (
    <>
      <p className="max-w-2xl text-sm text-muted-foreground">
        Every agent works in one project: its key and capabilities stay per project, and so does its reported spend. An
        organisation-wide agent pool with cross-project caps has no backend yet — it comes with the Companies work
        (#36). Until then, each project&apos;s Agents &amp; keys page is where its agents live.
      </p>
      {org.projects.length === 0 ? (
        <Empty className="mt-6 border border-dashed">
          <EmptyHeader>
            <EmptyTitle>No projects you can open</EmptyTitle>
            <EmptyDescription>Projects linked to this organisation (and open to you) list their agents here.</EmptyDescription>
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
              <Button size="sm" variant="outline" onClick={() => open(p.id, "/v3/api-keys")}>
                Agents &amp; keys
              </Button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

export function OrgAgentsPage() {
  return (
    <OrgFrame tab="agents" title="Organisation agents">
      {(org) => <AgentsBody org={org} />}
    </OrgFrame>
  )
}
