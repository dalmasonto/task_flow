/// Pure helpers shared by the Comments tab, the pin dialog and the canvas pins
/// (#1060). Kept out of the component files so fast refresh stays happy and the
/// rules are testable without a DOM.

import type { TaskflowAgentMessage } from "@/api/client"
import type { DesignComment } from "@/lib/design-api"

export type CommentFilter = "open" | "sent" | "done"

/// Which filter a comment belongs to. `addressed` (the agent says it is done)
/// and `dismissed` (a human closed it) are both Done; the human can Reopen.
export function commentBucket(comment: DesignComment): CommentFilter {
  if (comment.status === "open") return "open"
  if (comment.status === "sent") return "sent"
  return "done"
}

/// The pin colour for a status, shared by the canvas pins and the Comments tab
/// so they never disagree. Open is the primary (ink) colour, sent is blue, done
/// is green, dismissed and orphaned are muted.
export function pinTone(comment: DesignComment): string {
  if (comment.orphaned || comment.status === "dismissed") return "bg-muted-foreground text-background"
  if (comment.status === "addressed") return "bg-emerald-600 text-white"
  if (comment.status === "sent") return "bg-blue-600 text-white"
  return "bg-primary text-primary-foreground"
}

/// The hand-off message is a machine-readable payload for the agent; in the
/// thread the comment itself already says what was asked, so the root message
/// is not shown again.
export function threadReplies(messages: TaskflowAgentMessage[], rootId: number): TaskflowAgentMessage[] {
  return messages.filter((m) => m.id !== rootId)
}
