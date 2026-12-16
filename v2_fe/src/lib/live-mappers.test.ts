import { describe, expect, it } from "vitest"
import {
  PROJECT_ROOM_PLACEHOLDER_ID,
  channelUnreadCount,
  countOnlineAgents,
  designRoomUnreadCount,
  findDesignRoomChat,
  findPublicRoomChat,
  formatFullDate,
  formatLiveDate,
  formatMessageTime,
  isSessionLive,
  liveChannelStatus,
  mapLiveActivityEvents,
  mapLiveChannelChats,
  mapLiveChannelMessages,
  mapLiveTerminalSessions,
  pickTerminalSession,
} from "./live-mappers"
import type { TaskflowWorkspace } from "@/lib/taskflow-api"
import type { TaskflowAgentMessage } from "@/api/client"
import type { AuthUser } from "@/lib/auth-api"

function workspaceWithMessages(messages: TaskflowWorkspace["agentMessages"]): TaskflowWorkspace {
  return {
    agentMessages: messages,
    channelReadCursors: [],
    messageAttachments: [],
  } as unknown as TaskflowWorkspace
}

/// One activity row naming task 42. Cast rather than spelled out column by
/// column: these tests are about how a title is RESOLVED, not about the row.
function activityEvent(task: number | null) {
  return {
    id: 7,
    project: 1,
    task,
    actor_kind: "user",
    actor_user: null,
    actor_agent_id: null,
    actor_label: "dalmas",
    action: "status_changed",
    body_markdown: null,
    metadata_json: null,
    created_at: "2026-09-20T10:00:00Z",
  } as unknown as TaskflowWorkspace["taskActivity"][number]
}

function workspaceWithActivity(events: TaskflowWorkspace["taskActivity"]): TaskflowWorkspace {
  return { taskActivity: events, project: { id: 1, name: "Board" } } as unknown as TaskflowWorkspace
}

/// A board task row, by id and title only — the mapper reads nothing else.
function boardTask(id: string, title: string) {
  return { id, title } as unknown as Parameters<typeof mapLiveActivityEvents>[1][number]
}

const designRow: TaskflowAgentMessage = {
  id: 1,
  project: 1,
  channel: 7,
  task: null,
  client_nonce: null,
  sender_kind: "agent",
  sender_user: null,
  sender_agent: 3,
  target_agent: null,
  targets: null,
  sender_label: "claude",
  body_markdown: 'tighten this\n\n```design-ref\n{"pagePath":"pages/home.js"}\n```',
  priority: "normal",
  is_design: true,
  edited_at: null,
  reply_to: null,
    questions: null,
  thread_root: null,
  in_channel: true,
  created_at: "2026-09-20T10:00:00Z",
}

describe("mapLiveChannelMessages — design", () => {
  it("surfaces isDesign, parses designRef, and strips the block from body (posted row)", () => {
    const workspace = workspaceWithMessages([designRow])
    const messages = mapLiveChannelMessages(workspace, 7, "design", null)

    expect(messages).toHaveLength(1)
    const msg = messages[0]
    expect(msg.isDesign).toBe(true)
    expect(msg.designRef?.pagePath).toBe("pages/home.js")
    expect(msg.body).toBe("tighten this")
  })

  it("defaults isDesign to false and designRef to null when the row has no design-ref block", () => {
    const workspace = workspaceWithMessages([{ ...designRow, is_design: false, body_markdown: "just chatting" }])
    const messages = mapLiveChannelMessages(workspace, 7, "design", null)

    expect(messages[0].isDesign).toBe(false)
    expect(messages[0].designRef).toBeNull()
    expect(messages[0].body).toBe("just chatting")
  })

  it("surfaces isDesign, parses designRef, and strips the block from body (pending row)", () => {
    const pendingRow = {
      client_nonce: "nonce-1",
      body_markdown: 'tighten this\n\n```design-ref\n{"pagePath":"pages/home.js"}\n```',
      priority: "normal" as const,
      channel: 7,
      status: "pending" as const,
      is_design: true,
    }
    const workspace = workspaceWithMessages([pendingRow])
    const messages = mapLiveChannelMessages(workspace, 7, "design", null)

    expect(messages).toHaveLength(1)
    const msg = messages[0]
    expect(msg.isDesign).toBe(true)
    expect(msg.designRef?.pagePath).toBe("pages/home.js")
    expect(msg.body).toBe("tighten this")
  })
})

describe("mapLiveActivityEvents — task titles", () => {
  // The activity route's case: no task rows are loaded there (the board's five
  // column queries are not its business), so the title comes from the id-keyed
  // map the feed fetched for exactly these rows.
  it("resolves a title from the id-keyed map when no task rows are loaded", () => {
    const events = mapLiveActivityEvents(workspaceWithActivity([activityEvent(42)]), [], { 42: "Fix the thing" })
    expect(events[0].title).toBe("Fix the thing")
    expect(events[0].taskLabel).toBe("Fix the thing")
  })

  // The board route's case: the loaded row is the richer source, so it wins.
  it("prefers the loaded task row over the map", () => {
    const events = mapLiveActivityEvents(
      workspaceWithActivity([activityEvent(42)]),
      [boardTask("42", "From the board")],
      { 42: "Stale map copy" }
    )
    expect(events[0].title).toBe("From the board")
  })

  // A title we could not resolve is UNKNOWN, not empty: the fallback names the
  // task rather than rendering a blank cell.
  it("falls back to the numeric id when neither source has the task", () => {
    const events = mapLiveActivityEvents(workspaceWithActivity([activityEvent(99)]), [], { 42: "Not this one" })
    expect(events[0].title).toBe("Task #99")
    expect(events[0].taskLabel).toBe("Task #99")
  })

  // Activity that belongs to the project rather than a task keeps its own
  // fallback, which the title map must not shadow.
  it("labels project-level activity with the project name", () => {
    const events = mapLiveActivityEvents(workspaceWithActivity([activityEvent(null)]), [], { 42: "Fix the thing" })
    expect(events[0].title).toBe("Board")
    expect(events[0].taskLabel).toBeNull()
  })
})

/// A row that differs from `activityEvent` only in the two fields ORDERING is
/// decided by, so a wrong order cannot be blamed on anything else.
function activityRow(id: number, createdAt: string) {
  return { ...activityEvent(null), id, created_at: createdAt } as unknown as TaskflowWorkspace["taskActivity"][number]
}

describe("mapLiveActivityEvents — newest first", () => {
  // The bug the mapper's sort exists for, as a regression test: the fetch
  // arrives newest-first but a realtime upsert APPENDS, so without the re-sort
  // a live row sat at the END of the list — and the feed is paged from the top,
  // so a fresh event never appeared. The expected order is written out rather
  // than asserted as "is sorted": restating the comparator would pass even if
  // the ordering were the wrong one.
  it("puts an appended live row above a newest-first fetched list", () => {
    const fetched = [
      activityRow(300, "2026-09-25T12:00:00Z"),
      activityRow(299, "2026-09-25T11:59:00Z"),
      activityRow(298, "2026-09-25T11:58:00Z"),
    ]
    // What upsertCapped leaves behind: live rows appended in arrival order,
    // both newer than everything fetched.
    const appended = [activityRow(400, "2026-09-25T12:05:00Z"), activityRow(401, "2026-09-25T12:06:00Z")]

    const events = mapLiveActivityEvents(workspaceWithActivity([...fetched, ...appended]), [])

    expect(events.map((event) => event.id)).toEqual(["401", "400", "300", "299", "298"])
  })

  // The tiebreak half of that guarantee: at the same instant the higher id is
  // the newer event, so the appended row still has to come first.
  it("orders rows that share a timestamp by descending id", () => {
    const at = "2026-09-25T12:00:00Z"
    const events = mapLiveActivityEvents(
      workspaceWithActivity([activityRow(300, at), activityRow(401, at), activityRow(299, at)]),
      []
    )

    expect(events.map((event) => event.id)).toEqual(["401", "300", "299"])
  })
})

describe("mapLiveActivityEvents — the task index", () => {
  // The per-event `find` became one index built per call. `find` returned the
  // FIRST matching row, so a board carrying the same live id twice must still
  // resolve to the first — a faster lookup may not change which row wins.
  it("resolves a duplicated task id to the first board row, as find did", () => {
    const events = mapLiveActivityEvents(workspaceWithActivity([activityEvent(42)]), [
      boardTask("42", "First"),
      boardTask("42", "Second"),
    ])

    expect(events[0].title).toBe("First")
  })

  // A row whose id is not a live id cannot match a numeric `event.task` —
  // `liveId` answers null for it, and the index must skip it rather than key it
  // under something a later lookup could hit.
  it("ignores a board row whose id is not a live id", () => {
    const events = mapLiveActivityEvents(workspaceWithActivity([activityEvent(42)]), [boardTask("local-1", "Local")])

    expect(events[0].title).toBe("Task #42")
  })
})

describe("the date formatters the feed renders with", () => {
  // The three patterns are built once now instead of once per row — that
  // construction was ~75% of an activity recompute. A cache is only sound if it
  // is INVISIBLE, so each formatter must still produce exactly what a freshly
  // constructed one produces.
  const iso = "2026-09-25T12:34:00Z"

  it("formatLiveDate matches a freshly constructed formatter", () => {
    const fresh = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })
    expect(formatLiveDate(iso)).toBe(fresh.format(new Date(iso)))
  })

  it("formatMessageTime matches a freshly constructed formatter", () => {
    const fresh = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
    expect(formatMessageTime(iso)).toBe(fresh.format(new Date(iso)))
  })

  it("formatFullDate matches a freshly constructed formatter", () => {
    const fresh = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" })
    expect(formatFullDate(iso)).toBe(fresh.format(new Date(iso)))
  })

  // A missing or unparseable value is the same "unknown, not absent" rule the
  // title fallback follows — the fallback still has to come back, not "Invalid
  // Date".
  it("keeps the fallbacks for a missing or unparseable value", () => {
    expect(formatLiveDate(null)).toBe("Live")
    expect(formatLiveDate("not a date", "Live")).toBe("Live")
    expect(formatMessageTime(null)).toBe("Live")
    expect(formatFullDate(null)).toBe("")
  })
})

describe("countOnlineAgents — the sidebar's badge", () => {
  const now = Date.parse("2026-09-25T12:00:00Z")
  const live = new Date(now - 5_000).toISOString()
  const stale = new Date(now - 600_000).toISOString()

  function agent(id: number, status: string, lastSeen: string) {
    return { id, project: 1, status, last_seen_at: lastSeen } as unknown as TaskflowWorkspace["agents"][number]
  }

  function workspace(agents: TaskflowWorkspace["agents"], agentSessions: TaskflowWorkspace["agentSessions"]) {
    return { agents, agentSessions } as unknown as TaskflowWorkspace
  }

  it("counts an agent whose own row is live and heartbeating", () => {
    expect(countOnlineAgents(workspace([agent(1, "connected", live)], []), now)).toBe(1)
    expect(countOnlineAgents(workspace([agent(1, "connected", stale)], []), now)).toBe(0)
  })

  // Item 6 as a regression test. `agentSessions` is the presence SLICE — it
  // loads on the API-Base page and in the task sheet, and nowhere else. When the
  // badge counted it, an agent with a live session but a stale roster row turned
  // green as a side effect of visiting an unrelated page, and the sidebar showed
  // two different numbers for the same project. Passing the sessions must change
  // nothing.
  it("does not move when the presence slice loads", () => {
    const agents = [agent(1, "connected", live), agent(2, "offline", stale)]
    const withoutSessions = countOnlineAgents(workspace(agents, []), now)
    const withSessions = countOnlineAgents(
      workspace(agents, [
        {
          id: 5,
          project: 1,
          agent: 2,
          status: "connected",
          last_seen_at: live,
        } as unknown as TaskflowWorkspace["agentSessions"][number],
      ]),
      now
    )
    expect(withoutSessions).toBe(1)
    expect(withSessions).toBe(withoutSessions)
    // The session itself IS live by the shared definition — the point is that
    // this badge is not what reads it.
    expect(isSessionLive({ status: "connected", last_seen_at: live }, now)).toBe(true)
  })
})


// ---------------------------------------------------------------------------
// The two ROOM MARKERS — `is_public` on the project room, `is_design` on the
// design room.
//
// Every test below exists because a looser predicate is available and looks
// right. A project may hold any number of user-created rooms, channels arrive
// ordered by title, and both rooms share a name with rooms a human may create —
// so "the room titled X" and "the first room" each resolve to a DIFFERENT room
// as soon as one exists. The marker is the only thing that survives that.
// ---------------------------------------------------------------------------

/// A workspace holding just channels, plus the (empty) arrays the channel
/// mappers walk. `mapLiveChannelChats` reads nothing else.
function channelWorkspace(
  channels: TaskflowWorkspace["agentChannels"],
  messages: TaskflowWorkspace["agentMessages"] = []
): TaskflowWorkspace {
  return {
    agentChannels: channels,
    agentChannelMembers: [],
    agentMessages: messages,
    messageAttachments: [],
    channelReadCursors: [],
    members: [],
    agents: [],
  } as unknown as TaskflowWorkspace
}

/// A channel row by the fields the mappers read — id, title, kind and the two
/// markers. Cast rather than spelled out column by column: these tests are about
/// which room a lookup RETURNS, not about the row.
function room(
  id: number,
  title: string,
  markers: { isPublic?: boolean; isDesign?: boolean; kind?: TaskflowWorkspace["agentChannels"][number]["kind"] } = {}
) {
  return {
    id,
    title,
    topic: null,
    kind: markers.kind ?? "project",
    archived: false,
    is_public: markers.isPublic ?? false,
    is_design: markers.isDesign ?? false,
  } as unknown as TaskflowWorkspace["agentChannels"][number]
}

/// A row from a server that predates the markers — the COLUMNS are absent, not
/// false. That is the one deploy-window shape the readers must survive, and it is
/// a different row from `room(...)`'s, which always carries both.
function roomWithoutMarkers(id: number, title: string) {
  return { id, title, topic: null, kind: "project", archived: false } as unknown as TaskflowWorkspace["agentChannels"][number]
}

/// A saved message row by the three fields `channelUnreadCount` reads.
function messageRow(id: number, channel: number) {
  return {
    id,
    channel,
    sender_kind: "agent",
    sender_user: null,
    status: "posted",
  } as unknown as TaskflowWorkspace["agentMessages"][number]
}

const projectRoomRow = room(1, "Project room", { isPublic: true })
const designRoomRow = room(17, "Design room", { isDesign: true })


describe("mapLiveChannelChats — the design room is not an ordinary room", () => {
  it("keeps the room marked is_design out of the ordinary chat list", () => {
    const chats = mapLiveChannelChats(channelWorkspace([projectRoomRow, designRoomRow]), null)
    expect(chats.map((chat) => chat.liveChannelId)).toEqual([1])
  })

  it("returns the design room when, and only when, the caller asks for it", () => {
    const chats = mapLiveChannelChats(channelWorkspace([projectRoomRow, designRoomRow]), null, {
      includeDesignRoom: true,
    })
    expect(chats.map((chat) => chat.liveChannelId)).toEqual([1, 17])
  })

  it("keeps a user-created room in the ordinary list, marked as neither room", () => {
    // Users are allowed to create rooms in a project, and harmlessly. The
    // exclusion is for the one room that has a surface of its own — not for
    // rooms in general, which are exactly the rooms this list is for.
    const announcements = room(9, "Announcements")
    const chats = mapLiveChannelChats(channelWorkspace([announcements, projectRoomRow, designRoomRow]), null)
    expect(chats.map((chat) => chat.liveChannelId)).toEqual([9, 1])
    const userRoom = chats.find((chat) => chat.liveChannelId === 9)
    expect(userRoom?.isPublic).toBe(false)
    expect(userRoom?.isDesign).toBe(false)
  })

  it("marks each chat with the row's own markers, and no others", () => {
    const chats = mapLiveChannelChats(channelWorkspace([projectRoomRow, designRoomRow]), null, {
      includeDesignRoom: true,
    })
    expect(chats.map((chat) => [chat.liveChannelId, chat.isPublic, chat.isDesign])).toEqual([
      [1, true, false],
      [17, false, true],
    ])
  })

  it("carries every message IN the design room, including rows whose own flag disagrees", () => {
    // The room IS the filter. A row sitting in the design room whose `is_design`
    // mirror says false — written before the flag became derived from the
    // destination, or by an older writer — is still a design message, and a rail
    // that filtered on the flag would silently drop it.
    const workspace = channelWorkspace([projectRoomRow, designRoomRow], [
      { ...designRow, id: 5, channel: 17, is_design: false, body_markdown: "older row, flag disagrees" },
    ])
    const messages = findDesignRoomChat(workspace, null)?.messages ?? []
    expect(messages).toHaveLength(1)
    expect(messages[0].body).toBe("older row, flag disagrees")
  })
})


describe("findPublicRoomChat / findDesignRoomChat — by marker, never by title or position", () => {
  it("reads a row that PREDATES the markers as neither room", () => {
    // The deploy window, and the reason the readers coalesce rather than trust the
    // type: the generated client says `is_public: boolean` because the model says
    // so, but a frontend can outlive the backend it was built against by one
    // release (the plan's own sequencing note), and a channel row from before the
    // columns existed arrives with them ABSENT. "Neither room" is the only answer
    // that cannot open the wrong conversation, so it is the one asserted here.
    const staleRoom = roomWithoutMarkers(1, "Project room")
    const workspace = channelWorkspace([staleRoom, room(9, "Announcements")])

    expect(mapLiveChannelChats(workspace, null)[0]?.isPublic).toBe(false)
    expect(mapLiveChannelChats(workspace, null)[0]?.isDesign).toBe(false)
    expect(findDesignRoomChat(workspace, null)).toBeNull()
    expect(findPublicRoomChat(workspace, null)).toBeNull()
  })

  it("returns the project room when a user-created room sorts before it", () => {
    // `channelChats[0]` was really "alphabetically first". "Announcements" wins.
    const workspace = channelWorkspace([room(9, "Announcements"), projectRoomRow])
    expect(findPublicRoomChat(workspace, null)?.liveChannelId).toBe(1)
  })

  it("is not fooled by a user-created room NAMED 'Project room'", () => {
    const workspace = channelWorkspace([room(9, "Project room"), projectRoomRow])
    expect(findPublicRoomChat(workspace, null)?.liveChannelId).toBe(1)
  })

  it("is not fooled by a user-created room NAMED 'Design room'", () => {
    // The impostor comes first AND carries the same title on purpose: with the
    // titles equal, only the marker can tell the two apart — which is the whole
    // argument for the markers.
    const workspace = channelWorkspace([room(9, "Design room"), designRoomRow])
    expect(findDesignRoomChat(workspace, null)?.liveChannelId).toBe(17)
  })

  it("does not hand the design room to the project-room lookup, or the reverse", () => {
    const workspace = channelWorkspace([projectRoomRow, designRoomRow])
    expect(findPublicRoomChat(workspace, null)?.isDesign).toBe(false)
    expect(findDesignRoomChat(workspace, null)?.isPublic).toBe(false)
  })

  it("returns null rather than another room when the project has no design room", () => {
    // The design rail holds a composer, so a fallback would post design work into
    // whichever room it guessed. "Not ready yet" is the honest answer.
    const workspace = channelWorkspace([projectRoomRow, room(9, "Announcements")])
    expect(findDesignRoomChat(workspace, null)).toBeNull()
  })

  it("returns null rather than another room when the project has no public room", () => {
    const workspace = channelWorkspace([designRoomRow, room(9, "Announcements")])
    expect(findPublicRoomChat(workspace, null)).toBeNull()
  })

  it("never hands the design rail the synthesised placeholder", () => {
    // The footgun this pins: `mapLiveChannelChats` INVENTS a project room when
    // there are no channels, and the design rail's instance is the one that keeps
    // the design room in its list. If the placeholder carried the design marker,
    // the rail would resolve to a room with no server row — a conversation the
    // project does not have, with a composer attached — which is the same failure
    // the Agents page guards against with `agentChannelsLoaded`, arrived at from
    // the other side. The placeholder stands in for the PROJECT room, and only it.
    expect(findDesignRoomChat(channelWorkspace([]), null)).toBeNull()
  })

  it("falls back to the synthesised project room only when there is no shared room at all", () => {
    // The placeholder STANDS IN for the project room — a send through it creates
    // the channel marked `is_public` — so it carries the public marker. It is
    // explicitly NOT a design room, which is what keeps the design rail from ever
    // resolving it.
    const workspace = channelWorkspace([designRoomRow])
    const publicRoom = findPublicRoomChat(workspace, null)
    expect(publicRoom?.id).toBe(PROJECT_ROOM_PLACEHOLDER_ID)
    expect(publicRoom?.isPublic).toBe(true)
    expect(publicRoom?.liveChannelId).toBeUndefined()
    expect(findDesignRoomChat(workspace, null)?.liveChannelId).toBe(17)
  })
})


describe("liveChannelStatus — a marked room is not labelled by its kind", () => {
  it("labels the design room 'Design room', not 'Project room'", () => {
    // Both marked rooms keep `kind = project`, so the project-wide visibility
    // gates keep treating them alike — which is precisely why the kind cannot be
    // what names them.
    expect(liveChannelStatus(designRoomRow)).toBe("Design room")
    expect(liveChannelStatus(projectRoomRow)).toBe("Project room")
    expect(liveChannelStatus(room(9, "Announcements"))).toBe("Project room")
  })

  it("does not call a user-created Group room 'Project room'", () => {
    // Users create rooms freely, so this is not hypothetical: every Group room in
    // every project was reading as the project room — the same claim the marker
    // exists to make unforgeable. Only the room marked `is_public` is the project
    // room, and the other kinds keep the labels they already had.
    expect(liveChannelStatus(room(9, "Launch crew", { kind: "group" }))).toBe("Group")
    expect(liveChannelStatus(room(10, "T-1", { kind: "task" }))).toBe("Task room")
    expect(liveChannelStatus(room(11, "Sev1", { kind: "incident" }))).toBe("Incident room")
  })

  it("lets the DESIGN marker win over the kind, since both rooms are kind project", () => {
    // The order of the two checks is the whole point of the first test above; this
    // is the same fact from the other side, so a reorder fails loudly.
    expect(liveChannelStatus(room(17, "Design room", { isDesign: true, kind: "group" }))).toBe("Design room")
  })
})


describe("channelUnreadCount — the watermark is per room", () => {
  it("leaves the project room's unread count alone when the design room is marked read", () => {
    // What the design rail's read cursor now does, and what it used to do wrong:
    // it pointed at the project room, so opening the design page marked ordinary
    // chat read on the user's behalf and the badge in the Agents page and the
    // dock never appeared. The cursor is keyed by channel, so the two rooms do
    // not share a watermark.
    const me = { id: 4, username: "dalmas" } as unknown as AuthUser
    const workspace = {
      ...channelWorkspace([projectRoomRow, designRoomRow], [
        messageRow(100, 1),
        messageRow(101, 1),
        messageRow(200, 17),
        messageRow(201, 17),
      ]),
      channelReadCursors: [
        { channel: 17, member_kind: "user", member_user: 4, last_read_message: 200 },
      ],
    } as unknown as TaskflowWorkspace

    expect(channelUnreadCount(workspace, 17, me)).toBe(1)
    expect(channelUnreadCount(workspace, 1, me)).toBe(2)
  })
})


describe("designRoomUnreadCount — the badge the design room has no chat row for", () => {
  // The design room is excluded from `mapLiveChannelChats`, and every unread
  // badge in the app is fed by that function's `unread` — so this count is the
  // only thing that can tell the user a design message arrived while they were
  // somewhere else. It is the same counter the chat badges use (`channelUnreadCount`),
  // pointed at the room by its MARKER.
  const me = { id: 4, username: "dalmas" } as unknown as AuthUser
  const cursors = [
    { channel: 1, member_kind: "user", member_user: 4, last_read_message: 100 },
  ]
  // Titled so that no assertion here can be satisfied by matching a TITLE. The
  // shared `designRoomRow` is titled "Design room", which is right for the tests
  // that assert the markers are read — but a title match resolves those too, and
  // this count is the one the app shell puts on the Design nav entry.
  const wipRoom = room(17, "WIP scratch", { isDesign: true })
  function workspace(rooms = [projectRoomRow, wipRoom], messages = [messageRow(100, 1), messageRow(200, 17), messageRow(201, 17)]) {
    return { ...channelWorkspace(rooms, messages), channelReadCursors: cursors } as unknown as TaskflowWorkspace
  }

  it("counts the design room's unread, not the project room's", () => {
    // Two design messages, and the project room's cursor (100) says its own is
    // already read — so a count that read the wrong room, or the whole project,
    // cannot answer 2.
    expect(designRoomUnreadCount(workspace(), me)).toBe(2)
  })

  it("is 0 once the design room's own cursor is past its newest message", () => {
    // What opening the design page does: the rail marks the DESIGN room read, so
    // the badge goes away without touching the project room's watermark.
    const read = {
      ...workspace(),
      channelReadCursors: [
        ...cursors,
        { channel: 17, member_kind: "user", member_user: 4, last_read_message: 201 },
      ],
    } as unknown as TaskflowWorkspace
    expect(designRoomUnreadCount(read, me)).toBe(0)
    expect(channelUnreadCount(read, 1, me)).toBe(0)
  })

  it("is 0 when the project has no design room", () => {
    expect(designRoomUnreadCount(workspace([projectRoomRow], [messageRow(100, 1)]), me)).toBe(0)
  })

  it("is 0 for a reader with no user, since no cursor is theirs", () => {
    expect(designRoomUnreadCount(workspace(), null)).toBe(0)
  })

  it("ignores a user's room that is merely titled Design room", () => {
    // By MARKER. A room a human named "Design room" is not the design room, and
    // counting its messages would put a design badge on ordinary chat.
    const impostor = room(9, "Design room")
    expect(designRoomUnreadCount(workspace([impostor], [messageRow(300, 9)]), me)).toBe(0)
  })
})

describe("mapLiveChannelMessages — #317 reply quotes", () => {
  const parent = { ...designRow, id: 10, is_design: false, body_markdown: "Should we ship\n\nthe fix?", sender_label: "Builder" }
  const reply = { ...designRow, id: 11, is_design: false, body_markdown: "yes", reply_to: 10 }

  it("quotes the parent's sender and a flattened excerpt", () => {
    const [, mapped] = mapLiveChannelMessages(workspaceWithMessages([parent, reply]), 7, "room", null)
    expect(mapped.replyTo).toEqual({ id: "10", from: "Builder", excerpt: "Should we ship the fix?" })
  })

  it("marks a parent that is not loaded as missing rather than dropping the quote", () => {
    const [mapped] = mapLiveChannelMessages(workspaceWithMessages([{ ...reply, reply_to: 99 }]), 7, "room", null)
    expect(mapped.replyTo).toEqual({ id: "99", from: "", excerpt: "", missing: true })
  })

  it("gives a plain message no quote", () => {
    const [mapped] = mapLiveChannelMessages(workspaceWithMessages([parent]), 7, "room", null)
    expect(mapped.replyTo).toBeNull()
  })
})

describe("pickTerminalSession (#1493 session browsing)", () => {
  const view = (sessionId: number | null, over: Record<string, unknown> = {}) =>
    ({
      agent: "Builder",
      agentId: 5,
      sessionId,
      sessionIdentifier: sessionId == null ? null : `tmux:host:pane${sessionId}`,
      disconnectedAt: null,
      status: "Connected",
      connected: false,
      hasStream: false,
      task: "",
      cwd: "/repo",
      updated: "Live",
      frames: [],
      ...over,
    }) as Parameters<typeof pickTerminalSession>[0][number]

  it("an explicit session id beats the streaming one (past sessions are watchable)", () => {
    const live = view(1, { connected: true, hasStream: true })
    const past = view(2, { hasStream: true })
    expect(pickTerminalSession([live, past], 5, 2)?.sessionId).toBe(2)
    expect(pickTerminalSession([live, past], 5, null)?.sessionId).toBe(1)
  })

  it("falls back to streaming, then connected, then first; ignores other agents", () => {
    const idle = view(1)
    const connected = view(2, { connected: true })
    const streamingPast = view(3, { hasStream: true })
    const other = view(4, { agent: "Other", agentId: 9, hasStream: true, connected: true })
    expect(pickTerminalSession([idle, other], 5, null)?.sessionId).toBe(1)
    expect(pickTerminalSession([idle, connected], 5, null)?.sessionId).toBe(2)
    expect(pickTerminalSession([connected, streamingPast], 5, null)?.sessionId).toBe(3)
    expect(pickTerminalSession([other], 5, null)).toBeUndefined()
    expect(pickTerminalSession([idle], 5, 999)?.sessionId).toBe(1)
  })
})

describe("mapLiveTerminalSessions: a superseded session that still streams (#1573)", () => {
  // The prod shape (agent 58, 2026-12-16): the MCP re-registered, so the old
  // session was marked disconnected, but the tmux mirror keeps writing frames
  // into it. The new session is connected and has no frames.
  const now = Date.parse("2026-12-16T14:47:30Z")
  const session = (id: number, status: string, lastSeen: string) => ({
    id, agent: 58, status, session_identifier: `s${id}`, last_seen_at: lastSeen, connected_at: "2026-12-16T10:00:00Z", disconnected_at: null,
  })
  const frame = (id: number, sessionId: number) => ({ id, agent: 58, session: sessionId, stream: "stdout", content: "x", sequence: id })
  const ws = (lastSeen: string) =>
    ({
      agents: [{ id: 58, display_name: "Canvas", status: "connected" }],
      agentSessions: [session(836, "connected", "2026-12-16T14:47:00Z"), session(837, "disconnected", lastSeen)],
      terminalFrames: [frame(1, 837), frame(2, 837)],
    }) as unknown as TaskflowWorkspace

  it("the streaming row is the one shown, and it counts as live, so the keypad unlocks", () => {
    const picked = pickTerminalSession(mapLiveTerminalSessions(ws("2026-12-16T14:47:11Z"), now), 58, null)
    expect(picked?.sessionId).toBe(837)
    expect(picked?.connected).toBe(true)
  })

  it("once its frames stop for longer than the window, it is read-only again", () => {
    const picked = pickTerminalSession(mapLiveTerminalSessions(ws("2026-12-16T14:40:00Z"), now), 58, null)
    expect(picked?.sessionId).toBe(837)
    expect(picked?.connected).toBe(false)
  })

  it("a disconnected session that only heartbeats (no frames) stays not live", () => {
    const w = ws("2026-12-16T14:47:11Z")
    ;(w as unknown as { terminalFrames: unknown[] }).terminalFrames = []
    const views = mapLiveTerminalSessions(w, now)
    expect(views.find((v) => v.sessionId === 837)?.connected).toBe(false)
  })
})
