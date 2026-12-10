/// Organisation licence (design: org-licence.html), honestly: there is no
/// licence or billing backend yet. What is real is the seat count (people
/// in the organisation, from Members); seats are counted, not limited or
/// billed, and agents never take one. Declarations, commercial requests
/// and invoices come with the Companies/billing work (#36).
import { Link } from "react-router-dom"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"

import type { OrgDetail } from "./org-api"
import { OrgFrame } from "./OrgFrame"

function LicenceBody({ org }: { org: OrgDetail }) {
  return (
    <>
      <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-3">
        <div className="bg-card p-4">
          <p className="text-xs font-medium text-muted-foreground">Plan</p>
          <p className="mt-1 text-2xl font-semibold">None configured</p>
          <p className="mt-1 text-xs text-muted-foreground">No licence or billing is connected for this organisation.</p>
        </div>
        <div className="bg-card p-4">
          <p className="text-xs font-medium text-muted-foreground">Seats in use</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums">{org.seats_used}</p>
          <p className="mt-1 text-xs text-muted-foreground">People in the organisation. Agents never take a seat.</p>
        </div>
        <div className="bg-card p-4">
          <p className="text-xs font-medium text-muted-foreground">Invoices</p>
          <p className="mt-1 text-2xl font-semibold">None</p>
          <p className="mt-1 text-xs text-muted-foreground">Nothing has been billed.</p>
        </div>
      </div>

      <Empty className="mt-8 border border-dashed">
        <EmptyHeader>
          <EmptyTitle>No licence declaration yet</EmptyTitle>
          <EmptyDescription>
            A noncommercial declaration, a commercial licence request and invoices have no backend yet — they come with
            the Companies/billing work (#36). Until then this organisation runs unlicensed and unbilled; seats above
            are a count, not a limit.
          </EmptyDescription>
        </EmptyHeader>
        <div className="flex flex-wrap gap-2">
          <Badge variant="outline">Backend needed</Badge>
          <Button size="sm" variant="outline" render={<Link to="/v3/org-members" />} nativeButton={false}>
            Manage people
          </Button>
        </div>
      </Empty>
    </>
  )
}

export function OrgLicencePage() {
  return (
    <OrgFrame tab="licence" title="Organisation licence">
      {(org) => <LicenceBody org={org} />}
    </OrgFrame>
  )
}
