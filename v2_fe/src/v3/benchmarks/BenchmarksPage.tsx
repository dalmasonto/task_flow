/// Measured Toolbox Benchmarks page (#TSK1645).
/// Displays the `(entry_name, version, task_class)` leaderboard and raw runs,
/// with a dialog to record new benchmark observations.
import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { GaugeIcon, PlusIcon, RefreshCwIcon, TrophyIcon } from "lucide-react"

import { API_BASE_URL, withBearer } from "@/lib/auth-api"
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
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"

type BenchmarkRun = {
  id: number
  entry_name: string
  version: number
  task_class: string
  passed: boolean
  wall_ms: number
  tokens: number
  notes: string
  created_at: string | null
}

type LeaderRow = {
  entry_name: string
  version: number
  task_class: string
  runs: number
  passed: number
  pass_rate: number
  avg_wall_ms: number
  avg_tokens: number
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(
    `${API_BASE_URL}${path}`,
    withBearer({
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers as Record<string, string> | undefined),
      },
    }),
  )
  if (!res.ok) {
    const b = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(b?.error ?? `HTTP ${res.status}`)
  }
  return res.json() as Promise<T>
}

export function BenchmarksPage() {
  const { activeProject } = useWorkspace()
  const projectId = activeProject?.id ? Number(activeProject.id) : null

  const [leaderboard, setLeaderboard] = useState<LeaderRow[]>([])
  const [runs, setRuns] = useState<BenchmarkRun[]>([])
  const [filterName, setFilterName] = useState("")
  const [loading, setLoading] = useState(false)

  const [open, setOpen] = useState(false)
  const [entryName, setEntryName] = useState("")
  const [version, setVersion] = useState("1")
  const [taskClass, setTaskClass] = useState("general")
  const [passed, setPassed] = useState(true)
  const [wallMs, setWallMs] = useState("0")
  const [tokens, setTokens] = useState("0")
  const [notes, setNotes] = useState("")
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    if (!projectId) return
    setLoading(true)
    try {
      const qs = filterName.trim() ? `?entry_name=${encodeURIComponent(filterName.trim())}` : ""
      const res = await req<{ runs: BenchmarkRun[]; leaderboard: LeaderRow[] }>(
        `/api/taskflow/benchmarks/${projectId}${qs}`,
      )
      setLeaderboard(res.leaderboard)
      setRuns(res.runs)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to load benchmarks")
    } finally {
      setLoading(false)
    }
  }, [projectId, filterName])

  useEffect(() => {
    void load()
  }, [load])

  async function handleRecord() {
    if (!projectId || !entryName.trim()) return
    setSaving(true)
    try {
      await req(`/api/taskflow/benchmarks/${projectId}`, {
        method: "POST",
        body: JSON.stringify({
          entry_name: entryName.trim(),
          version: Number(version) || 1,
          task_class: taskClass.trim() || "general",
          passed,
          wall_ms: Math.max(0, Number(wallMs) || 0),
          tokens: Math.max(0, Number(tokens) || 0),
          notes: notes.trim(),
        }),
      })
      toast.success("Benchmark run recorded")
      setOpen(false)
      setNotes("")
      await load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to record benchmark")
    } finally {
      setSaving(false)
    }
  }

  return (
    <V3Shell title="Benchmarks">
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <GaugeIcon className="h-5 w-5 text-muted-foreground" />
            <h1 className="text-lg font-semibold">Measured Toolbox Benchmarks</h1>
            <Badge variant="secondary">{runs.length} runs</Badge>
          </div>
          <div className="flex items-center gap-2">
            <Input
              className="h-8 w-48"
              placeholder="Filter by entry name…"
              value={filterName}
              onChange={(e) => setFilterName(e.target.value)}
            />
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCwIcon className="mr-1.5 h-3.5 w-3.5" /> Refresh
            </Button>
            <Button size="sm" onClick={() => setOpen(true)} disabled={!projectId}>
              <PlusIcon className="mr-1.5 h-4 w-4" /> Record run
            </Button>
          </div>
        </div>

        {/* Leaderboard */}
        <div className="rounded-lg border bg-card">
          <div className="flex items-center gap-2 border-b px-4 py-3">
            <TrophyIcon className="h-4 w-4 text-amber-500" />
            <h2 className="text-sm font-semibold">Version Leaderboard</h2>
          </div>
          {leaderboard.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">
              No benchmark runs yet. Record runs via this page or the <code>record_benchmark</code> MCP tool.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b bg-muted/40 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">Entry</th>
                    <th className="px-4 py-2 font-medium">Version</th>
                    <th className="px-4 py-2 font-medium">Task class</th>
                    <th className="px-4 py-2 font-medium">Pass rate</th>
                    <th className="px-4 py-2 font-medium">Runs</th>
                    <th className="px-4 py-2 font-medium">Avg wall</th>
                    <th className="px-4 py-2 font-medium">Avg tokens</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {leaderboard.map((row) => (
                    <tr key={`${row.entry_name}-${row.version}-${row.task_class}`} className="hover:bg-muted/30">
                      <td className="px-4 py-2 font-medium">{row.entry_name}</td>
                      <td className="px-4 py-2">
                        <Badge variant="outline">v{row.version}</Badge>
                      </td>
                      <td className="px-4 py-2">{row.task_class}</td>
                      <td className="px-4 py-2 font-semibold">
                        {Math.round(row.pass_rate * 100)}%
                      </td>
                      <td className="px-4 py-2">
                        {row.passed}/{row.runs}
                      </td>
                      <td className="px-4 py-2">{row.avg_wall_ms.toLocaleString()} ms</td>
                      <td className="px-4 py-2">{row.avg_tokens.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Recent runs */}
        <div className="rounded-lg border bg-card">
          <div className="border-b px-4 py-3">
            <h2 className="text-sm font-semibold">Recent Runs ({runs.length})</h2>
          </div>
          {runs.length === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">No runs recorded.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b bg-muted/40 text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium">Result</th>
                    <th className="px-4 py-2 font-medium">Entry</th>
                    <th className="px-4 py-2 font-medium">Version</th>
                    <th className="px-4 py-2 font-medium">Class</th>
                    <th className="px-4 py-2 font-medium">Wall ms</th>
                    <th className="px-4 py-2 font-medium">Tokens</th>
                    <th className="px-4 py-2 font-medium">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {runs.map((r) => (
                    <tr key={r.id} className="hover:bg-muted/30">
                      <td className="px-4 py-2">
                        {r.passed ? (
                          <Badge variant="outline" className="border-emerald-500/60 text-emerald-600 dark:text-emerald-400">
                            pass
                          </Badge>
                        ) : (
                          <Badge variant="destructive">fail</Badge>
                        )}
                      </td>
                      <td className="px-4 py-2 font-medium">{r.entry_name}</td>
                      <td className="px-4 py-2">v{r.version}</td>
                      <td className="px-4 py-2">{r.task_class}</td>
                      <td className="px-4 py-2">{r.wall_ms.toLocaleString()}</td>
                      <td className="px-4 py-2">{r.tokens.toLocaleString()}</td>
                      <td className="max-w-xs truncate px-4 py-2 text-muted-foreground">
                        {r.notes || "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Record Benchmark Run</DialogTitle>
            <DialogDescription>
              Log a repeatable outcome for a Toolbox skill or script version.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-[1fr_5rem] gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Entry name</Label>
                <Input value={entryName} onChange={(e) => setEntryName(e.target.value)} placeholder="backcast-skill" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Version</Label>
                <Input type="number" min={1} value={version} onChange={(e) => setVersion(e.target.value)} />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Task class</Label>
              <Input value={taskClass} onChange={(e) => setTaskClass(e.target.value)} placeholder="planning" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Wall time (ms)</Label>
                <Input type="number" min={0} value={wallMs} onChange={(e) => setWallMs(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Tokens</Label>
                <Input type="number" min={0} value={tokens} onChange={(e) => setTokens(e.target.value)} />
              </div>
            </div>
            <div className="flex items-center justify-between rounded-md border px-3 py-2">
              <Label htmlFor="bm-passed">Passed fixture</Label>
              <Switch id="bm-passed" checked={passed} onCheckedChange={setPassed} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Notes (optional)</Label>
              <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={() => void handleRecord()} disabled={saving || !entryName.trim()}>
              {saving ? "Saving…" : "Save run"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </V3Shell>
  )
}
