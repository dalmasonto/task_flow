/// #1518: agents waiting on me, in EVERY project, grouped for the header's
/// alert. An agent paused on a question does nothing until it is answered, and
/// the per-project banner only speaks for the project on screen.
import type { WaitingPrompt } from "./use-sidebar-data"

export type WaitingGroup = { project: number; name: string; current: boolean; items: WaitingPrompt[] }

const oldest = (items: WaitingPrompt[]) => Math.min(...items.map((w) => Date.parse(w.at) || 0))

/// One group per project: the one on screen first, then whichever has waited
/// longest; inside a group, longest-waiting first.
export function groupWaiting(waiting: WaitingPrompt[], nameOf: (project: number) => string | null, current: number | null): WaitingGroup[] {
  const by = new Map<number, WaitingPrompt[]>()
  for (const w of waiting) by.set(w.project, [...(by.get(w.project) ?? []), w])
  return [...by.entries()]
    .map(([project, items]) => ({
      project,
      name: nameOf(project) ?? `Project ${project}`,
      current: project === current,
      items: [...items].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    }))
    .sort((a, b) => Number(b.current) - Number(a.current) || oldest(a.items) - oldest(b.items))
}

/// The button's label: "1 waiting", "3 waiting".
export function waitingLabel(waiting: WaitingPrompt[]): string {
  return `${waiting.length} waiting`
}

/// What a screen reader hears: how many, and across how many projects.
export function waitingAria(waiting: WaitingPrompt[]): string {
  const projects = new Set(waiting.map((w) => w.project)).size
  const q = waiting.length === 1 ? "1 agent question is" : `${waiting.length} agent questions are`
  return projects > 1 ? `${q} waiting on you across ${projects} projects` : `${q} waiting on you`
}
