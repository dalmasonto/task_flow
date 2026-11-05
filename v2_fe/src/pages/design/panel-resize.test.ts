/// #1083: resizable panels never squeeze the canvas, and stay in their range.
import { describe, expect, it } from "vitest"

import { CANVAS_MIN, DESIGN_CHAT_PANEL, clampPanelWidth, keyboardStep } from "./panel-resize"

describe("clampPanelWidth", () => {
  it("keeps a width inside the panel's own range", () => {
    expect(clampPanelWidth(100, DESIGN_CHAT_PANEL, 2000, 380)).toBe(DESIGN_CHAT_PANEL.min)
    expect(clampPanelWidth(900, DESIGN_CHAT_PANEL, 4000, 380)).toBe(DESIGN_CHAT_PANEL.max)
    expect(clampPanelWidth(450, DESIGN_CHAT_PANEL, 2000, 380)).toBe(450)
  })

  it("stops growing before the canvas drops under its minimum", () => {
    // 1200 row, other panel 380: at most 1200 - 380 - 360 = 460 px.
    expect(clampPanelWidth(640, DESIGN_CHAT_PANEL, 1200, 380)).toBe(1200 - 380 - CANVAS_MIN)
  })

  it("lets the panel use the room a closed panel frees", () => {
    expect(clampPanelWidth(640, DESIGN_CHAT_PANEL, 1200, 0)).toBe(640)
  })

  it("never goes below the panel minimum, even on a cramped row", () => {
    expect(clampPanelWidth(500, DESIGN_CHAT_PANEL, 800, 380)).toBe(DESIGN_CHAT_PANEL.min)
  })
})

describe("keyboardStep", () => {
  it("is 16 px, or 64 px with Shift", () => {
    expect(keyboardStep(false, 1)).toBe(16)
    expect(keyboardStep(true, -1)).toBe(-64)
  })
})
