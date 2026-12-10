import { describe, expect, it } from "vitest"

import { composeTranscript, oldestHistorySequence } from "./terminal-frames"
import type { TerminalLine } from "./workspace-view"

let nextId = 1
const f = (stream: string, content: string, sequence: number): TerminalLine => ({ stream, content, sequence, id: nextId++ })

describe("composeTranscript", () => {
  it("no frames: nothing to render", () => {
    expect(composeTranscript([])).toEqual({ history: [], screen: null })
  })

  it("keeps EVERY history row and shows only the newest screen below it", () => {
    const frames = [
      f("snapshot", "screen v1", 1),
      f("stdout", "row a", 2),
      f("snapshot", "screen v2", 3),
      f("stdout", "row b", 4),
      f("snapshot", "screen v3", 5),
    ]
    const out = composeTranscript(frames)
    expect(out.history.map((r) => r.content)).toEqual(["row a", "row b"])
    expect(out.screen?.content).toBe("screen v3")
  })

  it("merges earlier pages with live frames: de-duplicated by id, ordered by sequence", () => {
    const old1 = f("stdout", "old 1", 1)
    const old2 = f("stdout", "old 2", 2)
    const live3 = f("stdout", "live 3", 3)
    const screen = f("snapshot", "now", 4)
    // The live window overlaps the loaded page (old2 is in both).
    const out = composeTranscript([old2, live3, screen], [old2, old1])
    expect(out.history.map((r) => r.content)).toEqual(["old 1", "old 2", "live 3"])
    expect(out.screen?.content).toBe("now")
  })

  it("leaves placeholder lines (no sequence) in their given order", () => {
    const lines: TerminalLine[] = [
      { stream: "system", content: "agent session x" },
      { stream: "system", content: "No terminal stream for this session." },
    ]
    expect(composeTranscript(lines).history).toEqual(lines)
  })
})

describe("oldestHistorySequence", () => {
  it("is where Load earlier continues from", () => {
    expect(oldestHistorySequence([])).toBeNull()
    expect(oldestHistorySequence([f("stdout", "b", 9), f("stdout", "a", 4)])).toBe(4)
  })
})
