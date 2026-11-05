/// Resizable side panels (#1083): the width rules, kept pure for tests, plus a
/// hook that remembers each panel's width per user (localStorage) and page.
///
/// Rules: each panel has its own min and max; the canvas between the panels
/// always keeps at least `CANVAS_MIN` px, so widening one panel can never
/// squeeze the canvas away — the panel stops growing instead.

import { useCallback, useState } from "react"

export const CANVAS_MIN = 360

export type PanelSpec = { key: string; min: number; max: number; initial: number }

export const DESIGN_CHAT_PANEL: PanelSpec = { key: "design.chat", min: 280, max: 640, initial: 380 }
export const DESIGN_SIDE_PANEL: PanelSpec = { key: "design.side", min: 280, max: 560, initial: 380 }

/// Clamp a requested width: inside the panel's own range, and never so wide
/// that the canvas drops below `CANVAS_MIN` given the room the row has and the
/// width of the other panel. When the row is too small for even the minimum,
/// the minimum wins (the panels are sheets below `lg` anyway).
export function clampPanelWidth(
  requested: number,
  spec: Pick<PanelSpec, "min" | "max">,
  rowWidth: number,
  otherPanelWidth: number,
): number {
  const roomLeft = rowWidth > 0 ? rowWidth - otherPanelWidth - CANVAS_MIN : spec.max
  const max = Math.max(spec.min, Math.min(spec.max, roomLeft))
  return Math.round(Math.max(spec.min, Math.min(requested, max)))
}

/// One keyboard step: 16 px, or 64 px with Shift. `direction` is +1 to widen.
export function keyboardStep(shift: boolean, direction: 1 | -1): number {
  return (shift ? 64 : 16) * direction
}

const storageKey = (key: string) => `taskflow.panelWidth.${key}`

export function readPanelWidth(spec: PanelSpec): number {
  try {
    const n = Number(localStorage.getItem(storageKey(spec.key)))
    return Number.isFinite(n) && n >= spec.min && n <= spec.max ? n : spec.initial
  } catch {
    return spec.initial
  }
}

/// The panel's width with a setter that persists it. Saving happens on commit
/// (drag end, key press, reset), not per pointer move.
export function usePanelWidth(spec: PanelSpec) {
  const [width, setWidthState] = useState(() => readPanelWidth(spec))
  const setWidth = useCallback(
    (next: number, persist = true) => {
      setWidthState(next)
      if (!persist) return
      try {
        localStorage.setItem(storageKey(spec.key), String(next))
      } catch {
        /* private mode: the width just won't stick */
      }
    },
    [spec.key],
  )
  return [width, setWidth] as const
}

export type PanelState = { stored: number; spec: Pick<PanelSpec, "min" | "max">; open: boolean }

/// The widths to RENDER (#1083 review), derived on every render from the stored
/// ones — which are never rewritten by this — so a width saved on a wide screen
/// cannot squeeze the canvas on a narrow one, or when the other panel opens.
/// The most recently dragged panel (`priority`) keeps its width first; the other
/// takes what is left. A closed panel renders 0.
export function fitPanels(rowWidth: number, a: PanelState, b: PanelState, priority: "a" | "b"): [number, number] {
  const [first, second] = priority === "a" ? [a, b] : [b, a]
  const w1 = first.open ? clampPanelWidth(first.stored, first.spec, rowWidth, second.open ? second.spec.min : 0) : 0
  const w2 = second.open ? clampPanelWidth(second.stored, second.spec, rowWidth, w1) : 0
  return priority === "a" ? [w1, w2] : [w2, w1]
}
