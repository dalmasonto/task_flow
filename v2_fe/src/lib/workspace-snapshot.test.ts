import "fake-indexeddb/auto"
import { describe, expect, it } from "vitest"

import type { TaskflowProjectSummary, TaskflowWorkspace } from "@/lib/taskflow-api"
import { clearSnapshots, mergeFreshCore, readSnapshot, writeSnapshot } from "@/lib/workspace-snapshot"

const ws = (over: Partial<Record<string, unknown>>) => ({ project: { id: 2 }, members: [], invites: [], taskSessions: [], agents: [], tasks: [], agentMessages: [], ...over }) as unknown as TaskflowWorkspace
const summary = { projects: [{ id: 2 }], taskCounts: {}, reviewCounts: {} } as unknown as TaskflowProjectSummary

describe("workspace snapshot", () => {
  it("round-trips per user and clears on sign-out", async () => {
    await writeSnapshot(7, summary, ws({ agents: [{ id: 1 }] }))
    expect((await readSnapshot(7))?.workspace.agents).toEqual([{ id: 1 }])
    expect(await readSnapshot(8)).toBeNull()
    await clearSnapshots()
    expect(await readSnapshot(7)).toBeNull()
  })

  it("folds fresh core fields in and keeps slices loaded meanwhile", () => {
    const painted = ws({ agents: [{ id: 1 }], tasks: [{ id: 50 }], agentMessages: [{ id: 9 }] })
    const fresh = ws({ agents: [{ id: 1 }, { id: 3 }], members: [{ id: 4 }] })
    const merged = mergeFreshCore(painted, fresh)
    expect(merged.agents).toEqual([{ id: 1 }, { id: 3 }])
    expect(merged.members).toEqual([{ id: 4 }])
    expect(merged.tasks).toEqual([{ id: 50 }])
    expect(merged.agentMessages).toEqual([{ id: 9 }])
  })
})
