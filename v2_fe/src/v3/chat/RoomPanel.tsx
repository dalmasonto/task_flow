/// The room's details, on the right of the conversation (design: chat.html,
/// #5918): about the room (editable by its creator or a project owner/admin),
/// who's live in it, its members, the tasks it talks about, and its files.
///
/// Editing, removing and archiving call the room endpoints from #5924. The
/// server decides who may do what; `roomPowers` only hides controls that
/// would be refused.
import { useState } from "react"
import { ArchiveIcon, ArchiveRestoreIcon, ImageUpIcon, PencilIcon, PlusIcon, StarIcon, UserMinusIcon, XIcon } from "lucide-react"

import type { ChannelMark } from "@/lib/chat-summary-api"
import { cn } from "@/lib/utils"
import { toast } from "sonner"

import type { TaskflowAgentChannel } from "@/api/client"
import { ChatFilesTab } from "@/components/chat/files-tab"
import { TerminalTranscript } from "@/components/chat/terminal"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import type { AgentMessage, AgentTerminalSessionView } from "@/lib/workspace-view"
import { addChannelAgent, removeChannelAvatar, removeChannelMember, setChannelArchived, updateChannel, uploadChannelAvatar } from "@/lib/taskflow-api"
import { upsertById } from "@/lib/live-mappers"

import { ActorAvatar } from "../components/actor-avatar"
import { guessModel } from "../components/actor-models"
import { StatusChip, TaskStatusChip } from "../components/status-chip"
import type { TaskStatus } from "../lib/task-status"
import { TaskLink } from "../components/task-link"
import { timeAgo } from "../lib/time"
import { useWorkspace } from "../workspace"
import { ActorDetails, type Actor } from "./ActorDetails"
import { roomFormError, type RoomMembers, type RoomPowers } from "./room-logic"
import { RoomIcon, type RoomLook } from "./room-icon"

function Section({ title, count, children, action }: { title: string; count?: number; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <section className="border-b border-border px-4 py-4 last:border-b-0">
      <div className="mb-2 flex items-center gap-2">
        <h2 className="text-sm font-semibold">
          {title} {count != null ? <span className="font-normal text-muted-foreground">{count}</span> : null}
        </h2>
        {action ? <div className="ml-auto">{action}</div> : null}
      </div>
      {children}
    </section>
  )
}

/// #1478: the room's logo. Its managers upload one (the server re-encodes it)
/// or remove it; without one the room shows its default icon.
function RoomLogo({ channel, isDb, canEdit, onSaved }: { channel: TaskflowAgentChannel; isDb: boolean; canEdit: boolean; onSaved: (c: TaskflowAgentChannel) => void }) {
  const [busy, setBusy] = useState(false)
  const avatar = (channel as RoomLook).avatar ?? null
  async function run(work: () => Promise<TaskflowAgentChannel>, done: string) {
    setBusy(true)
    try {
      onSaved(await work())
      toast.success(done)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't change the logo.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mb-3 flex items-center gap-3">
      <RoomIcon room={channel as RoomLook} isDb={isDb} className="size-14 rounded-xl" />
      {canEdit ? (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={busy} render={<label />}>
            {busy ? <Spinner /> : <ImageUpIcon />}
            {avatar ? "Change logo" : "Upload logo"}
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="sr-only"
              disabled={busy}
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ""
                if (file) void run(() => uploadChannelAvatar(channel.id, file), "Logo updated")
              }}
            />
          </Button>
          {avatar ? (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(() => removeChannelAvatar(channel.id), "Logo removed")}>
              Remove
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function About({ channel, powers, onSaved, startEditing = false, isDb = false }: { channel: TaskflowAgentChannel; powers: RoomPowers; onSaved: (c: TaskflowAgentChannel) => void; startEditing?: boolean; isDb?: boolean }) {
  const [editing, setEditing] = useState(startEditing && powers.edit)
  const [title, setTitle] = useState(channel.title)
  const [topic, setTopic] = useState(channel.topic ?? "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save() {
    const problem = roomFormError(powers.editTitle ? title : channel.title, topic)
    if (problem) return setError(problem)
    setBusy(true)
    setError(null)
    try {
      const patch: { title?: string; topic?: string | null } = { topic: topic.trim() ? topic.trim() : null }
      if (powers.editTitle && title.trim() !== channel.title) patch.title = title.trim()
      onSaved(await updateChannel(channel.id, patch))
      setEditing(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the room.")
    } finally {
      setBusy(false)
    }
  }

  if (editing) {
    return (
      <Section title="About">
        <div className="grid gap-3">
          {powers.editTitle ? (
            <Field data-invalid={error && /name/i.test(error) ? true : undefined}>
              <FieldLabel htmlFor="room-title">Name</FieldLabel>
              <Input id="room-title" value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} />
            </Field>
          ) : null}
          <Field>
            <FieldLabel htmlFor="room-topic">Topic</FieldLabel>
            <Textarea id="room-topic" value={topic} maxLength={280} rows={3} placeholder="What this room is for" onChange={(e) => setTopic(e.target.value)} />
          </Field>
          {error ? <FieldError>{error}</FieldError> : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void save()}>
              {busy ? <Spinner /> : null}
              Save
            </Button>
          </div>
        </div>
      </Section>
    )
  }

  return (
    <Section
      title="About"
      action={
        powers.edit ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Edit room details"
            onClick={() => {
              setTitle(channel.title)
              setTopic(channel.topic ?? "")
              setError(null)
              setEditing(true)
            }}
          >
            <PencilIcon />
          </Button>
        ) : null
      }
    >
      <RoomLogo channel={channel} isDb={isDb} canEdit={powers.edit} onSaved={onSaved} />
      <p className="text-sm font-medium">{channel.title}</p>
      <p className="mt-1 text-sm whitespace-pre-line text-muted-foreground">{channel.topic?.trim() || (powers.edit ? "No topic yet. Add one so people and agents know what this room is for." : "No topic.")}</p>
      {channel.archived ? <p className="mt-2 text-xs font-medium text-muted-foreground">Archived: read-only.</p> : null}
    </Section>
  )
}

/// A big toggle tile for "For you": tinted icon, label, one-line hint.
function MarkTile({ active, tone, icon, label, hint, onClick }: { active: boolean; tone: "amber" | "primary"; icon: React.ReactNode; label: string; hint: string; onClick: () => void }) {
  const tint = tone === "amber" ? "bg-amber-500/15 text-amber-600 dark:text-amber-400" : "bg-primary/12 text-primary"
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "group flex flex-col items-start gap-2 rounded-xl border p-3 text-left transition-all hover:-translate-y-px hover:shadow-sm focus-visible:outline-2 focus-visible:outline-ring",
        active ? (tone === "amber" ? "border-amber-500/40 bg-amber-500/5" : "border-primary/40 bg-primary/5") : "border-border bg-card hover:border-foreground/20",
      )}
    >
      <span className={cn("flex size-8 items-center justify-center rounded-full transition-colors", active ? tint : "bg-muted text-muted-foreground group-hover:text-foreground")}>{icon}</span>
      <span className="min-w-0">
        <span className="block text-sm font-medium leading-tight">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
    </button>
  )
}

export function RoomPanel({
  channel,
  members,
  powers,
  meUser,
  linkedTasks,
  terminals,
  messages,
  addCandidates,
  agentCandidates,
  onAddMember,
  onJumpToMessage,
  onClose,
  actor = null,
  onActor,
  onMessage,
  editRequest = 0,
  myMark = null,
  onMark,
  isDb = false,
}: {
  /// This is the project's database room (its default icon).
  isDb?: boolean
  /// My own mark on this room (favorite / archived) and how to change it.
  myMark?: ChannelMark | null
  onMark?: (mark: ChannelMark | null) => void
  /// Someone picked in Members or from an @mention: show who they are.
  actor?: Actor | null
  onActor?: (a: Actor | null) => void
  onMessage?: (a: Actor) => void
  /// Bumped by the header's "Edit room": opens About in edit mode.
  editRequest?: number
  channel: TaskflowAgentChannel
  members: RoomMembers
  powers: RoomPowers
  meUser: number | null
  linkedTasks: { id: number; title: string; status: TaskStatus }[]
  terminals: AgentTerminalSessionView[]
  messages: AgentMessage[]
  addCandidates: { user: number; name: string }[]
  /// Agents of the project not yet in the room (#5951).
  agentCandidates: { id: number; name: string }[]
  onAddMember: (user: number) => Promise<void>
  onJumpToMessage: (id: number) => boolean
  onClose?: () => void
}) {
  const { applyLiveUpdate, live } = useWorkspace()
  const now = useLivenessNow()
  const [busy, setBusy] = useState<string | null>(null)
  const total = members.agents.length + members.people.length
  const working = members.agents.filter((a) => a.working && a.online)
  const liveTerms = terminals.filter((t) => working.some((a) => a.id === t.agentId) && t.hasStream).slice(0, 2)

  const saved = (c: TaskflowAgentChannel) => applyLiveUpdate((w) => ({ ...w, agentChannels: upsertById(w.agentChannels, c) }))

  async function remove(memberId: number, name: string, self: boolean) {
    setBusy(`rm:${memberId}`)
    try {
      await removeChannelMember(channel.id, memberId)
      applyLiveUpdate((w) => ({ ...w, agentChannelMembers: w.agentChannelMembers.filter((m) => m.id !== memberId) }))
      toast.success(self ? `You left ${channel.title}` : `${name} was removed`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't remove them.")
    } finally {
      setBusy(null)
    }
  }

  async function addAgent(id: number, name: string) {
    try {
      const row = await addChannelAgent(channel.id, id)
      applyLiveUpdate((w) => ({ ...w, agentChannelMembers: upsertById(w.agentChannelMembers, row) }))
      toast.success(`${name} joined ${channel.title}`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't add the agent.")
    }
  }

  async function archive(next: boolean) {
    setBusy("archive")
    try {
      saved(await setChannelArchived(channel.id, next))
      toast.success(next ? "Room archived" : "Room unarchived")
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't change the room.")
    } finally {
      setBusy(null)
    }
  }

  const iAmIn = members.people.find((p) => p.user === meUser)
  if (actor && onActor) return <ActorDetails actor={actor} onBack={() => onActor(null)} onMessage={(a) => onMessage?.(a)} />
  const pick = (a: Actor) => onActor?.(a)

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Same 56px header as the list and the conversation. */}
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-4">
        <h2 className="text-sm font-semibold">Room details</h2>
        {onClose ? (
          <Button variant="ghost" size="icon-sm" aria-label="Close room details" onClick={onClose}>
            <XIcon />
          </Button>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <About key={`${channel.id}:${channel.title}:${channel.topic ?? ""}:${editRequest}`} channel={channel} powers={powers} onSaved={saved} startEditing={editRequest > 0} isDb={isDb} />

        {/* Mine alone: favorites list first; archiving for me only tidies my
            list (the room-wide archive below makes it read-only for all). */}
        {onMark ? (
          <section className="border-b border-border px-4 py-3">
            <p className="mb-2 text-xs font-medium text-muted-foreground">For you</p>
            <div className="grid grid-cols-2 gap-2">
              <MarkTile
                active={myMark === "favorite"}
                tone="amber"
                icon={<StarIcon className={cn("size-4", myMark === "favorite" && "fill-current")} />}
                label={myMark === "favorite" ? "Favorited" : "Favorite"}
                hint={myMark === "favorite" ? "Tap to remove" : "Pin to the top"}
                onClick={() => onMark(myMark === "favorite" ? null : "favorite")}
              />
              {!channel.archived ? (
                <MarkTile
                  active={myMark === "archived"}
                  tone="primary"
                  icon={myMark === "archived" ? <ArchiveRestoreIcon className="size-4" /> : <ArchiveIcon className="size-4" />}
                  label={myMark === "archived" ? "Archived" : "Archive"}
                  hint={myMark === "archived" ? "Tap to restore" : "Hide from my list"}
                  onClick={() => onMark(myMark === "archived" ? null : "archived")}
                />
              ) : null}
            </div>
          </section>
        ) : null}

        {/* Single-purpose rooms get archived when the work is done: read-only,
            out of the sidebar, kept under "Archived" in the chat list. */}
        {powers.archive ? (
          <section className="border-b border-border px-4 py-3">
            {channel.archived ? (
              <div className="flex items-center gap-3 rounded-lg border border-border bg-muted/50 px-3 py-2.5">
                <ArchiveIcon className="size-4 shrink-0 text-muted-foreground" />
                <p className="min-w-0 flex-1 text-xs text-muted-foreground">Archived. Read-only, and hidden from the sidebar.</p>
                <Button size="sm" variant="outline" disabled={busy === "archive"} onClick={() => void archive(false)}>
                  <ArchiveRestoreIcon />
                  Unarchive
                </Button>
              </div>
            ) : (
              <AlertDialog>
                <AlertDialogTrigger render={<Button variant="outline" size="sm" className="w-full justify-start" disabled={busy === "archive"} />}>
                  <ArchiveIcon />
                  Archive this room
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Archive #{channel.title}?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Nobody can post in it any more, people or agents, and it leaves the sidebar. Its messages and files stay, under Archived in the chat list. You can unarchive it any time.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction onClick={() => void archive(true)}>Archive room</AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
          </section>
        ) : null}

        {liveTerms.length ? (
          <Section title="Live in this room" action={<span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><span className="size-1.5 rounded-full bg-running" />{working.length} working</span>}>
            <div className="grid gap-2">
              {liveTerms.map((t) => (
                <div key={t.agentId} className="flex max-h-48 flex-col overflow-hidden rounded-lg">
                  <TerminalTranscript session={t} preview />
                </div>
              ))}
            </div>
          </Section>
        ) : null}

        <Section title="Members" count={total}>
          {members.agents.length ? (
            <>
              <p className="mb-1 text-xs font-medium text-muted-foreground">Agents</p>
              <ul className="mb-3 grid gap-0.5">
                {members.agents.map((a) => (
                  <li key={a.id} className="group flex items-center gap-2 rounded-md px-1 py-1 hover:bg-muted/60">
                    <button type="button" className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left hover:underline" onClick={() => pick({ kind: "agent", id: a.id })} title={`About ${a.name}`}>
                      <ActorAvatar model={guessModel(a.runtime) ?? guessModel(a.name)} name={a.name} status={a.online ? (a.working ? "running" : "idle") : "offline"} size="sm" />
                      <span className="min-w-0 flex-1 truncate text-sm">{a.name}</span>
                    </button>
                    {a.online && a.working ? (
                      <TaskLink task={a.working.id} className="shrink-0" title={`#${a.working.id} ${a.working.title}`}>
                        <StatusChip tone="running" label="Working" />
                      </TaskLink>
                    ) : a.online ? (
                      <span className="shrink-0 text-xs text-muted-foreground">Online</span>
                    ) : (
                      <span className="shrink-0 text-xs text-muted-foreground">{timeAgo(a.lastSeen, now) ?? "Offline"}</span>
                    )}
                    {powers.removeMembers && a.memberId != null ? (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                        aria-label={`Remove ${a.name}`}
                        title={`Remove ${a.name}`}
                        disabled={busy === `rm:${a.memberId}`}
                        onClick={() => void remove(a.memberId!, a.name, false)}
                      >
                        <UserMinusIcon />
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          {members.people.length ? (
            <>
              <p className="mb-1 text-xs font-medium text-muted-foreground">People</p>
              <ul className="grid gap-0.5">
                {members.people.map((p) => {
                  const self = p.user === meUser
                  const canRemove = p.memberId != null && (self ? channel.kind !== "direct" && !channel.is_public : powers.removeMembers)
                  return (
                    <li key={p.user} className="group flex items-center gap-2 rounded-md px-1 py-1 hover:bg-muted/60">
                      <button type="button" className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left hover:underline" onClick={() => pick({ kind: "user", id: p.user })} title={`About ${p.name}`}>
                        <ActorAvatar name={p.name} size="sm" />
                        <span className="min-w-0 flex-1 truncate text-sm">
                          {p.name}
                          {self ? <span className="text-muted-foreground"> (you)</span> : null}
                        </span>
                      </button>
                      <span className="shrink-0 text-xs text-muted-foreground capitalize">{p.role ?? ""}</span>
                      {canRemove ? (
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                          aria-label={self ? "Leave this room" : `Remove ${p.name}`}
                          title={self ? "Leave this room" : `Remove ${p.name}`}
                          disabled={busy === `rm:${p.memberId}`}
                          onClick={() => void remove(p.memberId!, p.name, self)}
                        >
                          <UserMinusIcon />
                        </Button>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </>
          ) : null}
          {powers.addMembers ? (
            addCandidates.length || agentCandidates.length ? (
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="outline" size="sm" className="mt-3 w-full" />}>
                  <PlusIcon />
                  Add a person or agent
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="min-w-56">
                  {/* Base UI: a label must sit inside its group. */}
                  {agentCandidates.length ? (
                    <DropdownMenuGroup>
                      <DropdownMenuLabel>Agents</DropdownMenuLabel>
                      {agentCandidates.map((a) => (
                        <DropdownMenuItem key={`a${a.id}`} onClick={() => void addAgent(a.id, a.name)}>
                          {a.name}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuGroup>
                  ) : null}
                  {addCandidates.length ? (
                    <DropdownMenuGroup>
                      <DropdownMenuLabel>People</DropdownMenuLabel>
                      {addCandidates.map((c) => (
                        <DropdownMenuItem key={`u${c.user}`} onClick={() => void onAddMember(c.user).catch((e: unknown) => toast.error(e instanceof Error ? e.message : "Couldn't add them."))}>
                          {c.name}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuGroup>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <p className="mt-3 text-xs text-muted-foreground">Everyone in the project is already here.</p>
            )
          ) : null}
          {iAmIn == null && !channel.is_public && channel.kind !== "direct" && live ? <p className="mt-3 text-xs text-muted-foreground">You can read this room as a project admin.</p> : null}
        </Section>

        {linkedTasks.length ? (
          <Section title="Linked tasks">
            <ul className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1">
              {linkedTasks.map((t) => (
                <li key={t.id} className="min-w-0">
                  {/* Long titles wrap (no x-scroll); the chip stays on the first line. */}
                  <TaskLink task={t.id} className="flex min-w-0 items-start gap-2 rounded-md px-1 py-1 text-sm hover:bg-muted/60">
                    <TaskStatusChip status={t.status} className="mt-px shrink-0" />
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <span className="font-mono text-xs text-muted-foreground">#{t.id}</span> {t.title}
                    </span>
                  </TaskLink>
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        <Section title="Files">
          <ChatFilesTab channelId={channel.id} messages={messages} currentUserId={meUser} dense onJumpToMessage={onJumpToMessage} />
        </Section>

      </div>
    </div>
  )
}
