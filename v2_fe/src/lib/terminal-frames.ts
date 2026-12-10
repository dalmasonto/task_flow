/// #1493: how a mirrored session's frames compose into the visible transcript.
///
/// A `snapshot` frame is a keyframe (a whole screen, or the scrollback window
/// a diff stream continues from). Frames AFTER the newest snapshot are the
/// diff appends (`stdout` lines) that extend it — rendering only the newest
/// snapshot would drop everything the diffs added. Frames before the newest
/// snapshot are superseded history and never render.
import type { TerminalLine } from "@/lib/workspace-view"

export interface TranscriptView {
  /// The newest snapshot (keyframe), or null when the session only streamed lines.
  snapshot: TerminalLine | null
  /// Non-snapshot frames after the keyframe (or all frames when there is none).
  after: TerminalLine[]
}

export function transcriptAfterSnapshot(frames: TerminalLine[]): TranscriptView {
  let index = -1
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    if (frames[i]?.stream === "snapshot") {
      index = i
      break
    }
  }
  if (index === -1) return { snapshot: null, after: frames }
  return { snapshot: frames[index]!, after: frames.slice(index + 1) }
}
