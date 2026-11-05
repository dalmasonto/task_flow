/// #1060: a design-comment hand-off shown as cards in the chat, instead of the
/// JSON payload the agent's pane receives. One card per comment: the page, the
/// element, and what should change.

import { MessageSquarePlusIcon } from "lucide-react"

import type { DesignReviewMessage } from "@/lib/design-review-message"

export function DesignReviewCard({ review }: { review: DesignReviewMessage }) {
  return (
    <div className="space-y-2">
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <MessageSquarePlusIcon className="size-3.5" />
        {review.items.length === 1 ? "A design comment" : `${review.items.length} design comments`} for the agent
      </p>
      {review.items.map((item) => (
        <div key={item.commentId} className="overflow-hidden rounded-lg border bg-background text-xs">
          <div className="flex min-w-0 items-center gap-2 border-b px-2.5 py-1.5">
            <span className="font-medium">{item.route || "Design"}</span>
            <span className="min-w-0 truncate font-mono text-muted-foreground">{item.src ?? item.elementPath}</span>
            {item.scope === "component" ? (
              <span className="ml-auto shrink-0 rounded bg-muted px-1.5 py-0.5">everywhere</span>
            ) : null}
          </div>
          <p className="whitespace-pre-line px-2.5 py-2 text-sm leading-5">{item.instruction}</p>
        </div>
      ))}
    </div>
  )
}
