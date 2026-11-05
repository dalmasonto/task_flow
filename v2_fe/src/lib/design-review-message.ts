/// #1060: read a design-comment hand-off message back into its comments, so the
/// chat can show a card ("Comment on /board: make the title bigger") instead of
/// the machine-readable payload the agent's pane receives.
///
/// The body is written by the backend's `dispatch_comments`:
///   [design-review] N comment(s) from <user> on the Design Surface.
///   ...instructions...
///   --- design comment cm_000f ---
///   {"commentId":"cm_000f","instruction":"...","snippet":"...","target":{...}}
/// Anything that does not match returns null and renders as ordinary markdown.

export type DesignReviewItem = {
  commentId: string
  /** The numeric comment id (`cm_000f` is hex 15). */
  id: number | null
  instruction: string
  route: string
  elementPath: string
  src: string | null
  scope: string
}

export type DesignReviewMessage = { from: string; items: DesignReviewItem[] }

const HEADER = /^\[design-review\]\s+\d+\s+comment\(s\)\s+from\s+(.+?)\s+on the Design Surface\./

export function parseDesignReview(body: string): DesignReviewMessage | null {
  const header = HEADER.exec(body.trimStart())
  if (!header) return null
  const items: DesignReviewItem[] = []
  for (const part of body.split(/\n--- design comment cm_[0-9a-f]+ ---\n/i).slice(1)) {
    const json = part.split("\n")[0]
    try {
      const raw = JSON.parse(json) as Record<string, unknown>
      const target = (raw.target ?? {}) as Record<string, unknown>
      const commentId = typeof raw.commentId === "string" ? raw.commentId : ""
      const hex = /^cm_([0-9a-f]+)$/i.exec(commentId)?.[1]
      items.push({
        commentId,
        id: hex ? parseInt(hex, 16) : null,
        instruction: typeof raw.instruction === "string" ? raw.instruction : "",
        route: typeof target.route === "string" ? target.route : "",
        elementPath: typeof target.elementPath === "string" ? target.elementPath : "",
        src: typeof target.src === "string" ? target.src : null,
        scope: typeof target.scope === "string" ? target.scope : "instance",
      })
    } catch {
      /* a mangled block is skipped, not fatal */
    }
  }
  return items.length ? { from: header[1], items } : null
}
