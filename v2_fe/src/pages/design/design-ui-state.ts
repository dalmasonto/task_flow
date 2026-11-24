/// Per-user canvas viewport state, in Dexie (IndexedDB).
///
/// This is the "what am I looking at right now" half of the design state split:
/// open pages, selected devices, zoom/pan, tool, panel tab, preview theme. It is
/// per-user and per-browser on purpose — none of it is a fact about the project.
/// The SHARED half (which arrangement, how pages are grouped) lives on the
/// server as a `design_layout` row; see `design-layout.ts`.
///
/// Keyed `[userId, projectId]` rather than by project alone: IndexedDB is per
/// browser profile, so two accounts signing in on the same machine would
/// otherwise inherit each other's canvas.
///
/// Lives in `pages/design/` rather than `lib/` so it can take the zoom bounds
/// straight from `design-canvas`, the same way `canvas-view.ts` does.

import Dexie, { type Table } from "dexie"

import { DEVICE_PRESETS, DEFAULT_DEVICE_ID } from "@/lib/design-devices"
import { MAX_SCALE, MIN_SCALE, type CanvasTransform } from "./design-canvas"
import { type CanvasTool } from "./canvas-tools"
import { type DesignTab } from "./design-tabs"

export type DesignUIState = {
  userId: number
  projectId: number
  openRoutes: string[]
  deviceIds: string[]
  transform: CanvasTransform
  canvasTool: CanvasTool
  rightTab: DesignTab
  theme: string
  updatedAt: number
}

/// The row identity: this user, in this project.
export type DesignUIKey = [number, number]

const TOOLS: CanvasTool[] = ["select", "pan"]
const TABS: DesignTab[] = ["inspect", "comments", "components", "tokens", "pages"]
const DEVICE_IDS = new Set(DEVICE_PRESETS.map((d) => d.id))

const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []

const num = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback

/// Tolerant parse. Returns null when the record is too damaged to trust, so the
/// caller seeds a fresh one instead of hydrating a half-state.
///
/// Every field is clamped or defaulted rather than rejected: a record written by
/// another build (or edited by hand in devtools) must degrade to something
/// renderable, because the alternative is a canvas stuck at an impossible zoom
/// with no UI to fix it.
export function parseUIState(raw: unknown, userId: number, projectId: number): DesignUIState | null {
  if (!raw || typeof raw !== "object") return null
  const obj = raw as Record<string, unknown>

  const openRoutes = asStrings(obj.openRoutes)
  const deviceIds = asStrings(obj.deviceIds).filter((id) => DEVICE_IDS.has(id))
  if (!deviceIds.length) deviceIds.push(DEFAULT_DEVICE_ID)

  const t = (obj.transform ?? {}) as Record<string, unknown>
  const transform: CanvasTransform = {
    x: num(t.x, 40),
    y: num(t.y, 40),
    // Clamped, not merely defaulted: a stale scale is the one field that can
    // make the canvas unreadable.
    scale: Math.min(MAX_SCALE, Math.max(MIN_SCALE, num(t.scale, 0.6))),
  }

  const canvasTool = TOOLS.includes(obj.canvasTool as CanvasTool)
    ? (obj.canvasTool as CanvasTool)
    : "select"
  const rightTab = TABS.includes(obj.rightTab as DesignTab) ? (obj.rightTab as DesignTab) : "pages"
  const theme = typeof obj.theme === "string" ? obj.theme : "light"

  return {
    userId,
    projectId,
    openRoutes,
    deviceIds,
    transform,
    canvasTool,
    rightTab,
    theme,
    updatedAt: num(obj.updatedAt, Date.now()),
  }
}

/// One table. The compound key is what makes "this user in this project" the
/// identity, so a second project starts clean.
///
/// `Table<DesignUIState, DesignUIKey>` rather than the usual
/// `EntityTable<T, "userId">` umbrella: `EntityTable<T, "userId" | "projectId">`
/// distributes that union of prop names to `number`, so it would type the key as
/// a bare id and let `get(4)` compile against a table whose real key is the pair.
/// #1083: side-panel widths, per user and per panel (`design.chat`,
/// `db.side`…), so a reload keeps them. They sit with the canvas settings.
export type PanelWidthRow = { userId: number; key: string; width: number; updatedAt: number }

/// A canvas's last pan and zoom, per user and per canvas (`db.<project>`).
export type ViewportRow = { userId: number; key: string; x: number; y: number; zoom: number; updatedAt: number }

/// Panel open/closed state, per user and per panel (`design.chat.wide`,
/// `db.chat`, `chat.side`…), beside the widths.
export type PanelPrefRow = { userId: number; key: string; open: boolean; updatedAt: number }

const db = new Dexie("taskflow_design_ui") as Dexie & {
  canvas: Table<DesignUIState, DesignUIKey>
  panels: Table<PanelWidthRow, [number, string]>
  panelPrefs: Table<PanelPrefRow, [number, string]>
  viewports: Table<ViewportRow, [number, string]>
}
db.version(1).stores({ canvas: "[userId+projectId]" })
// v2 adds `panels`. Never edit the v1 line: installed browsers upgrade by
// running each declaration in order.
db.version(2).stores({ canvas: "[userId+projectId]", panels: "[userId+key]" })
// v3 adds `panelPrefs` (which panels are open).
db.version(3).stores({ canvas: "[userId+projectId]", panels: "[userId+key]", panelPrefs: "[userId+key]" })
// v4 adds `viewports` (the Database map's pan and zoom).
db.version(4).stores({ canvas: "[userId+projectId]", panels: "[userId+key]", panelPrefs: "[userId+key]", viewports: "[userId+key]" })

export { db }

export async function readUIState(
  userId: number,
  projectId: number,
): Promise<DesignUIState | null> {
  const fromMirror = () => {
    const mirror = readMirror(userId, projectId)
    return mirror ? parseUIState(mirror, userId, projectId) : null
  }
  try {
    // IndexedDB can hang rather than fail (a tab on an older schema blocks
    // the upgrade), so it gets 1.5 s; the localStorage mirror answers then.
    const row = await Promise.race([db.canvas.get([userId, projectId]), new Promise<undefined>((res) => setTimeout(() => res(undefined), 1500))])
    return row ? parseUIState(row, userId, projectId) : fromMirror()
  } catch {
    // IndexedDB can be unavailable (private window, blocked site data): the
    // mirror keeps the canvas remembering.
    return fromMirror()
  }
}

const mirrorKey = (userId: number, projectId: number) => `taskflow.designUI.${userId}.${projectId}`

function readMirror(userId: number, projectId: number): unknown {
  try {
    return JSON.parse(localStorage.getItem(mirrorKey(userId, projectId)) ?? "null")
  } catch {
    return null
  }
}

export async function writeUIState(state: DesignUIState): Promise<void> {
  // A synchronous mirror first: it survives a blocked or failing IndexedDB.
  try {
    localStorage.setItem(mirrorKey(state.userId, state.projectId), JSON.stringify(state))
  } catch {
    /* private mode or full: IndexedDB below still tries */
  }
  try {
    await db.canvas.put({ ...state, updatedAt: Date.now() })
  } catch {
    // Losing a viewport is not worth surfacing.
  }
}

export async function readPanelWidthRow(userId: number, key: string): Promise<number | null> {
  try {
    return (await db.panels.get([userId, key]))?.width ?? null
  } catch {
    return null
  }
}

export async function writePanelWidthRow(userId: number, key: string, width: number): Promise<void> {
  try {
    await db.panels.put({ userId, key, width, updatedAt: Date.now() })
  } catch {
    // A width that doesn't stick is not worth surfacing.
  }
}

export async function readPanelOpenRow(userId: number, key: string): Promise<boolean | null> {
  try {
    return (await db.panelPrefs.get([userId, key]))?.open ?? null
  } catch {
    return null
  }
}

export async function writePanelOpenRow(userId: number, key: string, open: boolean): Promise<void> {
  try {
    await db.panelPrefs.put({ userId, key, open, updatedAt: Date.now() })
  } catch {
    // A panel state that doesn't stick is not worth surfacing.
  }
}

export async function readViewportRow(userId: number, key: string): Promise<{ x: number; y: number; zoom: number } | null> {
  try {
    const row = await db.viewports.get([userId, key])
    return row && [row.x, row.y, row.zoom].every(Number.isFinite) && row.zoom > 0 ? { x: row.x, y: row.y, zoom: row.zoom } : null
  } catch {
    return null
  }
}

export async function writeViewportRow(userId: number, key: string, v: { x: number; y: number; zoom: number }): Promise<void> {
  try {
    await db.viewports.put({ userId, key, ...v, updatedAt: Date.now() })
  } catch {
    // A view that doesn't stick is not worth surfacing.
  }
}
