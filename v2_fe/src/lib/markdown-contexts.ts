/// Contexts consumed by the chips inside `MarkdownRenderer`.
///
/// They live here rather than beside the component because a module that exports
/// both components and non-components breaks React Fast Refresh
/// (`react-refresh/only-export-components`) — editing the renderer would then
/// force a full reload instead of a hot swap.

import { createContext } from "react"

/// Lets a `TASK#<n>` chip open the task sheet without threading a callback
/// through every MarkdownRenderer. App provides the opener; chips consume it.
/// Null (the default) renders chips as inert styled text.
export const TaskChipContext = createContext<((taskId: number) => void) | null>(null)

/// #54: the active project's linked GitHub repo ("owner/name"), or null when the
/// project has none. A `#gh<n>` chip needs it to build an issue URL; without it
/// the chip renders inert and says why rather than linking nowhere.
export const GithubRepoContext = createContext<string | null>(null)

/// #55: opens the docked chat from anywhere in the app. Deliberately the same
/// shape as [[TaskChipContext]] — "click a reference anywhere, open the thing" —
/// so any surface can offer chat without threading a callback down to it. Null
/// (the default) means no dock is mounted.
///
/// `openAgentChat` exists separately because a DM is not guaranteed to exist:
/// direct rooms are membership-driven and are never invented as placeholders
/// (see mapLiveDirectChats), so messaging an agent you have not DM'd before has
/// to CREATE the room first. Callers should not have to know that.
export type ChatDockApi = {
  openChat: (chatId: string) => void
  openAgentChat: (agentId: number) => void
}

export const ChatDockContext = createContext<ChatDockApi | null>(null)

/// #506: opens a design page from a `[@Settings](page:/settings)` mention chip.
/// The design surface provides it (opening the page on the canvas); anywhere
/// else a page chip is a labelled, inert chip.
export const PageMentionContext = createContext<((route: string) => void) | null>(null)

/// #TSK1100: opens a `#MSG<n>` chip in place (a dialog over the current surface,
/// or a scroll when the message is in the chat on screen). v3 provides it; null
/// (v2, or nowhere to open) renders the chip as labelled, inert text.
export const MessageRefContext = createContext<((messageId: number) => void) | null>(null)

/// v3 chat: clicking an @person / @agent chip opens their details (chat.html's
/// right panel). Absent: the chip stays a plain label, as before.
export const ActorMentionContext = createContext<((kind: "user" | "agent", id: number) => void) | null>(null)

/// Resolves a plain-typed `@name` (what agents write) to the person or agent it
/// names, so its chip opens the same details as a picked mention.
export const ActorNameContext = createContext<((name: string) => { kind: "user" | "agent"; id: number } | null) | null>(null)
