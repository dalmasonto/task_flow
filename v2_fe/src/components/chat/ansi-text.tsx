import { useMemo, type CSSProperties } from "react"

import { parseAnsi, type AnsiSpan } from "@/lib/ansi"

function spanStyle(span: AnsiSpan): CSSProperties | undefined {
  if (!span.fg && !span.bg && !span.bold && !span.dim && !span.italic && !span.underline) return undefined
  return {
    ...(span.fg ? { color: span.fg } : {}),
    ...(span.bg ? { backgroundColor: span.bg } : {}),
    ...(span.bold ? { fontWeight: 700 } : {}),
    ...(span.dim ? { opacity: 0.65 } : {}),
    ...(span.italic ? { fontStyle: "italic" } : {}),
    ...(span.underline ? { textDecoration: "underline" } : {}),
  }
}

/// Terminal text with its captured ANSI colours kept: renders SGR spans from
/// `parseAnsi`; plain frames (no escapes) come out as bare text, unchanged.
export function AnsiText({ text }: { text: string }) {
  const spans = useMemo(() => parseAnsi(text), [text])
  return (
    <>
      {spans.map((span, index) => {
        const style = spanStyle(span)
        return style ? (
          <span key={index} style={style}>
            {span.text}
          </span>
        ) : (
          <span key={index}>{span.text}</span>
        )
      })}
    </>
  )
}
