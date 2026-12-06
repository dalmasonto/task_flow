/// The shell every organisation page shares: title, tabs, switcher, and the
/// loading / error / no-organisation states, so each page only draws its body.
import type { ReactNode } from "react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Spinner } from "@/components/ui/spinner"

import { V3Shell } from "../shell/V3Shell"
import type { OrgDetail } from "./org-api"
import { OrgNav, type OrgTab } from "./OrgNav"
import { useOrg } from "./use-org"

export function OrgFrame({ tab, title, actions, children }: { tab: OrgTab; title: string; actions?: (org: OrgDetail) => ReactNode; children: (org: OrgDetail, reload: () => void) => ReactNode }) {
  const { orgs, org, error, loading, choose, reload } = useOrg()
  return (
    <V3Shell title={org ? `${title} · ${org.name}` : title} actions={org && actions ? actions(org) : undefined} width="max-w-5xl">
      <OrgNav active={tab} orgs={orgs} current={org?.id ?? null} onChoose={choose} />
      <div className="mt-6">
        {error ? (
          <Alert variant="destructive">
            <AlertDescription className="flex items-center justify-between gap-3">
              {error}
              <Button size="sm" variant="outline" onClick={reload}>
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        ) : loading || (orgs?.length && !org) ? (
          <div className="flex justify-center py-16 text-muted-foreground">
            <Spinner />
          </div>
        ) : !org ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>You're not in an organisation</EmptyTitle>
              <EmptyDescription>Accept an invite from an organisation's owner or admin, and it shows here.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          children(org, reload)
        )}
      </div>
    </V3Shell>
  )
}
