/// Which agent a design comment goes to by default (#1060).
///
/// The comment box's "To" picker starts on the agent you last sent to in this
/// project, so a run of comments to the same agent is one click each. Kept in
/// localStorage per project: it is a convenience, never a source of truth, so a
/// stale or deleted id simply falls back to the first agent in the list.

import { useCallback, useEffect, useState } from "react"

import { fetchDesignAgents, type DesignAgent } from "@/lib/design-api"

const key = (projectId: number) => `taskflow.design.lastAgent.${projectId}`

export function readLastAgent(projectId: number): number | null {
  try {
    const raw = localStorage.getItem(key(projectId))
    const n = raw ? Number(raw) : NaN
    return Number.isInteger(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

export function writeLastAgent(projectId: number, agentId: number): void {
  try {
    localStorage.setItem(key(projectId), String(agentId))
  } catch {
    /* private mode: the default just won't stick */
  }
}

/// Pick the default: the remembered agent if it is still in the list, else the
/// first one. Pure, so the rule is testable without a DOM.
export function pickDefaultAgent(agents: DesignAgent[], remembered: number | null): number | null {
  if (remembered !== null && agents.some((a) => a.id === remembered)) return remembered
  return agents[0]?.id ?? null
}

/// The project's agents plus the current default, with a setter that also
/// remembers the choice.
export function useDesignAgents(projectId: number | null) {
  const [agents, setAgents] = useState<DesignAgent[]>([])
  const [agentId, setAgentIdState] = useState<number | null>(null)

  useEffect(() => {
    if (!projectId) return
    let cancelled = false
    fetchDesignAgents(projectId)
      .then((rows) => {
        if (cancelled) return
        setAgents(rows)
        setAgentIdState(pickDefaultAgent(rows, readLastAgent(projectId)))
      })
      .catch(() => null)
    return () => {
      cancelled = true
    }
  }, [projectId])

  const setAgentId = useCallback(
    (id: number) => {
      setAgentIdState(id)
      if (projectId) writeLastAgent(projectId, id)
    },
    [projectId],
  )

  return { agents, agentId, setAgentId }
}
