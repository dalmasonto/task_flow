/// Toolbox (design: toolbox.html, +empty, +loading): what agents learned and
/// built, saved so the next agent doesn't rediscover it. Memories and scripts
/// on the left, the open entry on the right (`?entry=<name>`).
///
/// Agents write entries through the MCP (`toolbox_save`), where secrets are
/// refused; people can also add and edit here (#1476) through the same
/// server-side scan. People here approve a draft, retire an entry with a
/// reason, restore or delete a version, or delete it; the server decides
/// who may. The toolbox isn't on App's stream, so the list re-reads itself
/// every few seconds while the tab is visible (#1510: an entry an agent just
/// saved shows up on its own), and the open entry follows its version.
///
/// Layout (#1510): the kinds are tabs across the top, the list and the open
/// entry share the page below them.
import { useEffect, useMemo, useRef, useState } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { ArchiveIcon, ArrowLeftIcon, CheckCircle2Icon, HistoryIcon, PencilIcon, PlusIcon, RefreshCwIcon, SearchIcon, SearchXIcon, Trash2Icon, WrenchIcon, BrainIcon, SquareTerminalIcon, NotebookTextIcon, SparklesIcon, type LucideIcon } from "lucide-react"
import { toast } from "sonner"

import { MarkdownRenderer } from "@/components/markdown-renderer"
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
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Textarea } from "@/components/ui/textarea"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { highlightCode } from "@/lib/shiki-highlighter"
import { diffSummary, diffText, type DiffLine } from "@/lib/toolbox-diff"
import {
  deleteToolboxEntry,
  deleteToolboxVersion,
  fetchToolboxEntry,
  fetchToolboxIndex,
  fetchToolboxVersion,
  fetchToolboxVersions,
  restoreToolboxVersion,
  saveToolboxEntry,
  setToolboxStatus,
  type ToolboxEntry,
  type ToolboxIndexEntry,
  type ToolboxKind,
  type ToolboxVersionFull,
} from "@/lib/toolbox-api"
import { cn } from "@/lib/utils"

import { CopyBlock } from "../components/copy-block"
import { StateView } from "../components/state-view"
import { useAutoRefresh } from "../lib/use-auto-refresh"
import { useLoad } from "../lib/use-load"
import { timeAgo } from "../lib/time"
import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"
import { KIND_ORDER, countKinds, filterEntries, initialKind, stampOf, statusLabel, versionRows } from "./toolbox-logic"

/// How each kind reads on the page: menu label, one-line hint, icon.
const KIND_META: Record<ToolboxKind, { label: string; one: string; hint: string; icon: LucideIcon; empty: string }> = {
  memory: { label: "Memories", one: "memory", hint: "Facts and gotchas", icon: BrainIcon, empty: "Project facts and gotchas an agent learned the hard way land here, so the next one starts knowing them." },
  script: { label: "Scripts", one: "script", hint: "Code agents run", icon: SquareTerminalIcon, empty: "Scripts an agent built and tested land here, ready for the next agent to run instead of rewriting." },
  note: { label: "Notes", one: "note", hint: "Longer write-ups", icon: NotebookTextIcon, empty: "Longer write-ups (a review, a plan, an investigation) land here when an agent or a person saves one." },
  skill: { label: "Skills", one: "skill", hint: "How to do a job well here", icon: SparklesIcon, empty: "A skill says how to do one kind of job well in this project. Agents load the ones that apply before they start." },
}

/// How often the page re-reads the toolbox while it is on screen.
const REFRESH_MS = 8_000

const STARTER_PROMPT = "Save this repo's base branch, merge rule and\ndeploy steps to the TaskFlow toolbox."

function CodeView({ code, language, label }: { code: string; language: string | null; label: string }) {
  // Keyed to the code it came from, so a late result for another entry is
  // never shown. A highlighting failure just leaves the plain text.
  const [hl, setHl] = useState<{ code: string; html: string } | null>(null)
  useEffect(() => {
    let live = true
    highlightCode(code, language ?? "bash")
      .then((html) => live && setHl({ code, html }))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [code, language])
  return (
    <div className="overflow-hidden rounded-xl border">
      <div className="flex items-center justify-between gap-3 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="truncate font-mono">{label}</span>
        <span className="hidden sm:inline">Read-only. Agents change scripts through the MCP.</span>
      </div>
      {hl && hl.code === code ? (
        // Shiki output, generated locally from the code text.
        <div className="max-h-96 overflow-auto p-3 text-xs [&_pre]:!bg-transparent" dangerouslySetInnerHTML={{ __html: hl.html }} />
      ) : (
        <pre className="max-h-96 overflow-auto p-3 text-xs leading-5">{code}</pre>
      )}
    </div>
  )
}

function DiffView({ from, to, lines, onClose }: { from: number; to: number; lines: DiffLine[]; onClose: () => void }) {
  const s = diffSummary(lines)
  return (
    <section className="grid gap-2">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium">
          v{from} to v{to}{" "}
          <span className="text-xs text-muted-foreground">
            +{s.added} −{s.removed}
          </span>
        </h3>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
      <pre className="max-h-96 overflow-auto rounded-xl border p-3 text-xs leading-5">
        {lines.map((l, i) => (
          <div key={i} className={cn(l.kind === "add" && "bg-done/15", l.kind === "remove" && "bg-destructive/10")}>
            {l.kind === "add" ? "+" : l.kind === "remove" ? "-" : " "} {l.text}
          </div>
        ))}
      </pre>
    </section>
  )
}

/// #1476: add (or edit) an entry from the page itself. The human save door
/// runs the same secret scan/redaction as the agent one; updates carry
/// `base_version`, so a stale edit is a 409 rather than a silent overwrite.
/// Mounted under a key that changes per entry/version, so the fields re-seed.
function EntryFormDialog({
  open,
  onOpenChange,
  projectId,
  initial,
  onSaved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: number
  initial?: ToolboxEntry | null
  onSaved: (name: string, kind: ToolboxKind) => void
}) {
  const editing = initial != null
  const [kind, setKind] = useState<ToolboxKind>(initial?.kind ?? "memory")
  const [name, setName] = useState(initial?.name ?? "")
  const [title, setTitle] = useState(initial?.title ?? "")
  const [description, setDescription] = useState(initial?.description ?? "")
  const [body, setBody] = useState(initial?.body_markdown ?? "")
  const [code, setCode] = useState(initial?.code ?? "")
  const [language, setLanguage] = useState(initial?.language ?? "")
  const [tags, setTags] = useState((initial?.tags ?? []).join(", "))
  const [saving, setSaving] = useState(false)

  async function submit() {
    const slug = name.trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(slug) || slug.length > 60) return toast.error("Name must be 1-60 chars of lowercase letters, digits, - or _.")
    if (!title.trim() || !description.trim()) return toast.error("A title and a one-line description (when to use it) are required.")
    if (kind === "script" && !code.trim()) return toast.error("A script needs its code.")
    setSaving(true)
    try {
      const saved = await saveToolboxEntry(projectId, slug, {
        kind,
        title: title.trim(),
        description: description.trim(),
        body_markdown: body,
        ...(kind === "script" ? { code, language: language.trim() || undefined } : {}),
        tags: tags.split(",").map((t) => t.trim()).filter(Boolean),
        ...(editing ? { base_version: initial.version } : {}),
      })
      toast.success(`Saved ${slug} v${saved.entry.version}`)
      onOpenChange(false)
      onSaved(slug, kind)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't save it.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? `Edit ${initial.name}` : "New toolbox entry"}</DialogTitle>
          <DialogDescription>
            {editing
              ? "Saving writes a new version; the current one stays in history."
              : "Memories and notes are prose agents read; a script is code they run. Secrets are refused, hosts/emails redacted — same as an agent save."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="tb-kind">Kind</Label>
            <Select items={{ memory: "Memory — a fact to read", note: "Note — a longer write-up", skill: "Skill — how to do a job well here", script: "Script — code to run" }} value={kind} onValueChange={(v) => v && setKind(v as ToolboxKind)}>
              <SelectTrigger id="tb-kind" disabled={editing}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="memory">Memory — a fact to read</SelectItem>
                <SelectItem value="note">Note — a longer write-up</SelectItem>
                <SelectItem value="skill">Skill — how to do a job well here</SelectItem>
                <SelectItem value="script">Script — code to run</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="tb-name">Name</Label>
            <Input id="tb-name" value={name} disabled={editing} onChange={(e) => setName(e.target.value)} placeholder="deploy-runbook" className="font-mono" />
            {!editing ? <p className="text-xs text-muted-foreground">The permanent slug agents use to read or install it.</p> : null}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="tb-title">Title</Label>
            <Input id="tb-title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="tb-description">Description (when to use it)</Label>
            <Input id="tb-description" value={description} maxLength={600} onChange={(e) => setDescription(e.target.value)} placeholder="Use when …" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="tb-body">{kind === "script" ? "Usage notes" : "Text"}</Label>
            <Textarea id="tb-body" rows={8} value={body} onChange={(e) => setBody(e.target.value)} className="font-mono text-xs" />
          </div>
          {kind === "script" ? (
            <>
              <div className="grid gap-1.5">
                <Label htmlFor="tb-code">Code</Label>
                <Textarea id="tb-code" rows={10} value={code} onChange={(e) => setCode(e.target.value)} className="font-mono text-xs" />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="tb-language">Language</Label>
                <Input id="tb-language" value={language} onChange={(e) => setLanguage(e.target.value)} placeholder="bash, python, node…" className="font-mono" />
              </div>
            </>
          ) : null}
          <div className="grid gap-1.5">
            <Label htmlFor="tb-tags">Tags (comma-separated)</Label>
            <Input id="tb-tags" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="ops, deploy" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={saving} onClick={() => void submit()}>
            {saving ? <Spinner /> : null}
            {editing ? "Save new version" : "Save entry"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EntryDetail({ projectId, name, stamp, onBack, onChanged }: { projectId: number; name: string; /** The list's version and status for this entry: when it moves, someone saved it, so re-read. */ stamp: string | null; onBack: () => void; onChanged: () => void }) {
  const now = useLivenessNow()
  const data = useLoad(`toolbox:${projectId}:${name}`, () => Promise.all([fetchToolboxEntry(projectId, name), fetchToolboxVersions(projectId, name)]))
  const reloadEntry = data.reload
  const seenStamp = useRef(stamp)
  useEffect(() => {
    if (stamp == null || seenStamp.current === stamp) return
    const first = seenStamp.current == null
    seenStamp.current = stamp
    if (!first) reloadEntry()
  }, [stamp, reloadEntry])
  const [busy, setBusy] = useState(false)
  const [retireOpen, setRetireOpen] = useState(false)
  const [reason, setReason] = useState("")
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [deleteVersion, setDeleteVersion] = useState<number | null>(null)
  const [diff, setDiff] = useState<{ name: string; from: number; to: number; lines: DiffLine[] } | null>(null)
  // An older version opened from the list: its content replaces the current
  // one below the header until you go back (#1476: versions you can read).
  const [viewing, setViewing] = useState<(ToolboxVersionFull & { name: string }) | null>(null)

  if (data.error && !data.data)
    return (
      <StateView
        tone="error"
        title="Couldn't open this entry"
        description={data.error}
        action={
          <>
            <Button size="sm" variant="outline" onClick={data.reload}>
              Try again
            </Button>
            <Button size="sm" variant="ghost" onClick={onBack}>
              Back to the list
            </Button>
          </>
        }
      />
    )
  if (!data.data) return <Skeleton className="h-96 w-full rounded-xl" />
  const [entry, history] = data.data
  const rows = versionRows(entry, history.current_version, history.versions)
  const label = statusLabel(entry.status)
  const older = viewing && viewing.name === name && viewing.version !== entry.version ? viewing : null
  const shown = older ?? entry
  const shownDiff = diff?.name === name ? diff : null

  async function act(run: () => Promise<unknown>, done: string) {
    setBusy(true)
    try {
      await run()
      toast.success(done)
      setDiff(null)
      setViewing(null)
      data.reload()
      onChanged()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "That didn't work.")
    } finally {
      setBusy(false)
    }
  }

  async function view(version: number) {
    if (version === entry.version) return setViewing(null)
    try {
      setViewing({ ...(await fetchToolboxVersion(projectId, name, version)), name })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't open that version.")
    }
  }

  async function showDiff(from: number, to: number) {
    try {
      const [a, b] = await Promise.all([fetchToolboxVersion(projectId, name, from), fetchToolboxVersion(projectId, name, to)])
      setDiff({ name, from, to, lines: diffText(a.code ?? a.body_markdown, b.code ?? b.body_markdown) })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't build the diff.")
    }
  }

  return (
    <article className="grid gap-5">
      <Button variant="ghost" size="sm" className="justify-self-start lg:hidden" onClick={onBack}>
        <ArrowLeftIcon />
        Toolbox
      </Button>
      <header className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-mono text-lg font-semibold">{entry.name}</h2>
          <Badge variant="secondary">v{entry.version}</Badge>
          {label ? <Badge variant="outline">{label}</Badge> : null}
          <div className="ml-auto flex gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditOpen(true)}>
              <PencilIcon />
              Edit
            </Button>
            {entry.status === "draft" ? (
              <Button size="sm" disabled={busy} onClick={() => act(() => setToolboxStatus(projectId, name, "approved"), "Approved")}>
                <CheckCircle2Icon />
                Approve
              </Button>
            ) : null}
            {entry.status !== "deprecated" ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setRetireOpen(true)}>
                <ArchiveIcon />
                Retire
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" disabled={busy} onClick={() => setDeleteOpen(true)} aria-label="Delete entry">
              <Trash2Icon />
            </Button>
          </div>
        </div>
        {entry.title && entry.title !== entry.name ? <p className="font-medium">{entry.title}</p> : null}
        <p className="text-sm text-muted-foreground">{entry.description}</p>
        <p className="text-xs text-muted-foreground">
          Saved by {entry.author_label}, version {entry.version}
          {entry.updated_at ? `, updated ${timeAgo(entry.updated_at, now)?.toLowerCase()}` : ""}
        </p>
        {entry.deprecated_reason ? <p className="rounded-lg border bg-muted/40 px-3 py-2 text-sm">Retired: {entry.deprecated_reason}</p> : null}
      </header>

      {older ? (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl border border-primary/40 bg-primary/5 px-3 py-2 text-sm">
          <HistoryIcon className="size-4 text-primary" />
          <span>
            Viewing <span className="font-mono">v{older.version}</span>, saved by {older.author_label}
            {older.created_at ? ` ${timeAgo(older.created_at, now)?.toLowerCase()}` : ""}
            {older.note ? <span className="text-muted-foreground italic">: {older.note}</span> : null}
            {older.description !== entry.description ? <span className="block text-muted-foreground">Description then: {older.description}</span> : null}
          </span>
          <span className="ml-auto flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => setViewing(null)}>
              Back to current
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => restoreToolboxVersion(projectId, name, older.version), `Restored v${older.version} as a new version`)}>
              Restore this version
            </Button>
          </span>
        </div>
      ) : null}

      {entry.kind === "script" ? (
        <dl className="grid grid-cols-2 gap-3 rounded-xl border p-4 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-xs text-muted-foreground">Runs</dt>
            <dd className="font-medium tabular-nums">{entry.run_ok_count + entry.run_fail_count}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Passed</dt>
            <dd className="font-medium tabular-nums">{entry.run_ok_count}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Last run</dt>
            <dd className={cn("font-medium", entry.last_run_at && !entry.last_run_ok && "text-destructive")}>
              {entry.last_run_at ? `${entry.last_run_ok ? "" : "Failed, "}${timeAgo(entry.last_run_at, now)}` : "Never"}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Needs</dt>
            <dd className="flex flex-wrap gap-1">
              {shown.requires_env.length ? shown.requires_env.map((v) => <code key={v} className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{v}</code>) : <span className="text-muted-foreground">Nothing</span>}
            </dd>
          </div>
        </dl>
      ) : null}

      {shown.params.length ? (
        <section className="grid gap-2">
          <h3 className="text-sm font-medium">Parameters</h3>
          <div className="overflow-hidden rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Required</TableHead>
                  <TableHead>What it is</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.params.map((p) => (
                  <TableRow key={p.name}>
                    <TableCell className="font-mono text-xs">{p.name}</TableCell>
                    <TableCell>{p.required ? "Yes" : "No"}</TableCell>
                    <TableCell className="whitespace-normal text-muted-foreground">{p.description ?? ""}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </section>
      ) : null}

      {shown.body_markdown ? (
        <section className="rounded-xl border p-4 text-sm">
          <MarkdownRenderer content={shown.body_markdown} />
        </section>
      ) : entry.kind !== "script" ? (
        <p className="text-sm text-muted-foreground">No text saved.</p>
      ) : null}

      {entry.kind === "script" && shown.code ? (
        <section className="grid gap-2">
          <h3 className="text-sm font-medium">Script</h3>
          <CodeView code={shown.code} language={entry.language} label={entry.entrypoint ?? entry.name} />
        </section>
      ) : null}

      <section className="grid gap-2">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          <HistoryIcon className="size-4 text-muted-foreground" />
          Versions
        </h3>
        <ul className="divide-y rounded-xl border">
          {rows.map((row, i) => {
            const newer = i === 0 ? null : rows[i - 1]
            return (
              <li key={row.version} className={cn("flex flex-wrap items-center gap-2 px-3 py-2 text-sm", (older ? older.version === row.version : row.current) && "bg-muted/50")}>
                <button
                  type="button"
                  className="rounded font-mono text-xs text-link underline-offset-4 hover:underline focus-visible:outline-2"
                  aria-current={(older ? older.version === row.version : row.current) ? "true" : undefined}
                  title={row.current ? "Show the current version" : `Open v${row.version}`}
                  onClick={() => void view(row.version)}
                >
                  v{row.version}
                </button>
                {row.current ? <Badge variant="secondary">Current</Badge> : null}
                <span className="text-muted-foreground">{row.author_label}</span>
                {row.note ? <span className="truncate text-muted-foreground italic">{row.note}</span> : null}
                {row.vetted_by ? <Badge variant="outline">Vetted by {row.vetted_by}</Badge> : null}
                <span className="ml-auto flex items-center gap-1">
                  {row.created_at ? <span className="text-xs text-muted-foreground">{timeAgo(row.created_at, now)}</span> : null}
                  {newer ? (
                    <Button size="sm" variant="ghost" onClick={() => showDiff(row.version, newer.version)}>
                      Diff
                    </Button>
                  ) : null}
                  {!row.current ? (
                    <>
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => restoreToolboxVersion(projectId, name, row.version), `Restored v${row.version} as a new version`)}>
                        Restore
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="text-muted-foreground hover:text-destructive"
                        disabled={busy}
                        aria-label={`Delete version ${row.version}`}
                        title={`Delete v${row.version}`}
                        onClick={() => setDeleteVersion(row.version)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </>
                  ) : null}
                </span>
              </li>
            )
          })}
        </ul>
        {rows.length === 1 ? (
          <p className="text-xs text-muted-foreground">No earlier versions. Every update is kept here, and restoring is a new version.</p>
        ) : (
          <p className="text-xs text-muted-foreground">Click a version to read it in full.</p>
        )}
      </section>

      {shownDiff ? <DiffView from={shownDiff.from} to={shownDiff.to} lines={shownDiff.lines} onClose={() => setDiff(null)} /> : null}

      <Dialog open={retireOpen} onOpenChange={setRetireOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Retire {entry.name}?</DialogTitle>
            <DialogDescription>Agents stop using it. It stays here with your reason, and you can restore a version later.</DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor="retire-reason">Why</Label>
            <Textarea id="retire-reason" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Replaced by dispatching the renderer workflow" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRetireOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={!reason.trim() || busy}
              onClick={() => {
                setRetireOpen(false)
                void act(() => setToolboxStatus(projectId, name, "deprecated", reason.trim()), "Retired")
                setReason("")
              }}
            >
              Retire
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {entry.name}?</AlertDialogTitle>
            <AlertDialogDescription>It and its version history are removed for every agent. This can&apos;t be undone. Retire it instead to keep the history.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                setBusy(true)
                try {
                  await deleteToolboxEntry(projectId, name)
                  toast.success(`Deleted ${name}`)
                  onChanged()
                  onBack()
                } catch (e) {
                  toast.error(e instanceof Error ? e.message : "Couldn't delete it.")
                  setBusy(false)
                }
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <EntryFormDialog
        key={`edit-${entry.name}-${entry.version}`}
        open={editOpen}
        onOpenChange={setEditOpen}
        projectId={projectId}
        initial={entry}
        onSaved={() => {
          data.reload()
          onChanged()
        }}
      />

      <AlertDialog open={deleteVersion != null} onOpenChange={(o) => !o && setDeleteVersion(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete v{deleteVersion}?</AlertDialogTitle>
            <AlertDialogDescription>
              That snapshot is removed from the history. The current version is untouched, and nothing renumbers.
              This can&apos;t be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                const v = deleteVersion
                setDeleteVersion(null)
                if (v == null) return
                await act(() => deleteToolboxVersion(projectId, name, v), `Deleted v${v}`)
              }}
            >
              Delete version
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </article>
  )
}

function EntryList({ entries, kind, total, query, selected, onSelect, onClearQuery, onNew }: {
  entries: ToolboxIndexEntry[]
  kind: ToolboxKind
  /// How many entries of this kind exist before the search narrows them.
  total: number
  query: string
  selected: string | null
  onSelect: (name: string) => void
  onClearQuery: () => void
  onNew: () => void
}) {
  const meta = KIND_META[kind]
  if (!entries.length)
    return total === 0 ? (
      <StateView
        size="sm"
        icon={meta.icon}
        title={`No ${meta.label.toLowerCase()} yet`}
        description={meta.empty}
        action={
          <Button size="sm" variant="outline" onClick={onNew}>
            <PlusIcon />
            Add a {meta.one}
          </Button>
        }
      />
    ) : (
      <StateView
        size="sm"
        icon={SearchXIcon}
        title={`No ${meta.label.toLowerCase()} match “${query.trim()}”`}
        description="Search looks at the name, title, description and tags."
        action={
          <Button size="sm" variant="outline" onClick={onClearQuery}>
            Clear search
          </Button>
        }
      />
    )
  return (
    // minmax(0,1fr): the one column may shrink below its longest name, so a
    // long entry name truncates instead of widening the panel.
    <ul className="grid grid-cols-[minmax(0,1fr)] gap-1">
      {entries.map((e) => {
        const label = statusLabel(e.status)
        const failing = e.kind === "script" && e.last_run_at && !e.last_run_ok
        return (
          <li key={e.name} className="min-w-0">
            <button
              type="button"
              onClick={() => onSelect(e.name)}
              aria-current={selected === e.name || undefined}
              className={cn("grid w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5 rounded-lg px-3 py-2 text-left hover:bg-muted", selected === e.name && "bg-muted", e.status === "deprecated" && "opacity-60")}
            >
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 truncate font-mono text-sm font-medium" title={e.name}>{e.name}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{label ?? `v${e.version}`}</span>
              </span>
              <span className="line-clamp-2 text-xs break-words text-muted-foreground">{e.description}</span>
              {failing ? <span className="text-xs font-medium text-destructive">Last run failed</span> : null}
            </button>
          </li>
        )
      })}
    </ul>
  )
}

export function ToolboxPage() {
  const { live } = useWorkspace()
  const projectId = live?.project.id ?? null
  const [params, setParams] = useSearchParams()
  const selected = params.get("entry")
  const index = useLoad(projectId == null ? null : `toolbox:${projectId}`, () => fetchToolboxIndex(projectId!))
  const [kindChoice, setKindChoice] = useState<ToolboxKind | null>(null)
  const [newOpen, setNewOpen] = useState(false)
  const [query, setQuery] = useState("")
  const entries = useMemo(() => index.data ?? [], [index.data])
  const kind = kindChoice ?? initialKind(entries, selected)
  const counts = countKinds(entries)
  const visible = filterEntries(entries, kind, query)
  // #1510: no realtime group for the toolbox, so re-read it while on screen.
  useAutoRefresh(index.reload, REFRESH_MS, projectId != null)

  function select(name: string | null) {
    const next = new URLSearchParams(params)
    if (name) next.set("entry", name)
    else next.delete("entry")
    setParams(next, { replace: !name })
  }

  return (
    <V3Shell title="Toolbox" flush>
      {/* #1510: a fixed page. The header (search, New entry, Refresh) and the
          kind tabs stay put; the list and the open entry each scroll on
          their own. */}
      <div className="flex h-full min-h-0 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-4">
          <h1 className="sr-only">Toolbox</h1>
          <InputGroup className="h-9 w-auto max-w-md min-w-0 flex-1 basis-0 rounded-full bg-muted/40">
            <InputGroupAddon className="pl-3.5">
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput placeholder={`Search ${KIND_META[kind].label.toLowerCase()} in the toolbox`} aria-label="Search the toolbox" value={query} onChange={(e) => setQuery(e.target.value)} />
          </InputGroup>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button size="sm" onClick={() => setNewOpen(true)} disabled={projectId == null}>
              <PlusIcon />
              <span className="hidden sm:inline">New entry</span>
            </Button>
            <Button size="sm" variant="outline" onClick={index.reload} disabled={index.loading} title="The toolbox also refreshes itself every few seconds">
              <RefreshCwIcon className={index.loading ? "animate-spin" : undefined} />
              <span className="hidden sm:inline">Refresh</span>
            </Button>
          </div>
        </header>
        {index.error && !index.data ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <StateView
              size="lg"
              tone="error"
              title="Couldn't load the toolbox"
              description={index.error}
              action={
                <Button size="sm" variant="outline" onClick={index.reload}>
                  Try again
                </Button>
              }
            />
          </div>
        ) : !index.data ? (
          <div className="grid min-h-0 flex-1 content-start gap-4 overflow-hidden p-4" aria-label="Loading the toolbox" aria-busy>
            <Skeleton className="h-[60px] w-full rounded-xl" />
            <div className="grid gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
              <div className="grid content-start gap-2">
                {Array.from({ length: 5 }, (_, i) => (
                  <Skeleton key={i} className="h-14 w-full rounded-lg" />
                ))}
              </div>
              <Skeleton className="hidden h-96 w-full rounded-xl lg:block" />
            </div>
          </div>
        ) : !entries.length ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <StateView
              size="lg"
              icon={WrenchIcon}
              title="Nothing saved yet"
              description="When an agent learns a project fact or builds a script that works, it saves it here, so the next agent starts from it instead of rediscovering it."
              action={
                <>
                  <Button size="sm" onClick={() => setNewOpen(true)}>
                    <PlusIcon />
                    New entry
                  </Button>
                  <Button size="sm" variant="outline" nativeButton={false} render={<Link to="/chat" />}>
                    Open chat
                  </Button>
                </>
              }
            >
              <p className="mb-2 text-sm font-medium">Or ask an agent to start. Paste this into its chat:</p>
              <CopyBlock label="Prompt" text={STARTER_PROMPT} />
            </StateView>
          </div>
        ) : (
          <>
            {/* The kinds, as tabs (60px tall): icon, name, what it holds, how many. */}
            <div className={cn("min-w-0 shrink-0 px-4 pt-4", selected && "hidden lg:block")}>
              <div role="tablist" aria-label="Toolbox kinds" className="flex h-[60px] min-w-0 flex-1 items-stretch gap-1 overflow-x-auto rounded-xl border bg-card p-1">
              {KIND_ORDER.map((k) => {
                const meta = KIND_META[k]
                const on = k === kind
                return (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={on}
                    onClick={() => setKindChoice(k)}
                    className={cn(
                      "flex min-w-36 flex-1 items-center gap-2.5 rounded-lg px-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                      on ? "bg-accent text-accent-foreground shadow-[inset_0_-2px_0_var(--primary)]" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-md", on ? "bg-primary/10 text-primary" : "bg-muted")}>
                      <meta.icon className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className={cn("block truncate text-sm", on && "font-medium text-foreground")}>{meta.label}</span>
                      <span className="block truncate text-xs text-muted-foreground">{meta.hint}</span>
                    </span>
                    <span className={cn("min-w-6 shrink-0 rounded-full px-1.5 text-center text-xs tabular-nums", on ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground")}>{counts[k]}</span>
                  </button>
                )
              })}
            </div>
            </div>
            <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-4 p-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
              <aside aria-label={KIND_META[kind].label} className={cn("min-h-0 min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border bg-card p-1.5", selected ? "hidden lg:block" : "block")}>
                <EntryList entries={visible} kind={kind} total={counts[kind]} query={query} selected={selected} onSelect={select} onClearQuery={() => setQuery("")} onNew={() => setNewOpen(true)} />
              </aside>
              <div className={cn("min-h-0 min-w-0 overflow-y-auto overscroll-contain rounded-xl border bg-card shadow-xs", !selected && "hidden lg:block")}>
                {selected && projectId != null ? (
                  <div className="p-5 sm:p-6">
                    <EntryDetail key={selected} projectId={projectId} name={selected} stamp={stampOf(entries, selected)} onBack={() => select(null)} onChanged={index.reload} />
                  </div>
                ) : (
                  <StateView
                    icon={KIND_META[kind].icon}
                    title={counts[kind] ? `Pick a ${KIND_META[kind].one} to read it` : `No ${KIND_META[kind].label.toLowerCase()} to read yet`}
                    description="Agents load these with toolbox_list and toolbox_get before they work. Agents write here with toolbox_save."
                    className="h-full min-h-72"
                  />
                )}
              </div>
            </div>
          </>
        )}
      </div>
      {projectId != null ? (
        <EntryFormDialog
          key={newOpen ? "new-open" : "new-closed"}
          open={newOpen}
          onOpenChange={setNewOpen}
          projectId={projectId}
          onSaved={(savedName, savedKind) => {
            setKindChoice(savedKind)
            index.reload()
            select(savedName)
          }}
        />
      ) : null}
    </V3Shell>
  )
}
