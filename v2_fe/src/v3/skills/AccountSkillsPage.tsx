/// Account-level Skills page (#TSK1806): manage reusable skills tied to your
/// account (available across all projects to your agents), toggle private/public
/// visibility, submit public skills for verification, and review the moderation
/// queue if you are staff/superuser.
import { useCallback, useEffect, useState } from "react"
import { Link } from "react-router-dom"
import {
  CheckCircle2Icon,
  ClockIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  LockIcon,
  PlusIcon,
  SearchIcon,
  SendIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"

import { StateView } from "../components/state-view"
import { SettingsPanel } from "../settings/SettingsLayout"
import {
  createSkill,
  deleteSkill,
  getSkill,
  listModerationQueue,
  listMySkills,
  SkillApiError,
  submitSkillForReview,
  updateSkill,
  verifySkill,
  type SkillFull,
  type SkillSummary,
  type SkillVerificationStatus,
  type SkillVisibility,
} from "./skills-api"

type Tab = "mine" | "queue"

function statusBadge(status: SkillVerificationStatus) {
  switch (status) {
    case "verified":
      return (
        <Badge variant="outline" className="gap-1 border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
          <ShieldCheckIcon className="size-3" />
          Verified
        </Badge>
      )
    case "pending_review":
      return (
        <Badge variant="outline" className="gap-1 border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400">
          <ClockIcon className="size-3" />
          Pending review
        </Badge>
      )
    case "rejected":
      return (
        <Badge variant="outline" className="gap-1 border-destructive/30 bg-destructive/10 text-destructive">
          <XCircleIcon className="size-3" />
          Rejected
        </Badge>
      )
    default:
      return (
        <Badge variant="secondary" className="text-muted-foreground">
          Unverified
        </Badge>
      )
  }
}

export function AccountSkillsPage() {
  const [tab, setTab] = useState<Tab>("mine")
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [selected, setSelected] = useState<SkillFull | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)

  // Editor state
  const [editingNew, setEditingNew] = useState(false)
  const [title, setTitle] = useState("")
  const [description, setDescription] = useState("")
  const [body, setBody] = useState("")
  const [tagsText, setTagsText] = useState("")
  const [visibility, setVisibility] = useState<SkillVisibility>("private")
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  // Moderation queue state (hidden if 403)
  const [queue, setQueue] = useState<SkillFull[]>([])
  const [canModerate, setCanModerate] = useState(false)
  const [queueLoading, setQueueLoading] = useState(false)
  const [rejectReason, setRejectReason] = useState<Record<number, string>>({})

  const loadMine = useCallback(async (q = query) => {
    setLoading(true)
    setError(null)
    try {
      const rows = await listMySkills({ q: q.trim() || undefined, limit: 100 })
      setSkills(rows)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load your skills.")
    } finally {
      setLoading(false)
    }
  }, [query])

  const loadQueue = useCallback(async () => {
    setQueueLoading(true)
    try {
      const rows = await listModerationQueue({ status: "pending_review", limit: 100 })
      setQueue(rows)
      setCanModerate(true)
    } catch (e) {
      if (e instanceof SkillApiError && e.status === 403) {
        setCanModerate(false)
      }
    } finally {
      setQueueLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadMine("")
    void loadQueue()
  }, [loadMine, loadQueue])

  const startNew = () => {
    setEditingNew(true)
    setSelected(null)
    setTitle("")
    setDescription("")
    setBody("")
    setTagsText("")
    setVisibility("private")
    setFormError(null)
  }

  const openSkill = async (id: number) => {
    setEditingNew(false)
    setLoadingDetail(true)
    setFormError(null)
    try {
      const full = await getSkill(id)
      setSelected(full)
      setTitle(full.title)
      setDescription(full.description)
      setBody(full.body)
      setTagsText((full.tags ?? []).join(", "))
      setVisibility(full.visibility)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't open skill.")
    } finally {
      setLoadingDetail(false)
    }
  }

  const parseTags = () =>
    tagsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)

  const handleSave = async (e: React.FormEvent, submitForReview = false) => {
    e.preventDefault()
    if (!title.trim()) {
      setFormError("Give the skill a title.")
      return
    }
    if (!body.trim()) {
      setFormError("Skill body cannot be empty.")
      return
    }
    setSaving(true)
    setFormError(null)
    try {
      if (editingNew) {
        const created = await createSkill({
          title: title.trim(),
          description: description.trim(),
          body,
          visibility,
          tags: parseTags(),
          submit_for_review: submitForReview && visibility === "public",
        })
        setEditingNew(false)
        setSelected(created)
        toast.success(submitForReview ? "Skill created and submitted for verification." : "Skill created.")
      } else if (selected) {
        const wasVerifiedPublic = selected.visibility === "public" && selected.verification_status === "verified"
        const updated = await updateSkill(selected.id, {
          title: title.trim(),
          description: description.trim(),
          body,
          visibility,
          tags: parseTags(),
        })
        setSelected(updated)
        toast.success(
          wasVerifiedPublic && updated.verification_status === "unverified"
            ? "Skill saved. Verification was reset — resubmit when ready."
            : "Skill saved.",
        )
      }
      await loadMine()
      if (canModerate) await loadQueue()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Couldn't save skill.")
    } finally {
      setSaving(false)
    }
  }

  const handleSubmitReview = async (id: number) => {
    try {
      const updated = await submitSkillForReview(id)
      if (selected?.id === id) setSelected({ ...selected, ...updated })
      toast.success("Submitted for verification review.")
      await loadMine()
      if (canModerate) await loadQueue()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't submit for review.")
    }
  }

  const handleDelete = async (id: number) => {
    if (!window.confirm("Delete this skill? Your agents will no longer be able to read it.")) return
    try {
      await deleteSkill(id)
      if (selected?.id === id) setSelected(null)
      toast.success("Skill deleted.")
      await loadMine()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't delete skill.")
    }
  }

  const handleVerify = async (id: number, decision: "verified" | "rejected") => {
    try {
      await verifySkill(id, decision, decision === "rejected" ? rejectReason[id] : undefined)
      toast.success(decision === "verified" ? "Skill verified and published." : "Skill rejected.")
      await loadQueue()
      await loadMine()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Verification failed.")
    }
  }

  const copyReadPrompt = (id: number) => {
    void navigator.clipboard.writeText(`Call read_skill with skill_id=${id}`)
    toast.success("Copied agent read_skill instruction.")
  }

  return (
    <SettingsPanel
      actions={
        <>
          <Link to="/skills" className={buttonVariants({ variant: "outline", size: "sm" })}>
            <GlobeIcon className="size-3.5" />
            Public directory
            <ExternalLinkIcon className="size-3" />
          </Link>
          <Button size="sm" onClick={startNew}>
            <PlusIcon className="size-3.5" />
            New skill
          </Button>
        </>
      }
    >
      <p className="mb-4 text-sm text-muted-foreground">
        Reusable skills tied to your account — available across all your projects via <code className="rounded bg-muted px-1 py-0.5 text-xs">list_skills</code>, <code className="rounded bg-muted px-1 py-0.5 text-xs">read_skill</code>, and <code className="rounded bg-muted px-1 py-0.5 text-xs">search_skills</code>. Public skills require verification before appearing in global search.
      </p>

      {canModerate ? (
        <div className="mb-4 flex items-center gap-1 border-b border-border">
          <button
            type="button"
            onClick={() => setTab("mine")}
            className={cn(
              "border-b-2 px-3 py-2 text-sm font-medium transition-colors",
              tab === "mine" ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            My skills ({skills.length})
          </button>
          <button
            type="button"
            onClick={() => setTab("queue")}
            className={cn(
              "flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm font-medium transition-colors",
              tab === "queue" ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            <ShieldAlertIcon className="size-3.5" />
            Verification queue ({queue.length})
          </button>
        </div>
      ) : null}

      {tab === "queue" && canModerate ? (
        <div className="grid w-full gap-4">
          {queueLoading ? (
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Spinner className="size-4" /> Loading pending skills…
            </div>
          ) : queue.length === 0 ? (
            <StateView
              icon={ShieldCheckIcon}
              title="No skills awaiting review"
              description="Submitted public skills will show up here for security review before appearing in the public directory."
            />
          ) : (
            queue.map((s) => (
              <div key={s.id} className="rounded-xl border border-border bg-card p-4">
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-semibold">{s.title}</h3>
                      <span className="text-xs text-muted-foreground tabular-nums">#{s.id}</span>
                      {statusBadge(s.verification_status)}
                    </div>
                    {s.description ? <p className="mt-1 text-sm text-muted-foreground">{s.description}</p> : null}
                  </div>
                </div>
                <pre className="mt-3 max-h-64 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap">
                  {s.body}
                </pre>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Input
                    className="max-w-sm"
                    placeholder="Rejection reason (optional)"
                    value={rejectReason[s.id] ?? ""}
                    onChange={(e) => setRejectReason((prev) => ({ ...prev, [s.id]: e.target.value }))}
                  />
                  <Button size="sm" onClick={() => void handleVerify(s.id, "verified")}>
                    <CheckCircle2Icon className="size-3.5" />
                    Verify & publish
                  </Button>
                  <Button size="sm" variant="destructive" onClick={() => void handleVerify(s.id, "rejected")}>
                    <XCircleIcon className="size-3.5" />
                    Reject
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="grid w-full grid-cols-1 gap-5 xl:grid-cols-[20rem_minmax(0,1fr)]">
          {/* Left: skill list */}
          <div className="min-w-0 space-y-3">
            <form
              className="relative"
              onSubmit={(e) => {
                e.preventDefault()
                void loadMine(query)
              }}
            >
              <SearchIcon className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search your skills…"
                className="pl-8"
              />
            </form>

            {error ? (
              <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
                {error}
              </div>
            ) : loading ? (
              <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <Spinner className="size-4" /> Loading…
              </div>
            ) : skills.length === 0 ? (
              <StateView
                size="sm"
                icon={LockIcon}
                title="No skills yet"
                description="Create a reusable skill for your agents across all projects."
              />
            ) : (
              <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {skills.map((s) => {
                  const active = !editingNew && selected?.id === s.id
                  return (
                    <li key={s.id}>
                      <button
                        type="button"
                        onClick={() => void openSkill(s.id)}
                        className={cn(
                          "w-full px-3.5 py-3 text-left transition-colors hover:bg-muted/50",
                          active && "bg-accent",
                        )}
                      >
                        <div className="flex items-center gap-2">
                          {s.visibility === "public" ? (
                            <GlobeIcon className="size-3.5 shrink-0 text-primary" />
                          ) : (
                            <LockIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <span className="min-w-0 flex-1 truncate text-sm font-medium">{s.title}</span>
                          <span className="text-[11px] text-muted-foreground tabular-nums">#{s.id}</span>
                        </div>
                        {s.description ? (
                          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{s.description}</p>
                        ) : null}
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {statusBadge(s.verification_status)}
                          <span className="text-[11px] text-muted-foreground">v{s.version}</span>
                        </div>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          {/* Right: editor / detail */}
          <div className="min-w-0">
            {loadingDetail ? (
              <div className="flex items-center gap-2 rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">
                <Spinner className="size-4" /> Loading skill…
              </div>
            ) : !editingNew && !selected ? (
              <div className="rounded-xl border border-dashed border-border p-10">
                <StateView
                  icon={ShieldCheckIcon}
                  title="Select or create a skill"
                  description="Skills here are scoped to your account, so every agent you own can read private skills across projects and verified public skills globally."
                />
              </div>
            ) : (
              <form
                onSubmit={(e) => void handleSave(e, false)}
                className="space-y-4 rounded-xl border border-border bg-card p-5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-base font-semibold">
                      {editingNew ? "New account skill" : `Edit skill #${selected?.id}`}
                    </h3>
                    {!editingNew && selected ? statusBadge(selected.verification_status) : null}
                  </div>
                  {!editingNew && selected ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button type="button" variant="outline" size="sm" onClick={() => copyReadPrompt(selected.id)}>
                        <CopyIcon className="size-3.5" />
                        Copy read_skill
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive"
                        onClick={() => void handleDelete(selected.id)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </div>
                  ) : null}
                </div>

                {selected?.rejection_reason ? (
                  <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
                    <strong>Rejected:</strong> {selected.rejection_reason}
                  </div>
                ) : null}

                {formError ? (
                  <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
                    {formError}
                  </div>
                ) : null}

                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="skill-title">Title</Label>
                    <Input
                      id="skill-title"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="e.g. Safe DB Migration Checklist"
                      required
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="skill-tags">Tags (comma-separated)</Label>
                    <Input
                      id="skill-tags"
                      value={tagsText}
                      onChange={(e) => setTagsText(e.target.value)}
                      placeholder="database, migration, rust"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="skill-description">Description</Label>
                  <Input
                    id="skill-description"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Short summary returned by list_skills and search_skills"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label>Visibility</Label>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={visibility === "private" ? "default" : "outline"}
                      onClick={() => setVisibility("private")}
                    >
                      <LockIcon className="size-3.5" />
                      Private (your agents only)
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={visibility === "public" ? "default" : "outline"}
                      onClick={() => setVisibility("public")}
                    >
                      <GlobeIcon className="size-3.5" />
                      Public (requires verification)
                    </Button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="skill-body">Skill instructions (Markdown)</Label>
                  <Textarea
                    id="skill-body"
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    rows={14}
                    className="font-mono text-xs"
                    placeholder="# Skill Name&#10;&#10;Step-by-step instructions for agents…"
                    required
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button type="submit" disabled={saving}>
                    {saving ? <Spinner className="size-3.5" /> : null}
                    {editingNew ? "Create skill" : "Save changes"}
                  </Button>
                  {visibility === "public" && editingNew ? (
                    <Button type="button" variant="outline" disabled={saving} onClick={(e) => void handleSave(e, true)}>
                      <SendIcon className="size-3.5" />
                      Create & submit for review
                    </Button>
                  ) : null}
                  {!editingNew &&
                  selected &&
                  selected.visibility === "public" &&
                  selected.verification_status !== "verified" &&
                  selected.verification_status !== "pending_review" ? (
                    <Button type="button" variant="outline" onClick={() => void handleSubmitReview(selected.id)}>
                      <SendIcon className="size-3.5" />
                      Submit for verification
                    </Button>
                  ) : null}
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </SettingsPanel>
  )
}
