/// #1527: what a reference chip in any rendered markdown opens, app-wide.
/// The chips (`#TSK12`, `#1245`, `#MSG345`, `#GHI7`) are drawn by
/// MarkdownRenderer; they are inert until a surface provides these openers.
/// v2's App did; v3 never had, so chat showed chips that did nothing.
///
/// - a task opens in the right-hand sheet, over the page you are on
/// - a message opens in its conversation (Chat overrides this for a message
///   of the room on screen: it scrolls to it or opens it in the side panel)
/// - a GitHub reference without a repo uses the project's default repo
import { useCallback, type ReactNode } from "react"
import { useNavigate } from "react-router-dom"
import { toast } from "sonner"

import { GithubRepoContext, MessageRefContext, TaskChipContext } from "@/lib/markdown-contexts"

import { useDetail } from "../lib/use-detail"
import { useWorkspace } from "../workspace"
import { useMessageChannel } from "./use-message-channel"

export function RefOpeners({ children }: { children: ReactNode }) {
  const { live } = useWorkspace()
  const detail = useDetail()
  const navigate = useNavigate()
  const channelOf = useMessageChannel()
  const openTask = useCallback((taskId: number) => detail.open({ kind: "task", id: String(taskId) }), [detail])
  const openMessage = useCallback(
    (messageId: number) => {
      void channelOf(messageId).then((channel) => {
        if (channel == null) toast.error(`Message #MSG${messageId} isn't in a conversation you can open.`)
        else navigate(`/chat?channel=${channel}&msg=${messageId}`)
      })
    },
    [channelOf, navigate],
  )
  return (
    <TaskChipContext.Provider value={openTask}>
      <MessageRefContext.Provider value={openMessage}>
        <GithubRepoContext.Provider value={live?.project.github_repo ?? null}>{children}</GithubRepoContext.Provider>
      </MessageRefContext.Provider>
    </TaskChipContext.Provider>
  )
}
