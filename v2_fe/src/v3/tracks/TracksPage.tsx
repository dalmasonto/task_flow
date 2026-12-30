/// Tracks / Goals + Backcast truth-detector page (#TSK1645).
import { useCallback, useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { toast } from "sonner"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CompassIcon,
  MinusCircleIcon,
  PlusIcon,
  ShieldAlertIcon,
  Trash2Icon,
  TrendingDownIcon,
  TrendingUpIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { useWorkspace } from "../workspace"
import { V3Shell } from "../shell/V3Shell"
import {
  createCheckpoint,
  createTrack,
  deleteTrack,
  getTrack,
  getTrackAnalytics,
  listTracks,
  updateTrack,
  type Track,
  type TrackAnalytics,
  type TrackCheckpointVerdict,
  type TrackStatus,
  type TrackTruthFlag,
} from "./tracks-api"

function truthBadge(flag: TrackTruthFlag) {
  switch (flag) {
    case "escalated":
      return (
        <Badge variant="destructive" className="gap-1">
          <ShieldAlertIcon className="h-3 w-3" /> Escalated
        </Badge>
      )
    case "warning":
      return (
        <Badge variant="outline" className="gap-1 border-amber-500/60 text-amber-600 dark:text-amber-400">
          <AlertTriangleIcon className="h-3 w-3" /> Drift warning
        </Badge>
      )
    default:
      return (
        <Badge variant="outline" className="gap-1 border-emerald-500/60 text-emerald-600 dark:text-emerald-400">
          <CheckCircle2Icon className="h-3 w-3" /> On track
        </Badge>
      )
  }
}

function verdictIcon(verdict: TrackCheckpointVerdict) {
  if (verdict === "closer") return <TrendingUpIcon className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
  if (verdict === "further") return <TrendingDownIcon className="h-4 w-4 text-destructive" />
  return <MinusCircleIcon className="h-4 w-4 text-amber-500" />
}

function parseTaskIds(raw: string): number[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => Number(s.replace(/^#?(?:TSK)?/i, "")))
    .filter((n) => Number.isInteger(n) && n > 0)
}

export function TracksPage() {
  const { activeProject } = useWorkspace()
  const projectId = activeProject?.id ? Number(activeProject.id) : null

  const [tracks, setTracks] = useState<Track[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [selected, setSelected] = useState<Track | null>(null)
  const [loading, setLoading] = useState(false)
  const [statusFilter, setStatusFilter] = useState<string>("all")
  const [analytics, setAnalytics] = useState<TrackAnalytics | null>(null)

  const [createOpen, setCreateOpen] = useState(false)
  const [title, setTitle] = useState("")
  const [northStar, setNorthStar] = useState("")
  const [criteria, setCriteria] = useState("")
  const [taskIdsText, setTaskIdsText] = useState("")
  const [budgetTokens, setBudgetTokens] = useState("")
  const [budgetMinutes, setBudgetMinutes] = useState("")
  const [saving, setSaving] = useState(false)

  const [verdict, setVerdict] = useState<TrackCheckpointVerdict>("closer")
  const [evidence, setEvidence] = useState("")
  const [nextStep, setNextStep] = useState("")
  const [postingCp, setPostingCp] = useState(false)

  const loadList = useCallback(async () => {
    if (!projectId) return
    setLoading(true)
    try {
      const [res, an] = await Promise.all([
        listTracks(
          projectId,
          statusFilter === "all" ? undefined : (statusFilter as TrackStatus),
        ),
        getTrackAnalytics(projectId).catch(() => null),
      ])
      setTracks(res.tracks)
      setAnalytics(an)
      setSelectedId((prev) => {
        if (prev && res.tracks.some((t) => t.id === prev)) return prev
        return res.tracks[0]?.id ?? null
      })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to load tracks")
    } finally {
      setLoading(false)
    }
  }, [projectId, statusFilter])

  const loadDetail = useCallback(async (id: number) => {
    if (!projectId) return
    try {
      const detail = await getTrack(projectId, id)
      setSelected(detail)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to load track")
    }
  }, [projectId])

  useEffect(() => {
    void loadList()
  }, [loadList])

  useEffect(() => {
    if (selectedId) {
      void loadDetail(selectedId)
    } else {
      setSelected(null)
    }
  }, [selectedId, loadDetail])

  async function handleCreate() {
    if (!projectId || !title.trim()) return
    setSaving(true)
    try {
      const created = await createTrack(projectId, {
        title: title.trim(),
        north_star: northStar.trim(),
        success_criteria: criteria.trim(),
        linked_task_ids: parseTaskIds(taskIdsText),
        budget_tokens: budgetTokens.trim() ? Number(budgetTokens) : null,
        budget_minutes: budgetMinutes.trim() ? Number(budgetMinutes) : null,
      })
      toast.success("Track created")
      setCreateOpen(false)
      setTitle("")
      setNorthStar("")
      setCriteria("")
      setTaskIdsText("")
      setBudgetTokens("")
      setBudgetMinutes("")
      setSelectedId(created.id)
      await loadList()
      await loadDetail(created.id)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to create track")
    } finally {
      setSaving(false)
    }
  }

  async function handleCheckpoint() {
    if (!projectId || !selected) return
    setPostingCp(true)
    try {
      const res = await createCheckpoint(projectId, selected.id, {
        verdict,
        evidence_markdown: evidence.trim(),
        next_best_step: nextStep.trim(),
      })
      setEvidence("")
      setNextStep("")
      if (res.track.truth_flag === "escalated") {
        toast.warning("Truth detector escalated this track (3+ non-advancing rounds)")
      } else if (res.track.truth_flag === "warning") {
        toast.warning("Drift warning raised (2 consecutive non-advancing rounds)")
      } else {
        toast.success(`Round ${res.checkpoint.round} recorded`)
      }
      await loadList()
      await loadDetail(selected.id)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to record checkpoint")
    } finally {
      setPostingCp(false)
    }
  }

  async function handleStatus(status: TrackStatus) {
    if (!projectId || !selected) return
    try {
      await updateTrack(projectId, selected.id, { status })
      toast.success(`Track marked ${status}`)
      await loadList()
      await loadDetail(selected.id)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to update track")
    }
  }

  async function handleDelete() {
    if (!projectId || !selected) return
    try {
      await deleteTrack(projectId, selected.id)
      toast.success("Track deleted")
      setSelectedId(null)
      setSelected(null)
      await loadList()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to delete track")
    }
  }

  return (
    <V3Shell title="Tracks">
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CompassIcon className="h-5 w-5 text-muted-foreground" />
            <h1 className="text-lg font-semibold">Tracks &amp; Backcast Checkpoints</h1>
            <Badge variant="secondary">{tracks.length}</Badge>
          </div>
          <div className="flex items-center gap-2">
            <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v ?? "all")}>
              <SelectTrigger className="w-36">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="escalated">Escalated</SelectItem>
                <SelectItem value="paused">Paused</SelectItem>
                <SelectItem value="completed">Completed</SelectItem>
              </SelectContent>
            </Select>
            <Button onClick={() => setCreateOpen(true)} disabled={!projectId}>
              <PlusIcon className="mr-1.5 h-4 w-4" /> New track
            </Button>
          </div>
        </div>

        {analytics && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg border bg-card px-3.5 py-2.5">
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Active / Escalated</p>
              <p className="mt-0.5 text-lg font-semibold">
                {analytics.tracks.active}
                {analytics.tracks.escalated > 0 && (
                  <span className="ml-1.5 text-sm text-destructive">/ {analytics.tracks.escalated}</span>
                )}
              </p>
            </div>
            <div className="rounded-lg border bg-card px-3.5 py-2.5">
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Checkpoints</p>
              <p className="mt-0.5 text-lg font-semibold">{analytics.checkpoints.total}</p>
            </div>
            <div className="rounded-lg border bg-card px-3.5 py-2.5">
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Verdicts (+ / = / -)</p>
              <p className="mt-0.5 text-sm font-semibold">
                <span className="text-emerald-600 dark:text-emerald-400">{analytics.checkpoints.closer}</span>
                {" / "}
                <span className="text-amber-500">{analytics.checkpoints.unchanged}</span>
                {" / "}
                <span className="text-destructive">{analytics.checkpoints.further}</span>
              </p>
            </div>
            <div className="rounded-lg border bg-card px-3.5 py-2.5">
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Linked Tasks Done</p>
              <p className="mt-0.5 text-lg font-semibold">
                {analytics.shipping.linked_tasks_done}/{analytics.shipping.linked_tasks_total}{" "}
                <span className="text-xs font-normal text-muted-foreground">
                  ({Math.round(analytics.shipping.completion_rate * 100)}%)
                </span>
              </p>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
          {/* Track list */}
          <div className="flex flex-col gap-2 rounded-lg border bg-card p-3">
            {loading && tracks.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">Loading tracks…</p>
            ) : tracks.length === 0 ? (
              <div className="py-8 text-center text-sm text-muted-foreground">
                <p>No tracks yet.</p>
                <Button variant="link" size="sm" onClick={() => setCreateOpen(true)}>
                  Create your first track
                </Button>
              </div>
            ) : (
              tracks.map((t) => {
                const active = t.id === selectedId
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setSelectedId(t.id)}
                    className={`flex flex-col gap-1.5 rounded-md border p-3 text-left transition-colors ${
                      active ? "border-primary bg-accent/50" : "border-transparent hover:bg-muted/60"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-medium leading-snug">{t.title}</span>
                      <span className="text-xs text-muted-foreground">R{t.round_count}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {truthBadge(t.truth_flag)}
                      <Badge variant="outline" className="text-[11px] capitalize">
                        {t.status}
                      </Badge>
                    </div>
                  </button>
                )
              })
            )}
          </div>

          {/* Detail + Backcast log */}
          <div className="rounded-lg border bg-card p-5">
            {!selected ? (
              <p className="py-12 text-center text-sm text-muted-foreground">
                Select a track to inspect its north star and backcast checkpoints.
              </p>
            ) : (
              <div className="flex flex-col gap-5">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-4">
                  <div className="flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-xl font-semibold">{selected.title}</h2>
                      {truthBadge(selected.truth_flag)}
                      <Badge variant="outline" className="capitalize">
                        {selected.status}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Round {selected.round_count} · Non-advancing streak:{" "}
                      {selected.consecutive_non_advancing}
                      {selected.budget_tokens != null ? ` · Budget: ${selected.budget_tokens.toLocaleString()} tok` : ""}
                      {selected.budget_minutes != null ? ` · ${selected.budget_minutes} min` : ""}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {selected.status !== "active" && (
                      <Button size="sm" variant="outline" onClick={() => void handleStatus("active")}>
                        Resume
                      </Button>
                    )}
                    {selected.status === "active" && (
                      <Button size="sm" variant="outline" onClick={() => void handleStatus("paused")}>
                        Pause
                      </Button>
                    )}
                    {selected.status !== "completed" && (
                      <Button size="sm" variant="outline" onClick={() => void handleStatus("completed")}>
                        Complete
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => void handleDelete()}>
                      <Trash2Icon className="h-4 w-4 text-destructive" />
                    </Button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div className="rounded-md border bg-muted/20 p-3">
                    <p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      North star
                    </p>
                    <p className="whitespace-pre-wrap text-sm">
                      {selected.north_star || "Not specified"}
                    </p>
                  </div>
                  <div className="rounded-md border bg-muted/20 p-3">
                    <p className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      Success criteria
                    </p>
                    <p className="whitespace-pre-wrap text-sm">
                      {selected.success_criteria || "Not specified"}
                    </p>
                  </div>
                </div>

                {selected.linked_task_ids.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-muted-foreground">Linked tasks:</span>
                    {selected.linked_task_ids.map((tid) => (
                      <Link key={tid} to={`/tasks/${tid}`}>
                        <Badge variant="secondary" className="hover:bg-accent">
                          #TSK{tid}
                        </Badge>
                      </Link>
                    ))}
                  </div>
                )}

                {/* Record checkpoint */}
                <div className="rounded-md border p-4">
                  <h3 className="mb-3 text-sm font-semibold">Record backcast checkpoint</h3>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-[12rem_minmax(0,1fr)]">
                    <div className="flex flex-col gap-1.5">
                      <Label>Verdict</Label>
                      <Select
                        value={verdict}
                        onValueChange={(v) => setVerdict(v as TrackCheckpointVerdict)}
                      >
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="closer">Closer</SelectItem>
                          <SelectItem value="unchanged">Unchanged</SelectItem>
                          <SelectItem value="further">Further</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label>Next best step</Label>
                      <Input
                        value={nextStep}
                        onChange={(e) => setNextStep(e.target.value)}
                        placeholder="Single clearest action for the next round"
                      />
                    </div>
                  </div>
                  <div className="mt-3 flex flex-col gap-1.5">
                    <Label>Evidence</Label>
                    <Textarea
                      rows={3}
                      value={evidence}
                      onChange={(e) => setEvidence(e.target.value)}
                      placeholder="Commit SHA, CI result, test count, PR link, or blocker details…"
                    />
                  </div>
                  <div className="mt-3 flex justify-end">
                    <Button size="sm" onClick={() => void handleCheckpoint()} disabled={postingCp}>
                      {postingCp ? "Recording…" : "Log checkpoint"}
                    </Button>
                  </div>
                </div>

                {/* Checkpoint timeline */}
                <div className="flex flex-col gap-2">
                  <h3 className="text-sm font-semibold">
                    Backcast history ({selected.checkpoints?.length ?? 0})
                  </h3>
                  {(selected.checkpoints ?? []).length === 0 ? (
                    <p className="text-sm text-muted-foreground">No checkpoints recorded yet.</p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {[...(selected.checkpoints ?? [])].reverse().map((cp) => (
                        <div key={cp.id} className="rounded-md border p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              {verdictIcon(cp.verdict)}
                              <span className="font-medium">Round {cp.round}</span>
                              <Badge variant="outline" className="capitalize">
                                {cp.verdict}
                              </Badge>
                            </div>
                            <span className="text-xs text-muted-foreground">
                              {cp.created_at ? new Date(cp.created_at).toLocaleString() : ""}
                            </span>
                          </div>
                          {cp.evidence_markdown && (
                            <p className="mt-2 whitespace-pre-wrap text-sm">{cp.evidence_markdown}</p>
                          )}
                          {cp.next_best_step && (
                            <p className="mt-1.5 text-xs text-muted-foreground">
                              <span className="font-medium text-foreground">Next:</span>{" "}
                              {cp.next_best_step}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Create track dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>New Track</DialogTitle>
            <DialogDescription>
              Define a north-star goal above tasks. Log backcast checkpoints each round; two misses
              raise a warning and three escalate automatically.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label>Title</Label>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Ship Phase 2 Orchestration Loop"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>North star</Label>
              <Textarea
                rows={2}
                value={northStar}
                onChange={(e) => setNorthStar(e.target.value)}
                placeholder="What does winning look like?"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Success criteria</Label>
              <Textarea
                rows={2}
                value={criteria}
                onChange={(e) => setCriteria(e.target.value)}
                placeholder="Observable, verifiable criteria"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Linked task IDs (comma-separated)</Label>
              <Input
                value={taskIdsText}
                onChange={(e) => setTaskIdsText(e.target.value)}
                placeholder="1639, 1645"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Token budget (optional)</Label>
                <Input
                  type="number"
                  min={0}
                  value={budgetTokens}
                  onChange={(e) => setBudgetTokens(e.target.value)}
                  placeholder="500000"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Time budget in minutes (optional)</Label>
                <Input
                  type="number"
                  min={0}
                  value={budgetMinutes}
                  onChange={(e) => setBudgetMinutes(e.target.value)}
                  placeholder="180"
                />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => void handleCreate()} disabled={saving || !title.trim()}>
              {saving ? "Creating…" : "Create track"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </V3Shell>
  )
}
