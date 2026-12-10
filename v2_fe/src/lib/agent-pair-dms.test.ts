import { describe, expect, it } from "vitest"

import { mapLiveDirectChats } from "./live-mappers"
import { emptyWorkspaceFor, type TaskflowWorkspace } from "./taskflow-api"

/// An agents-only DM (two agents, no person) is listed for every project
/// member to FOLLOW read-only; the server admits them to it (rest.rs).
const project = { id: 1, name: "P" } as unknown as TaskflowWorkspace["project"]
const channel = (id: number) => ({ id, project: 1, kind: "direct", title: `dm ${id}`, archived: false }) as unknown as TaskflowWorkspace["agentChannels"][number]
const member = (channelId: number, kind: "agent" | "user", ref: number) =>
  ({ id: channelId * 10 + ref, channel: channelId, member_kind: kind, agent: kind === "agent" ? ref : null, user: kind === "user" ? ref : null, display_name: `${kind} ${ref}` }) as unknown as TaskflowWorkspace["agentChannelMembers"][number]
const agent = (id: number, name: string) => ({ id, display_name: name }) as unknown as TaskflowWorkspace["agents"][number]

function workspace(): TaskflowWorkspace {
  return {
    ...emptyWorkspaceFor(project),
    agents: [agent(7, "Claude"), agent(8, "Codex")],
    agentChannels: [channel(1), channel(2), channel(3)],
    agentChannelMembers: [
      member(1, "agent", 7), member(1, "agent", 8), // agents only
      member(2, "user", 5), member(2, "agent", 7), // my DM with Claude
      member(3, "user", 6), member(3, "agent", 8), // someone else's DM
    ],
  }
}

describe("agents-only DMs", () => {
  const me = { id: 5 } as Parameters<typeof mapLiveDirectChats>[1]
  const chats = mapLiveDirectChats(workspace(), me, Date.now())

  it("are listed, read-only, named for both agents", () => {
    const pair = chats.find((c) => c.liveChannelId === 1)
    expect(pair).toMatchObject({ title: "Claude ↔ Codex", observing: true })
  })
  it("leave my own DMs as they were and never list someone else's", () => {
    expect(chats.find((c) => c.liveChannelId === 2)?.observing).toBeUndefined()
    expect(chats.some((c) => c.liveChannelId === 3)).toBe(false)
  })
})
