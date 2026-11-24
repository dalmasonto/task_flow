# Local-first cache (Dexie) for v3

Goal: the app opens instantly from the browser's own copy of the workspace
(people, agents, rooms, recent messages, read state), works on a slow or
missing connection, and only asks the server for what changed. Unread counts
and read receipts come from that copy, including the page title
("4 unread in 3 projects").

## What exists today (no new backend tables needed for reads)

- Read state is already tracked server-side, for DMs and rooms alike:
  `taskflow_channel_read_cursor` = (channel, member user|agent,
  `last_read_message`). One row per member per room.
- So read receipts are derivable: a message is "seen by" every member whose
  cursor is at or past its id. A DM's "Read" is the other member's cursor.
- What's missing: (1) cursors only advance when the newest message loads, not
  when a message actually scrolls into view; (2) nothing is cached across
  reloads; (3) unread counts are per active project only.

## Store: one Dexie database per server + user

`taskflow_cache:<server host>:<user id>` (a server switch or another account
never sees this one's rows; logout deletes it).

| table | key | indexes | from |
|---|---|---|---|
| `projects` | `id` | | project summary |
| `members` | `id` | `project` | members slice |
| `agents` | `id` | `project` | agents slice |
| `channels` | `id` | `project` | channels slice |
| `channelMembers` | `id` | `channel` | channel roster |
| `messages` | `id` | `[channel+id]`, `project` | message pages + realtime |
| `cursors` | `[channel+member_key]` | `channel` | read cursors |
| `summaries` | `project` | | unread/mention summary |
| `meta` | `key` | | last sync per project, schema version |

Eviction: keep the newest 300 messages per room and anything newer than 30
days; prune on boot, in an idle callback.

## Data flow

1. **Boot:** App paints from Dexie at once (stale-while-revalidate), shows a
   quiet "syncing" state, then fetches as today.
2. **Write-through:** every fetch result and every realtime row goes through
   the existing funnels (`setLiveWorkspace`, `applyWorkspaceUpdate`,
   `applyRealtimeRow`), which also write to Dexie, batched per animation frame.
3. **Rooms:** opening a room renders its cached messages immediately and asks
   only for messages newer than the newest cached id (one small request),
   falling back to page 1 when the cache is empty.
4. **Offline:** reads come from Dexie; sends are queued with their nonce and
   flushed when the stream reconnects (the optimistic bubble already exists).
5. **Read marking:** an IntersectionObserver on message rows advances my
   cursor to the highest message actually seen (debounced, never backwards).
6. **Receipts:** "Seen by Claude, Achieng" under my last message in a room;
   "Read" in a DM, both from cached cursors kept live by the stream.
7. **Title:** `(4) TaskFlow`, tooltip "4 unread in 3 projects", from the
   cached summaries of every project.

## Decisions needed

1. **Unread across projects** needs one summary per project. Either a new
   backend route `GET /api/taskflow/me/unread` (one request, all projects;
   recommended) or N requests, one per project, on boot.
2. **Offline app shell:** a cached page needs a service worker (none today).
   Add `vite-plugin-pwa` (precache the built app; API never cached by it, the
   data comes from Dexie)? Recommended, but it changes how deploys roll out
   (a new build activates on the next load).
3. **Order:** (a) read marking + receipts, (b) Dexie store + boot hydration
   for people/agents/rooms, (c) messages cache + delta fetch, (d) title and
   cross-project unread, (e) offline queue + service worker.
