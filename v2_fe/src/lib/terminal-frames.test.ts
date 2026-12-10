import { describe, expect, it } from "vitest"

import { transcriptAfterSnapshot } from "./terminal-frames"
import type { TerminalLine } from "./workspace-view"

const f = (stream: string, content: string): TerminalLine => ({ stream, content })

describe("transcriptAfterSnapshot", () => {
  it("no frames: nothing to render", () => {
    expect(transcriptAfterSnapshot([])).toEqual({ snapshot: null, after: [] })
  })

  it("lines only: everything is the transcript", () => {
    const frames = [f("stdout", "a"), f("stdout", "b")]
    expect(transcriptAfterSnapshot(frames)).toEqual({ snapshot: null, after: frames })
  })

  it("snapshot only (the pre-diff TUI mirror): just the keyframe", () => {
    const frames = [f("snapshot", "screen v1"), f("snapshot", "screen v2")]
    expect(transcriptAfterSnapshot(frames)).toEqual({ snapshot: frames[1], after: [] })
  })

  it("keyframe plus diff appends: appends ride after the keyframe", () => {
    const frames = [
      f("snapshot", "old keyframe"),
      f("stdout", "before"),
      f("snapshot", "scrollback window\nline1"),
      f("stdout", "line2"),
      f("stdout", "line3"),
    ]
    expect(transcriptAfterSnapshot(frames)).toEqual({
      snapshot: frames[2],
      after: [frames[3], frames[4]],
    })
  })
})
