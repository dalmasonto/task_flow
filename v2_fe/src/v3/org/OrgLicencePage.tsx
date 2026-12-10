/// Organisation hosting (design: org-licence.html), honestly: the software
/// is MIT open source and free; hosted instances (we run the API, the org
/// pays VPS + maintenance) have no backend yet. What is real is the seat
/// count (people in the organisation, from Members); seats are counted, not
/// limited or billed, and agents never take one. Hosting requests and
/// invoices come with the Companies/billing work (#36).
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
          <p className="text-xs font-medium text-muted-foreground">Software</p>
          <p className="mt-1 text-2xl font-semibold">Open source (MIT)</p>
          <p className="mt-1 text-xs text-muted-foreground">Free to use and distribute, commercially or not. No licence to buy.</p>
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
          <EmptyTitle>Hosting not connected</EmptyTitle>
          <EmptyDescription>
            Hosted instances — we run the API, you cover VPS + maintenance — have no backend yet; they come with
            the Companies/billing work (#36). Until then this organisation is self-hosted and unbilled; seats above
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
    <OrgFrame tab="licence" title="Organisation hosting">
      {(org) => <LicenceBody org={org} />}
    </OrgFrame>
  )
}
