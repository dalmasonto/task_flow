/// Minimal ANSI SGR parser for mirrored tmux panes.
///
/// tmux `capture-pane -e` output carries colour/attribute escapes so the web
/// terminal can look like the real one. This parser turns a frame into styled
/// spans: SGR (`m`) sequences set colours/attributes; every other escape
/// (cursor movement, erase, OSC hyperlinks/titles, charset switches) is
/// dropped, never interpreted — a pane can colour text but cannot move the
/// cursor, inject links, or run anything in the page. Unterminated trailing
/// escapes (a frame cut mid-sequence) are dropped rather than shown.

export interface AnsiSpan {
  text: string
  fg?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  reverse?: boolean
}

interface Style {
  fg?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  reverse?: boolean
}

/// The 16 base colours, VS Code dark flavour — these render on the dark
/// terminal surfaces, so black is a visible grey, not pure #000.
const PALETTE_16 = [
  "#1e1e1e", "#cd3131", "#0dbc79", "#e5e510",
  "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543",
  "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
]

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255]

function color256(n: number): string {
  if (n < 16) return PALETTE_16[n] ?? "#cccccc"
  if (n >= 232) {
    const v = 8 + (n - 232) * 10
    return `rgb(${v}, ${v}, ${v})`
  }
  const idx = n - 16
  const r = CUBE_LEVELS[Math.floor(idx / 36)] ?? 0
  const g = CUBE_LEVELS[Math.floor((idx % 36) / 6)] ?? 0
  const b = CUBE_LEVELS[idx % 6] ?? 0
  return `rgb(${r}, ${g}, ${b})`
}

function applySgr(style: Style, params: number[]): Style {
  const next: Style = { ...style }
  let i = 0
  const at = (k: number) => params[i + k]
  while (i < params.length) {
    const code = params[i] ?? 0
    if (code === 0) {
      delete next.fg; delete next.bg
      delete next.bold; delete next.dim; delete next.italic; delete next.underline; delete next.reverse
      i += 1
    } else if (code === 1) { next.bold = true; i += 1 }
    else if (code === 2) { next.dim = true; i += 1 }
    else if (code === 3) { next.italic = true; i += 1 }
    else if (code === 4) { next.underline = true; i += 1 }
    else if (code === 7) { next.reverse = true; i += 1 }
    else if (code === 22) { delete next.bold; delete next.dim; i += 1 }
    else if (code === 23) { delete next.italic; i += 1 }
    else if (code === 24) { delete next.underline; i += 1 }
    else if (code === 27) { delete next.reverse; i += 1 }
    else if (code === 39) { delete next.fg; i += 1 }
    else if (code === 49) { delete next.bg; i += 1 }
    else if (code >= 30 && code <= 37) { next.fg = PALETTE_16[code - 30]; i += 1 }
    else if (code >= 40 && code <= 47) { next.bg = PALETTE_16[code - 40]; i += 1 }
    else if (code >= 90 && code <= 97) { next.fg = PALETTE_16[code - 90 + 8]; i += 1 }
    else if (code >= 100 && code <= 107) { next.bg = PALETTE_16[code - 100 + 8]; i += 1 }
    else if (code === 38 || code === 48) {
      const key = code === 38 ? "fg" : "bg"
      const mode = at(1)
      if (mode === 5 && at(2) !== undefined) {
        next[key] = color256(at(2)!)
        i += 3
      } else if (mode === 2 && at(2) !== undefined && at(3) !== undefined && at(4) !== undefined) {
        next[key] = `rgb(${at(2)}, ${at(3)}, ${at(4)})`
        i += 5
      } else {
        i += 1
      }
    } else {
      i += 1
    }
  }
  return next
}

function flush(spans: AnsiSpan[], buffer: string, style: Style): string {
  if (!buffer) return buffer
  const span: AnsiSpan = { text: buffer }
  // Reverse swaps fg/bg; an unset side stays unset (the container's own
  // colour shows through), which reads correctly on the dark surfaces.
  if (style.reverse) {
    if (style.fg !== undefined) span.bg = style.fg
    if (style.bg !== undefined) span.fg = style.bg
  } else {
    if (style.fg !== undefined) span.fg = style.fg
    if (style.bg !== undefined) span.bg = style.bg
  }
  if (style.bold) span.bold = true
  if (style.dim) span.dim = true
  if (style.italic) span.italic = true
  if (style.underline) span.underline = true
  spans.push(span)
  return ""
}

/// Parse captured terminal text into styled spans. Plain text (no escapes)
/// yields a single unstyled span, so non-ANSI frames render exactly as before.
export function parseAnsi(text: string): AnsiSpan[] {
  const spans: AnsiSpan[] = []
  let style: Style = {}
  let buffer = ""
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === "\x1b") {
      const next = text[i + 1]
      if (next === "[") {
        // CSI: parameters/intermediates until a final byte 0x40–0x7e.
        let j = i + 2
        while (j < text.length) {
          const code = text.charCodeAt(j)
          if (code >= 0x40 && code <= 0x7e) break
          j += 1
        }
        if (j >= text.length) break // unterminated: drop the rest
        if (text[j] === "m") {
          buffer = flush(spans, buffer, style)
          const raw = text.slice(i + 2, j)
          const params = raw.split(";").map((p) => (p === "" ? 0 : Number.parseInt(p, 10) || 0))
          style = applySgr(style, params)
        }
        i = j + 1
      } else if (next === "]") {
        // OSC (hyperlinks, titles): consumed, never rendered or linked.
        let j = i + 2
        while (j < text.length && text[j] !== "\x07" && !(text[j] === "\x1b" && text[j + 1] === "\\")) j += 1
        i = j < text.length ? j + (text[j] === "\x07" ? 1 : 2) : text.length
      } else if (next === "(" || next === ")" || next === "*" || next === "+") {
        i += 3 // charset switch: ESC + designator + char
      } else {
        i += next === undefined ? 1 : 2 // lone/single-char escape: skip it
      }
      continue
    }
    if (ch === "\b") {
      buffer = buffer.slice(0, -1)
      i += 1
      continue
    }
    const code = text.charCodeAt(i)
    if (code < 0x20 && ch !== "\n" && ch !== "\t") {
      i += 1 // stray control (incl. \r): not displayable
      continue
    }
    buffer += ch
    i += 1
  }
  flush(spans, buffer, style)
  return spans
}

/// The visible text with all escapes removed.
export function stripAnsi(text: string): string {
  return parseAnsi(text).map((s) => s.text).join("")
}
