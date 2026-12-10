/// #1493 (append-only): how a mirrored session's frames compose into what a
/// watcher reads.
///
/// The mirror stores two kinds of frame:
/// - HISTORY (`stdout`/`stderr`/`stdin`/`system`): rows that scrolled off the
///   agent's screen. Append-only, never deleted — together they are everything
///   the session showed, in order.
/// - `snapshot`: the agent's CURRENT screen. It replaces the previous one (the
///   server keeps only the newest few), so only the newest is shown, below
///   the history — history + live screen reads as one continuous terminal.
///
/// Frames come from two places: the live workspace (realtime + the initial
/// newest page) and older pages the reader loaded with "Load earlier". They
/// can overlap, so they are merged by id and ordered by `sequence`.
import type { TerminalLine } from "@/lib/workspace-view"

export interface ComposedTranscript {
  /// Every history row known so far, oldest first.
  history: TerminalLine[]
  /// The newest live screen, or null when the session never sent one.
  screen: TerminalLine | null
}

const order = (a: TerminalLine, b: TerminalLine) =>
  (a.sequence ?? 0) - (b.sequence ?? 0) || (a.id ?? 0) - (b.id ?? 0)

export function composeTranscript(live: TerminalLine[], earlier: TerminalLine[] = []): ComposedTranscript {
  const seen = new Set<number>()
  const merged: TerminalLine[] = []
  for (const frame of [...earlier, ...live]) {
    if (frame.id != null) {
      if (seen.has(frame.id)) continue
      seen.add(frame.id)
    }
    merged.push(frame)
  }
  // Frames without a sequence (the "no stream yet" placeholder lines) keep
  // their given order; real frames sort by their per-session sequence.
  if (merged.every((f) => f.sequence != null)) merged.sort(order)

  let screen: TerminalLine | null = null
  const history: TerminalLine[] = []
  for (const frame of merged) {
    if (frame.stream === "snapshot") screen = frame
    else history.push(frame)
  }
  return { history, screen }
}

/// The oldest history sequence known — where "Load earlier" continues from.
export function oldestHistorySequence(history: TerminalLine[]): number | null {
  let oldest: number | null = null
  for (const frame of history) {
    if (frame.sequence == null) continue
    if (oldest == null || frame.sequence < oldest) oldest = frame.sequence
  }
  return oldest
}
