/// #1060: the one-step comment flow's pure rules — where the canvas box opens,
/// which filter and colour a comment gets, which agent is the default, and
/// what the pin thread shows.

import { describe, expect, it } from "vitest"

import type { TaskflowAgentMessage } from "@/api/client"
import type { DesignComment } from "@/lib/design-api"

import { BOX_H, BOX_W, placeCommentBox } from "./canvas-comment-place"
import { commentBucket, pinTone, threadReplies } from "./comment-ui"
import { pickDefaultAgent } from "./design-agent-pref"

const container = { width: 900, height: 700 }

describe("placeCommentBox", () => {
  it("opens to the right of the element when there is room", () => {
    const p = placeCommentBox({ left: 100, top: 100, width: 80, height: 20 }, container)
    expect(p.side).toBe("right")
    expect(p.left).toBe(100 + 80 + 12)
  })

  it("flips to the left when the right side would run past the canvas (Codex's 1440 case)", () => {
    const p = placeCommentBox({ left: 600, top: 100, width: 120, height: 20 }, container)
    expect(p.side).toBe("left")
    expect(p.left + BOX_W).toBeLessThanOrEqual(600)
  })

  it("goes below a wide element that leaves no room on either side", () => {
    const p = placeCommentBox({ left: 20, top: 40, width: 860, height: 30 }, container)
    expect(p.side).toBe("below")
    expect(p.top).toBe(40 + 30 + 12)
  })

  it("goes above when below is out too, and never leaves the canvas", () => {
    const p = placeCommentBox({ left: 20, top: 600, width: 860, height: 60 }, container)
    expect(p.side).toBe("above")
    expect(p.top).toBeGreaterThanOrEqual(8)
    expect(p.top + BOX_H).toBeLessThanOrEqual(container.height - 8)
    expect(p.left + BOX_W).toBeLessThanOrEqual(container.width - 8)
  })

  it("clamps the vertical position so a box beside an element near the bottom stays inside", () => {
    const p = placeCommentBox({ left: 100, top: 680, width: 40, height: 10 }, container)
    expect(p.top + BOX_H).toBeLessThanOrEqual(container.height - 8)
  })
})

const comment = (status: DesignComment["status"], orphaned = false) =>
  ({ id: 1, status, orphaned }) as DesignComment

describe("comment buckets and pin colours", () => {
  it("files addressed and dismissed under Done", () => {
    expect(commentBucket(comment("open"))).toBe("open")
    expect(commentBucket(comment("sent"))).toBe("sent")
    expect(commentBucket(comment("addressed"))).toBe("done")
    expect(commentBucket(comment("dismissed"))).toBe("done")
  })

  it("colours open as primary, sent blue, addressed green, and dismissed or orphaned muted", () => {
    expect(pinTone(comment("open"))).toContain("bg-primary")
    expect(pinTone(comment("sent"))).toContain("bg-blue-600")
    expect(pinTone(comment("addressed"))).toContain("bg-emerald-600")
    expect(pinTone(comment("dismissed"))).toContain("bg-muted-foreground")
    expect(pinTone(comment("open", true))).toContain("bg-muted-foreground")
  })
})

describe("pickDefaultAgent", () => {
  const agents = [
    { id: 3, display_name: "reviewer (codex)" },
    { id: 1, display_name: "Claude (main)" },
  ]
  it("keeps the agent you last sent to", () => expect(pickDefaultAgent(agents, 1)).toBe(1))
  it("falls back to the first agent when the remembered one is gone", () => expect(pickDefaultAgent(agents, 99)).toBe(3))
  it("has no default with no agents", () => expect(pickDefaultAgent([], 1)).toBeNull())
})

describe("threadReplies", () => {
  it("drops the hand-off payload and keeps the replies in order", () => {
    const m = (id: number) => ({ id }) as TaskflowAgentMessage
    expect(threadReplies([m(10), m(11), m(12)], 10).map((x) => x.id)).toEqual([11, 12])
  })
})

describe("parseDesignReview", () => {
  it("reads a dispatch body back into its comments", async () => {
    const { parseDesignReview } = await import("@/lib/design-review-message")
    const body =
      "[design-review] 1 comment(s) from leakprobe on the Design Surface.\n" +
      "For each: read the target, edit that file, then design_resolve_comment with a short note.\n" +
      "Call design_screenshot on the affected route BEFORE and AFTER your edits and compare.\n" +
      "\n--- design comment cm_000f ---\n" +
      JSON.stringify({
        commentId: "cm_000f",
        instruction: "Make this heading smaller",
        target: { route: "/components-demo", elementPath: "main > h1", src: "pages/components-demo.html:4", scope: "instance" },
      }) +
      "\n"
    const review = parseDesignReview(body)
    expect(review?.from).toBe("leakprobe")
    expect(review?.items).toEqual([
      {
        commentId: "cm_000f",
        id: 15,
        instruction: "Make this heading smaller",
        route: "/components-demo",
        elementPath: "main > h1",
        src: "pages/components-demo.html:4",
        scope: "instance",
      },
    ])
  })

  it("leaves ordinary messages alone", async () => {
    const { parseDesignReview } = await import("@/lib/design-review-message")
    expect(parseDesignReview("hello [design-review] later")).toBeNull()
    expect(parseDesignReview("[design-review] 1 comment(s) from x on the Design Surface.\nno blocks")).toBeNull()
  })
})

describe("boxMode (Codex's review: a pan must not lose the draft)", () => {
  it("hides, rather than closes, the box while its element is out of view", async () => {
    const { boxMode } = await import("./canvas-comment-place")
    expect(boxMode(null, false)).toBe("hidden")
    expect(boxMode({ left: 1, top: 1, width: 1, height: 1 }, false)).toBe("floating")
    expect(boxMode(null, true)).toBe("sheet")
  })
})
