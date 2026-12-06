/// #520: the version history of one page — list, preview, restore.
///
/// A two-pane viewer (Dalmas, 2026-12-06: versions were "not displayed well
/// for me to see anywhere"): the page's recent versions on the left, the one
/// you pick rendered on the right, in place.
///
/// - **The preview** renders the page AT THAT VERSION through the sandbox's
///   `?rev=`, so it comes back with the tokens and components of its time.
///   Showing an old page with today's tokens would show something that never
///   existed, which is the whole reason the revision rides along.
/// - **Restore** writes the old content back as a NEW version. Nothing is
///   destroyed by looking, and nothing is destroyed by restoring either: the
///   version being replaced stays in the list.
/// - The server keeps each page's newest `KEEP_VERSIONS_PER_PATH` (10).
import { useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"
import { ExternalLinkIcon, RotateCcwIcon, Trash2Icon } from "lucide-react"

import {
  fetchDesignVersions,
  restoreDesignVersion,
  sandboxUrl,
  type DesignFileVersionSummary,
} from "@/lib/design-api"

export function VersionHistoryDialog({
  open,
  onOpenChange,
  projectId,
  route,
  path,
  label,
  getSandboxToken,
  onRestored,
  pages,
  onPickPage,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: number
  /** The route this page serves — what a preview renders. */
  route: string
  /** The page file whose history this is (`pages/<name>.html`). */
  path: string
  label: string
  getSandboxToken: () => Promise<string>
  /** A restore landed: the surface refreshes its manifest (the realtime echo
   *  also remounts the boards, so this is only for the panel's own reads). */
  onRestored: () => void
  /** Every page, so the viewer can switch pages without closing. */
  pages: { route: string; label: string }[]
  onPickPage: (route: string) => void
}) {
  const [versions, setVersions] = useState<DesignFileVersionSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyVersion, setBusyVersion] = useState<number | null>(null)
  const [picked, setPicked] = useState<number | null>(null)
  const [token, setToken] = useState<string | null>(null)

  // Load on open. The parent keys this dialog by `path`, so another page's
  // history never shows here: a new path is a fresh mount with empty state.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    Promise.all([fetchDesignVersions(projectId, path), getSandboxToken()])
      .then(([rows, sandboxToken]) => {
        if (cancelled) return
        setVersions(rows)
        setToken(sandboxToken)
      })
      .catch((err: Error) => !cancelled && setError(err.message))
    return () => {
      cancelled = true
    }
  }, [open, projectId, path, getSandboxToken])

  const current = versions?.find((v) => !v.deleted)?.version
  // Until you pick one, the viewer shows the current version.
  const selected = versions?.find((v) => v.version === (picked ?? current)) ?? versions?.[0] ?? null
  // The revision, not the version number: `?rev` speaks the project timeline,
  // so the page comes back with the files it was composed with.
  const frameSrc = selected && token && !selected.deleted ? `${sandboxUrl(token, route)}?rev=${selected.project_revision}` : null

  const restore = async (version: DesignFileVersionSummary) => {
    setBusyVersion(version.version)
    setError(null)
    try {
      await restoreDesignVersion(projectId, path, version.version)
      const rows = await fetchDesignVersions(projectId, path)
      setVersions(rows)
      setPicked(null)
      onRestored()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not restore that version.")
    } finally {
      setBusyVersion(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[85vh] w-[min(72rem,calc(100vw-2rem))] flex-col gap-4">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2 pr-8">
            <DialogTitle>Versions of</DialogTitle>
            <Select
              items={Object.fromEntries(pages.map((p) => [p.route, p.label]))}
              value={route}
              onValueChange={(next) => typeof next === "string" && next !== route && onPickPage(next)}
            >
              <SelectTrigger className="h-8 w-auto min-w-40 max-w-xs" aria-label="Page">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {pages.map((p) => (
                  <SelectItem key={p.route} value={p.route}>
                    {p.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogDescription>
            {versions && versions.length > 0
              ? `The last ${versions.length === 1 ? "version" : `${versions.length} versions`} of ${path}, newest first (up to 10 are kept). Pick one to see it as it rendered then. Restoring writes it back as a new version, so nothing here is lost.`
              : `Every save of ${path} is kept here (the latest 10).`}
          </DialogDescription>
        </DialogHeader>

        {error ? <p className="text-sm text-destructive">{error}</p> : null}

        {versions === null && !error ? <p className="py-6 text-center text-sm text-muted-foreground">Loading versions…</p> : null}

        {versions && versions.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">No versions yet. This page hasn&apos;t changed since history began; its next save shows up here.</p>
        ) : null}

        {versions && versions.length > 0 && selected ? (
          <div className="grid min-h-0 flex-1 gap-4 md:grid-cols-[17rem_1fr]">
            <ul className="min-h-0 divide-y overflow-y-auto rounded-lg border" aria-label="Versions">
              {versions.map((version) => {
                const isSelected = version.version === selected.version && version.project_revision === selected.project_revision
                return (
                  <li key={`${version.version}-${version.project_revision}`}>
                    <button
                      type="button"
                      aria-current={isSelected ? "true" : undefined}
                      onClick={() => setPicked(version.version)}
                      className={cn(
                        "flex w-full flex-col items-start gap-0.5 px-3 py-2.5 text-left hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none",
                        isSelected && "bg-accent",
                      )}
                    >
                      <span className="flex items-center gap-2 text-sm font-medium">
                        v{version.version}
                        {version.version === current ? (
                          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">current</span>
                        ) : null}
                        {version.deleted ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                            <Trash2Icon className="size-3" /> deleted
                          </span>
                        ) : null}
                      </span>
                      <span className="w-full truncate text-xs text-muted-foreground" title={version.created_at ?? undefined}>
                        {formatWhen(version.created_at)} · {who(version.updated_by)} · {formatBytes(version.bytes)}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>

            <section className="flex min-h-0 flex-col overflow-hidden rounded-lg border" aria-label={`v${selected.version} preview`}>
              <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
                <p className="text-sm">
                  <span className="font-medium">v{selected.version}</span>
                  <span className="text-muted-foreground"> · {selected.version === current ? "the current version" : `as it rendered ${formatWhen(selected.created_at)}`}</span>
                </p>
                <span className="ml-auto flex gap-1">
                  {frameSrc ? (
                    <Button variant="ghost" size="sm" render={<a href={frameSrc} target="_blank" rel="noopener noreferrer" />} nativeButton={false}>
                      <ExternalLinkIcon className="size-4" />
                      Open in a tab
                    </Button>
                  ) : null}
                  {selected.version !== current && !selected.deleted ? (
                    <Button
                      size="sm"
                      disabled={busyVersion !== null}
                      title={`Write v${selected.version}'s content back as a new version`}
                      onClick={() => void restore(selected)}
                    >
                      <RotateCcwIcon className="size-4" />
                      {busyVersion === selected.version ? "Restoring…" : "Restore this version"}
                    </Button>
                  ) : null}
                </span>
              </div>
              {frameSrc ? (
                <iframe
                  key={frameSrc}
                  title={`${label} at v${selected.version}`}
                  src={frameSrc}
                  className="min-h-0 w-full flex-1 border-0 bg-background"
                  /* Same sandbox as the canvas boards: allow-same-origin lets the
                     page's CSP 'self' resolve; the sandbox is a separate origin. */
                  sandbox="allow-scripts allow-forms allow-popups allow-same-origin"
                />
              ) : (
                <p className="m-auto p-6 text-center text-sm text-muted-foreground">
                  {selected.deleted ? "The page was deleted at this point, so there is nothing to show." : "Preparing the preview…"}
                </p>
              )}
            </section>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

/// "2 hours ago" reads the timeline better than a wall clock; the exact time
/// is the title attribute for anyone who needs it.
function formatWhen(iso: string | null): string {
  if (!iso) return "at an unknown time"
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return "at an unknown time"
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000))
  if (seconds < 60) return "just now"
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days} d ago`
  return new Date(iso).toLocaleDateString()
}

/// `operator:<username>` is how a person's write is stamped; show the name.
function who(updatedBy: string): string {
  return updatedBy.replace(/^operator:/, "")
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}
