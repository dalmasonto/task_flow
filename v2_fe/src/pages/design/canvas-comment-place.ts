/// Where the on-canvas comment box goes (#1060). Pure, so the flip and clamp
/// rules are unit-tested without a DOM.

export type ScreenRect = { left: number; top: number; width: number; height: number }

export const BOX_W = 288
export const BOX_H = 280
const GAP = 12
const EDGE = 8

/// Where the box goes, in the canvas container's pixels. Pure, for tests.
/// Preference: right of the element, then left, then below, then above; the
/// chosen spot is then clamped so the whole box stays inside the container.
export function placeCommentBox(
  anchor: ScreenRect,
  container: { width: number; height: number },
  box: { width: number; height: number } = { width: BOX_W, height: BOX_H },
): { left: number; top: number; side: "right" | "left" | "below" | "above" } {
  const clampX = (x: number) => Math.max(EDGE, Math.min(x, container.width - box.width - EDGE))
  const clampY = (y: number) => Math.max(EDGE, Math.min(y, container.height - box.height - EDGE))
  const right = anchor.left + anchor.width + GAP
  if (right + box.width <= container.width - EDGE) return { left: right, top: clampY(anchor.top), side: "right" }
  const left = anchor.left - GAP - box.width
  if (left >= EDGE) return { left, top: clampY(anchor.top), side: "left" }
  const below = anchor.top + anchor.height + GAP
  if (below + box.height <= container.height - EDGE) return { left: clampX(anchor.left), top: below, side: "below" }
  return { left: clampX(anchor.left), top: clampY(anchor.top - GAP - box.height), side: "above" }
}


/// How the box shows (#1060 review): a phone gets the bottom sheet; otherwise it
/// floats at its element — or stays MOUNTED BUT HIDDEN while the element is
/// panned or zoomed out of view, so a half-written comment is never thrown away.
/// Only Esc, Send or picking another element closes it.
export function boxMode(anchor: ScreenRect | null, narrow: boolean): "sheet" | "floating" | "hidden" {
  if (narrow) return "sheet"
  return anchor ? "floating" : "hidden"
}
