/// #1083: resizable panels never squeeze the canvas, and stay in their range.
import { describe, expect, it } from "vitest"

import { CANVAS_MIN, DESIGN_CHAT_PANEL, clampPanelWidth, fitPanels, keyboardStep } from "./panel-resize"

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

describe("fitPanels (widths saved on a wide screen, opened on a narrow one)", () => {
  const chat = (stored: number, open = true) => ({ stored, spec: DESIGN_CHAT_PANEL, open })
  const side = (stored: number, open = true) => ({ stored, spec: { min: 280, max: 560 }, open })

  it("keeps the canvas at its minimum: 640 + 560 saved, a 1280 row", () => {
    const [c, s] = fitPanels(1280, chat(640), side(560), "a")
    expect(1280 - c - s).toBeGreaterThanOrEqual(CANVAS_MIN)
    expect(c).toBe(1280 - 280 - CANVAS_MIN) // the dragged panel keeps what it can
    expect(s).toBe(280)
  })

  it("gives the most recently dragged panel priority", () => {
    const [c, s] = fitPanels(1280, chat(640), side(560), "b")
    expect(s).toBe(560) // its own max fits beside the chat's minimum
    expect(c).toBe(1280 - 560 - CANVAS_MIN) // the chat takes what is left
    expect(1280 - c - s).toBe(CANVAS_MIN)
  })

  it("draws a closed panel as 0 and lets the open one use the room", () => {
    expect(fitPanels(1280, chat(640), side(560, false), "b")).toEqual([640, 0])
  })

  it("leaves widths alone when there is room", () => {
    expect(fitPanels(2400, chat(500), side(400), "a")).toEqual([500, 400])
  })
})
