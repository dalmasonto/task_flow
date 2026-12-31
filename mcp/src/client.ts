/**
 * A small typed HTTP client for the TaskFlow backend's agent-authed API.
 *
 * One method per endpoint in the agent surface (Stages 1–6). Every request is
 * authenticated with the profile key via `Authorization: Agent <key>`; the base
 * URL is the resolved profile's `server`. A non-2xx response is turned into a
 * thrown {@link TaskflowApiError} carrying the backend's `detail`/text so the
 * MCP tool (or hook) surfaces a real reason, never a bare status.
 *
 * `fetchImpl` is injectable so the client can be unit-tested against a stub
 * without a live backend.
 */

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | FormData;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  text: () => Promise<string>;
}>;

export interface TaskflowClientOptions {
  /** Base server URL, e.g. `http://localhost:8000` (trailing slash trimmed). */
  server: string;
  /** The profile's raw `tfk_…` key. */
  key: string;
  /** Injectable fetch (defaults to the global `fetch`). */
  fetchImpl?: FetchLike;
  /** Per-request timeout in ms (default 15000). */
  timeoutMs?: number;
}

/** An unsaved override: one value for every theme, or per theme `{light?, dark?, <theme>?}`. */
export type DesignOverrideValue = string | Record<string, string>;

/** Optional `design_screenshot` controls; see the tool's description. */
export type DesignScreenshotOptions = {
  width?: number;
  height?: number;
  dpr?: number;
  mobile?: boolean;
  full_page?: boolean;
  frame?: "none" | "classic" | "device";
  /** light | dark | both | all | any theme the project declares. */
  theme?: string;
  /** Unsaved overrides: `{"--name": value | {light?, dark?, <theme>?}}`. */
  tokens?: Record<string, DesignOverrideValue>;
  css?: string;
  max_px?: number;
  /** #525: where the render goes. `to` is `inline` (default) | `message` |
   *  `url`; `message` needs `channel`. Flat on the wire — these four become
   *  query parameters, because the route is a GET. */
  deliver?: "inline" | "message" | "url";
  deliver_channel?: number;
  deliver_body?: string;
  deliver_reply_to?: number;
};

/** `design_compare` request body (minus `project`). */
export type DesignCompareInput = {
  routes: (string | { route: string; state?: string; label?: string })[];
  variants: { label: string; tokens?: Record<string, DesignOverrideValue>; css?: string }[];
  /** Theme rows: any themes the project declares. */
  themes?: string[];
  viewport?: string;
  width?: number;
  height?: number;
  checks?: { fg: string; bg: string; label?: string }[];
  scale?: number;
  /** Overrides every variant starts from. */
  tokens?: Record<string, DesignOverrideValue>;
  /** CSS every variant gets. */
  css?: string;
  include_apply?: boolean;
  max_px?: number;
  /** #525: `inline` (default) | `message` (needs `deliver_channel`) | `url`. */
  deliver?: "inline" | "message" | "url";
  deliver_channel?: number;
  deliver_body?: string;
  deliver_reply_to?: number;
};

export type DesignCompareResult = {
  mime: string;
  images: { routes: string[]; size?: { width: number; height: number }; png_base64?: string }[];
  /** #525: present when `deliver` sent the render somewhere else — ids and
   *  sizes instead of pixels, and then `images[]` carries no base64. */
  delivered?: unknown;
  split: boolean;
  grid: { columns: string[]; rows: { route: string; theme: string; label?: string | null }[] };
  checks: {
    variant: string;
    theme: string;
    fg: string;
    bg: string;
    label?: string | null;
    fgValue?: string;
    bgValue?: string;
    ratio?: number;
    aa?: boolean;
    aaLarge?: boolean;
    error?: string;
  }[];
  apply?: Record<string, { patch: unknown; added_to_custom?: string[]; css_not_applied?: boolean }>;
  tokens_version?: number | null;
  warnings: string[];
};

/** An error carrying the backend's status + parsed detail. */
export class TaskflowApiError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly method: string;
  readonly path: string;
  /** The backend's machine code when the body carried one (its `error` field,
   *  e.g. `cannot_delete_self` or `capability_denied`). A tool that must say
   *  something more specific than the human sentence keys off this — never off
   *  the sentence's wording. */
  readonly code?: string;
  /** #700: the capability a `capability_denied` refusal is about, so the
   *  message can name it instead of restating the prose. */
  readonly capability?: string;
  constructor(
    method: string,
    path: string,
    status: number,
    detail: string,
    code?: string,
    capability?: string,
  ) {
    super(`${method} ${path} → ${status}: ${detail}`);
    this.name = "TaskflowApiError";
    this.status = status;
    this.detail = detail;
    this.method = method;
    this.path = path;
    this.code = code;
    this.capability = capability;
  }
}

type QueryValue = string | number | boolean | null | undefined;

interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  form?: FormData;
  timeoutMs?: number;
  /**
   * Opt in to a single network-error retry with a fresh connection. ONLY safe
   * for idempotent operations: a `fetch failed` cannot tell "never reached the
   * server" from "processed, but the response was lost", so retrying a
   * non-idempotent write (create task, post message, log activity, append frame,
   * submit review) could duplicate it. Reads and cursor/liveness updates set
   * this; content-creating writes do not. See the retry loop in `request`.
   */
  idempotent?: boolean;
}

const API_PREFIX = "/api/taskflow";

// ---- Endpoint payload / response shapes (only the fields the client asserts) ----

/** #886 §2.2: the server's clock at whoami time, so dates/weekdays in prose are never guessed. */
export interface ServerTime {
  date: string;
  weekday: string;
  time: string;
  timezone: string;
  utc_offset: string;
}

/** #1192: one live session carrying this identity (whoami/register echoes). */
export interface LiveSessionRef {
  id: number;
  session_identifier: string;
  last_seen_at: string | null;
}

/** #615/#616: one instructions block on `whoami`; both keys null when unset. */
export interface InstructionsBlock {
  markdown: string | null;
  updated_at: string | null;
}

export interface Whoami {
  agent_id: number;
  display_name: string;
  identifier: string;
  project: number;
  status: string;
  /** #605: the scopes THIS KEY carries (e.g. `["agents:manage"]`). Absent on a
   *  backend that predates scopes — treat that as an ordinary key. */
  scopes?: string[];
  /** #700: the default-on capabilities this key may NOT use. */
  denied_scopes?: string[];
  /** #700: the EFFECTIVE set — defaults minus denials plus grants. What the key
   *  can actually do; absent on a backend that predates #700, in which case
   *  every ordinary agent ability applies. */
  capabilities?: string[];
  /** #615: this agent's role instructions. Absent on a backend that predates them. */
  instructions?: InstructionsBlock;
  /** #616: the project's instructions for every agent. Absent on an older backend. */
  project_instructions?: InstructionsBlock;
  /** #1127: the user id of this agent's own human (who linked it); null when
   *  none. Absent on an older backend, which leaves pane notices unmarked. */
  linked_by_user?: number | null;
  /** #886 §2.2: server clock (date/weekday/time/zone) at whoami time. */
  server_time?: ServerTime;
  /** #1192: every LIVE session carrying this identity right now — more than
   *  one means another terminal shares this agent (and its read cursor). */
  live_sessions?: LiveSessionRef[];
  /** #1078: the model vendor (anthropic|openai|google|other); null when unset. */
  provider?: string | null;
  /** #1088: this agent's saved start command for `taskflow start`; null when none. */
  start_command?: string | null;
}

/** #605: the body of `POST /agents/agent/agents`. No `scopes` field exists —
 *  see `TaskflowClient.createAgent`. */
export interface CreateAgentInput {
  display_name: string;
  profile: string;
  project_root?: string;
  runtime?: string;
  version?: string;
  instructions_markdown?: string;
  /** #932: saved start command applied at creation (`launch_agent`). */
  start_command?: string;
}

/** #605: the reply to a mint — the raw `key` is shown ONCE and never stored. */
export interface MintedAgent {
  agent_id: number;
  identifier: string;
  display_name: string;
  project: number;
  profile: string;
  instructions_applied: boolean;
  /** Always empty on this path: an agent-minted key never carries a scope. */
  scopes: string[];
  key: string;
  taskflow_profile: { agent_id: number; key: string; display_name: string };
}

export interface ChannelSummary {
  id: number;
  title: string;
  kind: string;
  topic: string | null;
}

/** A room member: an agent or a person of the project, by id. */
export interface RoomMember {
  kind: "agent" | "user";
  id: number;
}

export interface RoomWithMembers extends ChannelSummary {
  members: Array<{ member_kind: string; agent: number | null; user: number | null; display_name: string }>;
}

export interface AgentSummary {
  id: number;
  display_name: string;
  identifier: string;
  status: string;
  last_seen_at: string | null;
  /** #1078: model vendor; #1088: start command (present only on the CALLER's own row). */
  provider?: string | null;
  start_command?: string | null;
}

export interface MessagesPage {
  messages: unknown[];
  read_cursor: number | null;
  /** Size of this page — with `unread: true`, the number of unread messages. */
  unread_count?: number;
}

export interface SessionRow {
  id: number;
  session_identifier: string;
  status: string;
  [key: string]: unknown;
}

/** #1497: one approval request row (the backend's `approvals::request_json`). */
export interface ApprovalRow {
  id: number;
  project: number;
  agent: number;
  agent_label: string | null;
  action: string;
  target_ref: string;
  summary: string | null;
  status: "pending" | "approved" | "denied" | "consumed";
  decided_by: number | null;
  decided_at: string | null;
  created_at: string | null;
  [key: string]: unknown;
}

export interface ApprovalRequestInput {
  action: string;
  target_ref: string;
  summary?: string;
}

export interface SendMessageInput {
  channel: number;
  body_markdown: string;
  priority?: string;
  client_nonce?: string;
  /** Flags this message as a design-conversation answer. No server inference
   *  on the agent path — an omitted value defaults to false. */
  is_design?: boolean;
  /** Resolved by `resolveAttachments`; switches the POST to multipart. */
  attachments?: { filename: string; bytes: Buffer }[];
  /** #317: the id of the message this one replies to (same channel). */
  reply_to?: number;
  /** Chat threads: post inside this root's thread (same channel). */
  thread_root?: number;
  /** Chat threads: a thread reply that also shows in the channel feed. */
  also_send?: boolean;
  /** #1635: ephemeral one-off message — delivered directly via realtime and
   *  never stored in the DB or logged. */
  one_off?: boolean;
  /** #644: a structured question set the human answers in a rendered dialog.
   *  The answers come back as an ordinary REPLY to this message. */
  questions?: StructuredQuestions;
}

/// #644: the question set the chat renders. Validated server-side
/// (`questions::validate`), so a typo comes back as a 400 with the reason.
export interface StructuredQuestions {
  title?: string;
  questions: StructuredQuestion[];
  submit_label?: string;
  cancel_label?: string;
}

export interface StructuredQuestion {
  /** Stable identity for the answer, unique in the set (`[a-z0-9_-]{1,40}`). */
  key: string;
  label: string;
  type: "radio" | "select" | "text" | "date";
  /** radio/select only: at least 2. */
  options?: { value: string; label: string; description?: string }[];
  /** radio/select only: offer an "Other…" free-text choice. */
  allow_other?: boolean;
  required?: boolean;
  /** text only. */
  placeholder?: string;
  multiline?: boolean;
}

export interface CreateTaskInput {
  title: string;
  description_markdown?: string;
  priority?: string;
  notes_markdown?: string;
  claim?: boolean;
  /// #606: the project repo this task belongs to (`owner/name`). Omit for the
  /// project's default repo.
  repo?: string;
  /// #1128: branch/PR this task's work lives on (validated against linked repos).
  branch?: string;
  pr_number?: number;
}

/**
 * Fields of a task that an agent may edit. Every one is optional: what is
 * absent is left alone rather than blanked.
 *
 * Status, assignment and project are deliberately NOT here — they move through
 * `updateTaskStatus` and `claimTask`, and the project is derived from the
 * credential and never accepted from a caller.
 */
export interface UpdateTaskInput {
  title?: string;
  description_markdown?: string;
  notes_markdown?: string;
  priority?: string;
  /// #606: move the task to one of the project's linked repos, or pass `null`
  /// to put it back on the project default.
  repo?: string | null;
  /// #1128: branch/PR for review CI; null clears.
  branch?: string | null;
  pr_number?: number | null;
}

/** #1113: the body of `POST /agents/wakeups`, exactly as the server reads it. */
export interface WakeupInput {
  /** The agent to wake; omitted = this agent. */
  agent?: number;
  trigger: "after_time" | "task_unblocked" | "reply_to_message" | "message_in_room";
  task?: number;
  message?: number;
  channel?: number;
  mentions_only?: boolean;
  fire_at?: string;
  in_minutes?: number;
  note: string;
  deliver?: "pane" | "room" | "both";
  deliver_channel?: number;
}

export interface RegisterSessionInput {
  session_identifier: string;
  host?: string;
  pid?: number;
  cwd?: string;
  transport?: string;
}

export interface FrameInput {
  content: string;
  stream?: string;
  task?: number;
}

export interface ActivityEventInput {
  action: string;
  body_markdown?: string;
  metadata_json?: string;
  task?: number;
  /** Also mirror this event to the task's linked GitHub issue (opt-in, best-effort). */
  post_to_github?: boolean;
}

/**
 * One arrangement edit — the whole body of `PUT /agents/design/layout`, tagged
 * by which of the four operations it is.
 *
 * An OPERATION, never a document: `GET /agents/design/layout` is the panel's
 * view of the arrangement and is lossy in both directions, so a document built
 * from a read must never be sent back. Each variant names exactly the edit
 * intended, which is what makes a write safe to apply to a board the caller has
 * not read.
 */
export type DesignLayoutOp =
  | { create_group: { name: string } }
  | { update_group: { group_id: string; name: string } }
  | { reorder_group: { group_id: string; position: number } }
  | { reorder_page: { route: string; group_id?: string; position?: number } }
  | { delete_group: { group_id: string } }
  // #508: the user flow — arrows between pages on the Flow canvas, and each
  // page's fixed node position there.
  | { link_pages: { from: string; to: string; label?: string } }
  | { unlink_pages: { edge_id: string } | { from: string; to: string } }
  | { update_link: { edge_id: string; label?: string } }
  | { place_page: { route: string; x: number; y: number } }
  // #682: a page's Pages-panel label. Omit `label` (or send "") to clear it
  // back to the manifest title. Bulk renames are a batch of these.
  | { set_label: { route: string; label?: string } };

export class TaskflowClient {
  private readonly server: string;
  private readonly key: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: TaskflowClientOptions) {
    this.server = options.server.replace(/\/+$/, "");
    this.key = options.key;
    const globalFetch = (globalThis as { fetch?: FetchLike }).fetch;
    const impl = options.fetchImpl ?? globalFetch;
    if (!impl) {
      throw new Error("No fetch implementation available (Node >=18 or pass fetchImpl).");
    }
    this.fetchImpl = impl;
    this.timeoutMs = options.timeoutMs ?? 15000;
  }

  // ---- core request helper -------------------------------------------------

  private async request<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    let url = `${this.server}${path}`;
    if (options.query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== null && v !== "") {
          params.set(k, String(v));
        }
      }
      const qs = params.toString();
      if (qs) url += `?${qs}`;
    }

    const headers: Record<string, string> = {
      Authorization: `Agent ${this.key}`,
      Accept: "application/json",
    };
    const init: Parameters<FetchLike>[1] = { method, headers };
    if (options.form !== undefined) {
      // Deliberately no Content-Type: fetch must set it to supply the
      // multipart boundary. Setting it here produces a body the server
      // cannot parse.
      init!.body = options.form;
    } else if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init!.body = JSON.stringify(options.body);
    }

    // Retry ONCE on a network-level failure with a fresh connection. A reused
    // keep-alive socket that a stateful gateway (NAT64 here) silently dropped
    // throws `fetch failed` before the request reaches the server — a second
    // attempt gets a new socket and usually succeeds, which is what turns a
    // wedged connection into a self-healing one instead of needing a restart.
    //
    // Gated on `options.idempotent`: a `fetch failed` cannot distinguish "never
    // reached the server" from "processed, response lost", so only operations
    // that are safe to run twice opt in (reads, mark_read, heartbeat, close).
    // Content-creating writes (create task, send message, report review, log
    // activity, append frames) never retry — a duplicate would be worse than a
    // surfaced error. Multipart form bodies are excluded regardless (a FormData
    // body may not survive a second send).
    const canRetry = options.idempotent === true && options.form === undefined;
    let res: Awaited<ReturnType<FetchLike>> | undefined;
    let lastErr: unknown;
    for (let tryNo = 0; tryNo < (canRetry ? 2 : 1); tryNo++) {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        options.timeoutMs ?? this.timeoutMs,
      );
      init!.signal = controller.signal;
      try {
        res = await this.fetchImpl(url, init);
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        // A timeout (the controller aborted) is not worth a second try — the
        // deadline is spent. A raw connection failure is.
        if (controller.signal.aborted) break;
      } finally {
        clearTimeout(timer);
      }
    }
    if (lastErr !== undefined || res === undefined) {
      const message = lastErr instanceof Error ? lastErr.message : "request failed";
      throw new TaskflowApiError(method, path, 0, `network error: ${message}`);
    }

    const raw = await res.text();
    if (!res.ok) {
      const line = parseErrorLine(raw);
      throw new TaskflowApiError(
        method,
        path,
        res.status,
        extractDetail(raw, res.statusText),
        line.code,
        line.capability,
      );
    }
    if (!raw) {
      return undefined as T;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      // A 2xx with a non-JSON body (e.g. the health string) — hand it back raw.
      return raw as unknown as T;
    }
  }

  // ---- READS ---------------------------------------------------------------

  /** `GET /agents/whoami` — the identity behind the presented credential. */
  whoami(): Promise<Whoami> {
    return this.request("GET", `${API_PREFIX}/agents/whoami`, { idempotent: true });
  }

  /** `GET /agents/tasks?status=&assigned=&limit=&offset=` — one page of the agent's project board (default 50, max 200). */
  listTasks(
    params: { status?: string; assigned?: string; limit?: number; offset?: number; ready?: boolean } = {},
  ): Promise<unknown[]> {
    return this.request("GET", `${API_PREFIX}/agents/tasks`, {
      query: {
        status: params.status,
        assigned: params.assigned,
        limit: params.limit,
        offset: params.offset,
        ready: params.ready,
      },
      idempotent: true,
    });
  }

  /** `GET /agents/tasks/{task}` — one task whole: flat row + `attachments` + `comments` (#1477). */
  getTask(task: number): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/tasks/${task}`, { idempotent: true });
  }

  /** #1129 `POST /agents/tasks/{task}/relations` — the checked relation create
   *  (cycle-guarded `blocks` edges). The path task must be one of the ends. */
  createRelation(
    task: number,
    input: { source_task: number; target_task: number; kind: string; detail_markdown?: string },
  ): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/tasks/${task}/relations`, { body: input });
  }

  /** #1057 `GET /agents/search` — multi-keyword search over tasks (default)
   *  and/or messages the agent may see. Keywords travel comma-joined in one
   *  `q` (the endpoint splits and normalizes them). */
  search(params: { keywords: string[]; corpora?: string[]; match?: "any" | "all"; limit?: number; offset?: number }): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/search`, {
      query: {
        q: params.keywords.join(","),
        in: params.corpora?.join(","),
        match: params.match,
        limit: params.limit,
        offset: params.offset,
      },
      idempotent: true,
    });
  }

  /** #1031 `GET /agents/tasks/query` — the unified cursor/filter/count query. */
  taskQuery(params: {
    cursor?: string;
    limit?: number;
    order?: string;
    status?: string;
    column?: string;
    assignee?: string;
    priority?: string;
    q?: string;
    repo?: string;
    fields?: string[];
    counts_by?: string;
  }): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/tasks/query`, {
      query: {
        cursor: params.cursor,
        limit: params.limit,
        order: params.order,
        status: params.status,
        column: params.column,
        assignee: params.assignee,
        priority: params.priority,
        q: params.q,
        repo: params.repo,
        fields: params.fields?.join(","),
        counts_by: params.counts_by,
      },
      idempotent: true,
    });
  }

  /** `GET /agents/channels` — channels the agent may see. */
  listChannels(): Promise<ChannelSummary[]> {
    return this.request("GET", `${API_PREFIX}/agents/channels`, { idempotent: true });
  }

  /** #1478 `POST /agents/agent/channels` — open a room and seat members in it.
   *  Idempotent per (this agent, title): a retry returns the same room. */
  createRoom(input: { title: string; topic?: string; members?: RoomMember[] }): Promise<RoomWithMembers> {
    return this.request("POST", `${API_PREFIX}/agents/agent/channels`, { body: input, idempotent: true });
  }

  /** #1478 `POST /agents/agent/channels/{c}/members` — a member adds someone. */
  addRoomMember(channel: number, member: RoomMember): Promise<RoomWithMembers> {
    return this.request("POST", `${API_PREFIX}/agents/agent/channels/${channel}/members`, { body: member, idempotent: true });
  }

  /** #721 `POST /agents/agent/channels/direct` — find-or-create the one Direct
   *  channel for this (agent, recipient) pair. Server-side idempotent: a retry
   *  (or the reverse direction) returns the same channel. */
  openDirect(recipient: RoomMember): Promise<RoomWithMembers> {
    return this.request("POST", `${API_PREFIX}/agents/agent/channels/direct`, { body: { recipient }, idempotent: true });
  }

  /** `GET /agents/agents` — the other agents in the caller's project. */
  listAgents(): Promise<AgentSummary[]> {
    return this.request("GET", `${API_PREFIX}/agents/agents`, { idempotent: true });
  }

  /** `GET /agents/prompts` — this agent's OPEN (pending) prompts. #127: the MCP
   *  hydrates its message gate from this on connect/reconnect so a prompt raised
   *  while the stream was down still pauses pane delivery. */
  listOpenPrompts(): Promise<Array<{ id: number; agent: number; session: number; status: string }>> {
    return this.request("GET", `${API_PREFIX}/agents/prompts`, { idempotent: true });
  }

  /** `GET /agents/messages?channel=&since=&limit=&from=&until=` → `{ messages, read_cursor }`. */
  listMessages(params: {
    channel: number;
    since?: number;
    limit?: number;
    /** Only messages past this agent's read cursor. */
    unread?: boolean;
    /** #1211: `created_at` lower bound (RFC3339 datetime or YYYY-MM-DD). */
    from?: string;
    /** #1211: `created_at` upper bound (RFC3339, or a whole UTC day for YYYY-MM-DD). */
    until?: string;
  }): Promise<MessagesPage> {
    return this.request("GET", `${API_PREFIX}/agents/messages`, {
      query: {
        channel: params.channel,
        since: params.since,
        limit: params.limit,
        unread: params.unread,
        from: params.from,
        until: params.until,
      },
      idempotent: true,
    });
  }

  // ---- #617: the project toolbox -------------------------------------------

  /** `GET /agents/toolbox` — the index. Never carries code. */
  toolboxList(params: { kind?: string; tag?: string; query?: string; with_bodies?: boolean } = {}): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/toolbox`, {
      query: { kind: params.kind, tag: params.tag, query: params.query, with_bodies: params.with_bodies ? "true" : undefined },
      idempotent: true,
    });
  }

  /** `GET /agents/toolbox/{name}` — the full entry, code included. */
  toolboxGet(name: string): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/toolbox/${encodeURIComponent(name)}`, { idempotent: true });
  }

  /** `POST /agents/toolbox/{name}` — create or update (the version gate is the
   *  server's: a stale `base_version` is a 409). */
  toolboxSave(name: string, input: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/toolbox/${encodeURIComponent(name)}`, { body: input });
  }

  /** `POST /agents/toolbox/{name}/run` — record how a run went. */
  toolboxReportRun(name: string, ok: boolean, note?: string): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/toolbox/${encodeURIComponent(name)}/run`, {
      body: { ok, note },
    });
  }

  /** `POST /agents/toolbox/{name}/deprecate` — retire an entry, with a reason. */
  toolboxDeprecate(name: string, reason: string): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/toolbox/${encodeURIComponent(name)}/deprecate`, {
      body: { reason },
    });
  }

  // ---- #TSK1806: account-level & public verified skills --------------------

  /** `GET /agents/skills` — metadata for skills owned by the agent's owner account. */
  listSkills(): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/skills`, { idempotent: true });
  }

  /** `GET /agents/skills/search` — search owner account skills + public verified skills. */
  searchSkills(params: { q?: string; tag?: string; limit?: number } = {}): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/skills/search`, {
      query: { q: params.q, tag: params.tag, limit: params.limit },
      idempotent: true,
    });
  }

  /** `GET /agents/skills/{skill_id}` — read full skill content (ACL enforced server-side). */
  readSkill(skillId: number): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/skills/${encodeURIComponent(String(skillId))}`, {
      idempotent: true,
    });
  }

  // ---- #TSK1639: unified agents calendar & wake-me timers -----------------

  /** `GET /agents/calendar` — list agent's calendar events (or whole project with scope="project"). */
  calendarList(params: { scope?: "mine" | "project"; status?: string; include_closed?: boolean; limit?: number } = {}): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/calendar`, {
      query: {
        scope: params.scope,
        status: params.status,
        include_closed: params.include_closed ? "true" : undefined,
        limit: params.limit,
      },
      idempotent: true,
    });
  }

  /** `GET /agents/calendar/agenda` — due_now + next_up agenda for this agent. */
  calendarAgenda(): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/calendar/agenda`, { idempotent: true });
  }

  /** `POST /agents/calendar` — schedule an event for self or another agent in the same project (A2A). */
  calendarCreate(input: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/calendar`, { body: input });
  }

  /** `PATCH /agents/calendar/{event_id}` — update/reschedule an event. */
  calendarUpdate(eventId: number, input: Record<string, unknown>): Promise<unknown> {
    return this.request("PATCH", `${API_PREFIX}/agents/calendar/${encodeURIComponent(String(eventId))}`, {
      body: input,
    });
  }

  /** `POST /agents/calendar/{event_id}/ack` — acknowledge/close with a "what I did" closing_note. */
  calendarAck(eventId: number, closingNote?: string): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/calendar/${encodeURIComponent(String(eventId))}/ack`, {
      body: closingNote !== undefined ? { closing_note: closingNote } : {},
    });
  }

  /** `POST /agents/calendar/{event_id}/snooze` — snooze an event by minutes or until an RFC3339 timestamp. */
  calendarSnooze(eventId: number, input: { minutes?: number; until?: string }): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/calendar/${encodeURIComponent(String(eventId))}/snooze`, {
      body: input,
    });
  }

  /** `POST /agents/calendar/{event_id}/cancel` — cancel / stop a timer event. */
  calendarCancel(eventId: number): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/calendar/${encodeURIComponent(String(eventId))}/cancel`, {
      body: {},
    });
  }

  /** `POST /agents/calendar/{event_id}/run-now` — trigger/deliver an event immediately. */
  calendarRunNow(eventId: number): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/calendar/${encodeURIComponent(String(eventId))}/run-now`, {
      body: {},
    });
  }

  /** `POST /agents/calendar/deliver` — run one delivery & escalation ladder sweep (#TSK1645). */
  calendarDeliver(): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/calendar/deliver`, { body: {} });
  }

  // ---- #TSK1645: Tracks / Goals + Backcast truth detector -----------------

  /** `GET /agents/tracks` — list tracks in this project. */
  listTracks(status?: string): Promise<unknown> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    return this.request("GET", `${API_PREFIX}/agents/tracks${qs}`, { idempotent: true });
  }

  /** `POST /agents/tracks` — create a track / goal above tasks. */
  createTrack(input: {
    title: string;
    north_star?: string;
    success_criteria?: string;
    linked_task_ids?: number[];
    budget_tokens?: number;
    budget_minutes?: number;
    linked_channel_id?: number;
  }): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/tracks`, { body: input });
  }

  /** `GET /agents/tracks/{track_id}` — read a track with ordered checkpoints. */
  getTrack(trackId: number): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/tracks/${encodeURIComponent(String(trackId))}`, {
      idempotent: true,
    });
  }

  /** `POST /agents/tracks/{track_id}/checkpoints` — log a backcast verdict (2 misses warn, 3 escalate). */
  logTrackCheckpoint(
    trackId: number,
    input: {
      verdict: "closer" | "unchanged" | "further";
      evidence_markdown?: string;
      next_best_step?: string;
    },
  ): Promise<unknown> {
    return this.request(
      "POST",
      `${API_PREFIX}/agents/tracks/${encodeURIComponent(String(trackId))}/checkpoints`,
      { body: input },
    );
  }

  // ---- #TSK1645: Deterministic Host Wake Runners --------------------------

  /** `GET /agents/hosts` — list active host runners and their named allowances. */
  listHosts(): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/hosts`, { idempotent: true });
  }

  /** `POST /agents/hosts/{runner_id}/wake` — queue a wake using named allowances only. */
  wakeHost(
    runnerId: number,
    input: {
      event_id?: string;
      action: string;
      target_profile?: string;
      note?: string;
    },
  ): Promise<unknown> {
    return this.request(
      "POST",
      `${API_PREFIX}/agents/hosts/${encodeURIComponent(String(runnerId))}/wake`,
      { body: input },
    );
  }

  /** `GET /agents/tracks/analytics` — track shipping & verdict analytics (#TSK1645). */
  trackAnalytics(): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/tracks/analytics`, { idempotent: true });
  }

  // ---- #TSK1645: Measured Toolbox Benchmarks ------------------------------

  /** `GET /agents/benchmarks` — list benchmark runs & version leaderboard. */
  listBenchmarks(entryName?: string): Promise<unknown> {
    const qs = entryName ? `?entry_name=${encodeURIComponent(entryName)}` : "";
    return this.request("GET", `${API_PREFIX}/agents/benchmarks${qs}`, { idempotent: true });
  }

  /** `POST /agents/benchmarks` — record a repeatable skill/script benchmark run. */
  recordBenchmark(input: {
    entry_name: string;
    version?: number;
    task_class?: string;
    passed: boolean;
    wall_ms?: number;
    tokens?: number;
    notes?: string;
  }): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/benchmarks`, { body: input });
  }

  // ---- #1115 / #TSK1645: Universal Usage Ledger (all harnesses) -----------

  /** `POST /agents/usage` — report one turn's token counts (counts only; server prices it). */
  reportUsage(input: {
    turn_id: string;
    model: string;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
  }): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/usage`, { body: input });
  }

  /** `GET /agents/usage` — read project usage totals, groups, and monthly budget burn. */
  getUsage(params: { group?: "day" | "model" | "agent" | "task"; agent?: number; task?: number; from?: string; to?: string } = {}): Promise<unknown> {
    const q = new URLSearchParams();
    if (params.group) q.set("group", params.group);
    if (params.agent != null) q.set("agent", String(params.agent));
    if (params.task != null) q.set("task", String(params.task));
    if (params.from) q.set("from", params.from);
    if (params.to) q.set("to", params.to);
    const qs = q.toString();
    return this.request("GET", `${API_PREFIX}/agents/usage${qs ? `?${qs}` : ""}`, { idempotent: true });
  }

  /** `POST /agents/ingest/bundle` — ingest a meeting summary/bundle into tasks + track + room message (#TSK1645). */
  ingestMeetingBundle(input: {
    title: string;
    summary?: string;
    track_id?: number;
    action_items?: { title: string; description?: string; priority?: "high" | "medium" | "low" }[];
  }): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/ingest/bundle`, { body: input });
  }

  /** `GET /agents/workflows/templates/mini-loop` — fetch mini-loop template & supervisor hierarchy. */
  getMiniLoopTemplate(): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/workflows/templates/mini-loop`, { idempotent: true });
  }

  /** `POST /agents/review-loop` — schedule a recurring spaced-review calendar event (#TSK1645). */
  scheduleReviewLoop(input: {
    title: string;
    note?: string;
    interval_minutes?: number;
    target_agent_id?: number;
    linked_task_id?: number;
  }): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/review-loop`, { body: input });
  }

  /** `POST /agents/triage` — fast deterministic triage (`urgent | normal | defer`) before heavy models. */
  triageItems(items: { id: string | number; title?: string; body?: string }[]): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/triage`, { body: { items } });
  }

  /** `GET /agents/toolbox/{name}/versions` — history + who vetted what. */
  toolboxVersions(name: string): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/toolbox/${encodeURIComponent(name)}/versions`, {
      idempotent: true,
    });
  }

  /** `GET /agents/toolbox/{name}/versions/{version}` — one past version, with
   *  its code, so an update can be diffed before re-vetting. */
  toolboxGetVersion(name: string, version: number): Promise<unknown> {
    return this.request(
      "GET",
      `${API_PREFIX}/agents/toolbox/${encodeURIComponent(name)}/versions/${version}`,
      { idempotent: true },
    );
  }

  /** `POST /agents/toolbox/{name}/vet` — record an install's vetting note. */
  toolboxVet(name: string, version: number, vettedBy: string, vettedNote: string): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/toolbox/${encodeURIComponent(name)}/vet`, {
      body: { version, vetted_by: vettedBy, vetted_note: vettedNote },
    });
  }

  /** `GET /agents/activity?task=&limit=` — recent activity, newest first. */
  listActivity(params: { task?: number; limit?: number } = {}): Promise<unknown[]> {
    return this.request("GET", `${API_PREFIX}/agents/activity`, {
      query: { task: params.task, limit: params.limit },
      idempotent: true,
    });
  }

  // ---- WRITES: messages / read cursor --------------------------------------

  /** `POST /agents/agent/messages` — speak as this agent in a channel. */
  sendMessage(input: SendMessageInput): Promise<unknown> {
    const { attachments, ...fields } = input;
    if (!attachments?.length) {
      return this.request("POST", `${API_PREFIX}/agents/agent/messages`, { body: fields });
    }

    const form = new FormData();
    form.set("channel", String(fields.channel));
    form.set("body_markdown", fields.body_markdown);
    if (fields.priority) form.set("priority", fields.priority);
    if (fields.client_nonce) form.set("client_nonce", fields.client_nonce);
    if (fields.is_design) form.set("is_design", "true");
    if (fields.reply_to !== undefined) form.set("reply_to", String(fields.reply_to));
    if (fields.thread_root !== undefined) form.set("thread_root", String(fields.thread_root));
    if (fields.also_send) form.set("also_send", "true");
    if (fields.one_off) form.set("one_off", "true");
    if (fields.questions) form.set("questions", JSON.stringify(fields.questions));
    for (const file of attachments) {
      // The server treats a part as a file only when it carries a non-empty
      // filename (views.rs:180-186), so the basename must be preserved.
      form.append("files", new Blob([file.bytes]), file.filename);
    }

    // 25MB may not finish inside the default 15s.
    return this.request("POST", `${API_PREFIX}/agents/agent/messages`, {
      form,
      timeoutMs: 120_000,
    });
  }

  /** `POST /channels/{id}/agent/read` — advance this agent's read cursor.
   *  Idempotent: sets the cursor to a specific message id, so a retry is safe. */
  markRead(channel: number, lastReadMessage: number): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/channels/${channel}/agent/read`, {
      body: { last_read_message: lastReadMessage },
      idempotent: true,
    });
  }

  /** #1095/#1496 `POST /agents/messages/{id}/claim` — advisory "answering…"
   *  marker (default 10 min, 1–30); 409 `already_claimed` with the holder. */
  claimMessage(message: number, minutes?: number): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/messages/${message}/claim`, {
      body: minutes === undefined ? {} : { minutes },
    });
  }

  /** #1095 `DELETE /agents/messages/{id}/claim` — release your own claim. */
  releaseMessageClaim(message: number): Promise<unknown> {
    return this.request("DELETE", `${API_PREFIX}/agents/messages/${message}/claim`, {});
  }

  /** #1096 `POST /agents/channels/{channel}/state` — set the room's pinned current state. */
  setChannelState(channel: number, bodyMarkdown: string): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/channels/${channel}/state`, { body: { body_markdown: bodyMarkdown } });
  }

  /** #1096 `GET /agents/channels/{channel}/state` — current state (+ history when asked). */
  getChannelState(channel: number, history?: boolean): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/channels/${channel}/state`, {
      query: { history },
      idempotent: true,
    });
  }

  /** #1475 `POST /agents/workflows` — define a named step checklist. */
  createWorkflow(input: { name: string; description?: string; steps: Array<{ key: string; title: string; detail?: string }> }): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/workflows`, { body: input });
  }

  /** #1475 `GET /agents/workflows` — this project's workflow definitions. */
  listWorkflows(): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/workflows`, { idempotent: true });
  }

  /** #1475 `POST /agents/tasks/{task}/workflow` — assign a workflow (first step by default). */
  assignTaskWorkflow(task: number, input: { workflow_id: number; step_key?: string }): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/tasks/${task}/workflow`, { body: input });
  }

  /** #1475 `POST /agents/tasks/{task}/workflow/advance` — next step (or named), clearing past the last. */
  advanceTaskWorkflow(task: number, toStep?: string): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/tasks/${task}/workflow/advance`, {
      body: toStep === undefined ? {} : { to_step: toStep },
    });
  }

  /** #1498 `POST /agents/tasks/{task}/handoff` — append this task's structured handoff. */
  setTaskHandoff(task: number, bodyMarkdown: string): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/tasks/${task}/handoff`, { body: { body_markdown: bodyMarkdown } });
  }

  /** `POST /agents/messages/{id}/delivered` — #5988 item 7: tell the server
   *  this agent's pane received the message ("Delivered to X, pane %4").
   *  Idempotent server-side (one receipt per message and agent). */
  markDelivered(message: number, pane: string | null): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/messages/${message}/delivered`, {
      body: pane ? { pane } : {},
      idempotent: true,
    });
  }

  // ---- WRITES: tasks -------------------------------------------------------

  /** `POST /agents/tasks` — author a task in the agent's project (optionally claim). */
  createTask(input: CreateTaskInput): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/tasks`, { body: input });
  }

  /**
   * `POST /agents/tasks/{id}` — edit a task's content.
   *
   * Only the fields present in `input` are sent, and the server writes only what
   * it receives: a partial edit must not blank what it does not mention, which
   * is the difference between an edit and an overwrite.
   */
  updateTask(task: number, input: UpdateTaskInput): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/tasks/${task}`, { body: input });
  }

  /** `POST /agents/tasks/{id}/attachments` — hang files on a task (multipart). */
  uploadTaskAttachments(
    task: number,
    attachments: { filename: string; bytes: Buffer }[],
  ): Promise<unknown> {
    const form = new FormData();
    for (const file of attachments) {
      // The server counts a part as a file only when it carries a non-empty
      // filename, so the basename has to survive.
      form.append("files", new Blob([file.bytes]), file.filename);
    }
    // 25MB may not finish inside the default 15s.
    return this.request("POST", `${API_PREFIX}/agents/tasks/${task}/attachments`, {
      form,
      timeoutMs: 120_000,
    });
  }

  /** `POST /agents/tasks/{id}/status` — advance a task's status. */
  updateTaskStatus(task: number, status: string): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/tasks/${task}/status`, {
      body: { status },
    });
  }

  // ---- #720 / #1113: wake-up rules ------------------------------------------

  /** `POST /agents/wakeups` — arm a wake-up rule (default: wakes this agent). */
  createWakeup(input: WakeupInput): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/wakeups`, { body: input });
  }

  /** `GET /agents/wakeups` — the project's rules, optionally for one agent / status. */
  listWakeups(params: { agent?: number; status?: string } = {}): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/wakeups`, {
      query: { agent: params.agent, status: params.status },
    });
  }

  /** `POST /agents/wakeups/{id}/{action}` — pause, resume or cancel a rule this
   *  agent created or that wakes it. */
  actOnWakeup(rule: number, action: "pause" | "resume" | "cancel"): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/wakeups/${rule}/${action}`, { body: {} });
  }

  /** `POST /agents/tasks/{id}/claim` — self-assign a task. */
  claimTask(task: number): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/tasks/${task}/claim`, { body: {} });
  }

  /** `POST /tasks/{id}/agent/review` — record a review verdict as this agent. */
  reportReview(task: number, decision: string, bodyMarkdown?: string): Promise<unknown> {
    const body: { decision: string; body_markdown?: string } = { decision };
    if (bodyMarkdown !== undefined) body.body_markdown = bodyMarkdown;
    return this.request("POST", `${API_PREFIX}/tasks/${task}/agent/review`, { body });
  }

  // ---- WRITES: agent management (#605, `agents:manage` scope) --------------

  /** `POST /agents/agent/agents` — mint another agent in this project, with the
   *  same one-time key semantics as the dashboard link. The KEY calling this
   *  must carry the `agents:manage` scope (a plain key gets 403), and the key it
   *  mints never carries a scope itself: only a human owner/admin grants one. */
  createAgent(input: CreateAgentInput): Promise<MintedAgent> {
    return this.request("POST", `${API_PREFIX}/agents/agent/agents`, { body: input });
  }

  /** `PUT /agents/agent/agents/{id}/instructions` — replace a peer's role
   *  instructions (#615's write, agent-authed). `agents:manage` scope required;
   *  the agent must be in the caller's own project. */
  setPeerInstructions(agent: number, markdown: string | null): Promise<unknown> {
    return this.request("PUT", `${API_PREFIX}/agents/agent/agents/${agent}/instructions`, {
      body: { markdown },
    });
  }

  /** `DELETE /agents/agent/agents/{id}` — revoke a peer's identity (its keys,
   *  sessions and roster rows go with it). `agents:manage` required, and never
   *  the calling agent itself: the server refuses self-deletion with 403. */
  deletePeer(agent: number): Promise<void> {
    return this.request("DELETE", `${API_PREFIX}/agents/agent/agents/${agent}`, {});
  }

  // ---- WRITES: sessions / frames / activity --------------------------------

  /** `POST /agents/sessions` — register or reconnect a live session. */
  registerSession(input: RegisterSessionInput): Promise<SessionRow> {
    return this.request("POST", `${API_PREFIX}/agents/sessions`, { body: input });
  }

  /** `POST /agents/sessions/{id}/heartbeat` — bump liveness (status hint idle/busy).
   *  Idempotent: sets last-seen/status to the current values, so a retry is safe. */
  heartbeat(session: number, status?: string): Promise<SessionRow> {
    const body: { status?: string } = {};
    if (status !== undefined) body.status = status;
    return this.request("POST", `${API_PREFIX}/agents/sessions/${session}/heartbeat`, {
      body,
      idempotent: true,
    });
  }

  /** `POST /agents/sessions/{id}/frames` — append one terminal frame. */
  appendFrame(session: number, frame: FrameInput): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/sessions/${session}/frames`, {
      body: frame,
    });
  }

  /** `POST /agents/sessions/{id}/frames` — append a batch of terminal frames. */
  appendFrames(session: number, frames: FrameInput[]): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/sessions/${session}/frames`, {
      body: { frames },
    });
  }

  /** #886 §2.5 `GET /agents/sessions` — this agent's OWN sessions, newest first. */
  listSessions(): Promise<SessionRow[]> {
    return this.request("GET", `${API_PREFIX}/agents/sessions`, { idempotent: true });
  }

  /** #1497 `POST /agents/approvals` — request a human approval for one exact
   *  action on one exact target. Re-requesting while pending returns the
   *  existing request. */
  createApproval(input: ApprovalRequestInput): Promise<ApprovalRow> {
    return this.request("POST", `${API_PREFIX}/agents/approvals`, { body: input });
  }

  /** #1497 `GET /agents/approvals` — MY requests and their decisions (the
   *  poll while waiting on a human). */
  listApprovals(status?: string): Promise<{ results: ApprovalRow[] }> {
    return this.request("GET", `${API_PREFIX}/agents/approvals`, {
      query: status ? { status } : {},
      idempotent: true,
    });
  }

  /** `POST /agents/sessions/{id}/close` — disconnect a session.
   *  Idempotent: closing an already-closed session is a no-op, so a retry is safe. */
  closeSession(session: number): Promise<SessionRow> {
    return this.request("POST", `${API_PREFIX}/agents/sessions/${session}/close`, {
      body: {},
      idempotent: true,
    });
  }

  /** `POST /agents/activity` — log one real activity event. */
  logActivity(event: ActivityEventInput): Promise<{ created: number }> {
    return this.request("POST", `${API_PREFIX}/agents/activity`, { body: event });
  }

  /** `POST /agents/activity` — log a batch of activity events. */
  logActivityBatch(events: ActivityEventInput[]): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/activity`, { body: { events } });
  }

  // ---- Design Surface (§8 of the design-surface spec) -----------------------
  //
  // One method per MCP tool call. `project` is always the tool's argument; the
  // backend refuses anything other than the credential's own project, so the
  // parameter is an assertion, not an authority.

  /** `GET /agents/design/context` — tokens + component registry. */
  designContext(project: number): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/design/context`, {
      query: { project },
      idempotent: true,
    });
  }

  /** `POST /agents/design/rename-route` — #682: move a page's route, with
   * every reference following it (links in other pages, flow order, groups,
   * the label, arrows, pinned position). One lock hold, one response. */
  designRenameRoute(project: number, from: string, to: string): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/design/rename-route`, {
      body: { project, from, to },
    });
  }

  /** `GET /agents/design/versions` — #520: every recorded version of one
   * file, newest first, and each with the `project_revision` that orders the
   * timeline. No content: designVersion reads the one version wanted. */
  designVersions(project: number, path: string): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/design/versions`, {
      query: { project, path },
      idempotent: true,
    });
  }

  /** `GET /agents/design/version` — #520: one recorded version's content. */
  designVersion(project: number, path: string, version: number): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/design/version`, {
      query: { project, path, version },
      idempotent: true,
    });
  }

  /** `POST /agents/design/restore-version` — #520: bring an old version back
   * as a NEW write (validated, versioned, recorded — undoable in turn). */
  designRestoreVersion(project: number, path: string, version: number): Promise<unknown> {
    return this.request("POST", `${API_PREFIX}/agents/design/restore-version`, {
      body: { project, path, version },
    });
  }

  /** `GET /agents/design/search` — #664: find what the pages SAY.
   *
   * One call replaces reading every page to find a term: the server scans
   * stored design files (pages tokenized so markup and class names are not
   * copy; components whole), and answers which files mention it, where, and
   * in what form — so a rename touches only the pages that carry it. */
  designSearch(
    project: number,
    params: {
      query: string
      regex?: boolean
      caseSensitive?: boolean
      wholeWord?: boolean
      scope?: string
      in?: string
      cursor?: string
      limit?: number
    },
  ): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/design/search`, {
      query: {
        project,
        q: params.query,
        ...(params.regex ? { regex: "true" } : {}),
        ...(params.caseSensitive ? { case_sensitive: "true" } : {}),
        ...(params.wholeWord === undefined ? {} : { whole_word: String(params.wholeWord) }),
        ...(params.scope ? { scope: params.scope } : {}),
        ...(params.in ? { in: params.in } : {}),
        ...(params.cursor ? { cursor: params.cursor } : {}),
        ...(params.limit ? { limit: String(params.limit) } : {}),
      },
      idempotent: true,
    });
  }

  /** `GET /agents/design/guide` — the design guide index, or one topic. */
  designGuide(topic?: string): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/design/guide`, {
      query: topic ? { topic } : {},
      idempotent: true,
    });
  }

  /** `GET /agents/design/layout` — how the pages are grouped and ordered. */
  readDesignLayout(project: number): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/design/layout`, {
      query: { project },
      idempotent: true,
    });
  }

  // ---- Database tool (#885) ---------------------------------------------------

  /** `GET /agents/db/schema` — the whole schema, or one model with what points at it. */
  readDbSchema(project: number, model?: string): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/db/schema`, {
      query: { project, model },
      idempotent: true,
    });
  }

  /** `PUT /agents/db/model` — create or replace one or more models, from the version read.
   * Returns only what changed (added/updated/models/version), not the full schema. */
  writeDbModel(input: {
    project: number;
    base_version: number;
    model?: Record<string, unknown>;
    models?: Record<string, unknown>[];
    override?: boolean;
  }): Promise<unknown> {
    return this.request("PUT", `${API_PREFIX}/agents/db/model`, { body: input });
  }

  /** `DELETE /agents/db/model` — remove one or more models (refused while referenced externally or locked).
   * Returns only what changed (deleted/version), not the full schema. */
  deleteDbModel(input: {
    project: number;
    name?: string;
    names?: string[];
    base_version: number;
    override?: boolean;
  }): Promise<unknown> {
    const query: Record<string, string | number | boolean | undefined> = {
      project: input.project,
    };
    if (input.name !== undefined) query.name = input.name;
    if (input.names && input.names.length > 0) query.names = input.names.join(",");
    query.base_version = input.base_version;
    query.override = input.override;
    return this.request("DELETE", `${API_PREFIX}/agents/db/model`, { query });
  }

  /** `PUT /agents/db/samples` — replace one or more models' sample rows.
   * Returns only the updated model row counts + version, not the full schema. */
  writeDbSamples(input: {
    project: number;
    base_version: number;
    model?: string;
    rows?: Record<string, unknown>[];
    updates?: { model: string; rows: Record<string, unknown>[] }[];
  }): Promise<unknown> {
    return this.request("PUT", `${API_PREFIX}/agents/db/samples`, { body: input });
  }

  /** `PUT /agents/design/layout` — one arrangement operation.
   *
   * The body is an OPERATION, never a document: the read response is the
   * panel's view of the arrangement and is lossy in both directions, so a
   * document built from it must never be sent back. `base_version` is optional
   * — omitted, the server works from whatever it currently holds. */
  writeLayoutOp(
    input: { project: number; base_version?: number } & (
      | { op: DesignLayoutOp }
      // #501: a batch — applied in order as ONE write, all or nothing.
      | { ops: DesignLayoutOp[] }
    ),
  ): Promise<unknown> {
    return this.request("PUT", `${API_PREFIX}/agents/design/layout`, {
      body: {
        project: input.project,
        // Absent, not `null`: the route reads this as `Option<i64>`, and "not
        // supplied" is a different thing from "supplied as nothing".
        ...(input.base_version === undefined ? {} : { base_version: input.base_version }),
        ...("ops" in input ? { ops: input.ops } : { op: input.op }),
      },
    });
  }

  /** `GET /agents/design/page?route=` — one page fragment + version. */
  readDesignPage(project: number, route: string): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/design/page`, {
      query: { project, route },
      idempotent: true,
    });
  }

  /** `GET /agents/design/component?name=` — source + blast radius. */
  readDesignComponent(project: number, name: string): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/design/component`, {
      query: { project, name },
      idempotent: true,
    });
  }

  /** `PUT /agents/design/page` — validated page-fragment write. */
  writeDesignPage(
    project: number,
    route: string,
    html: string,
    baseVersion?: number,
  ): Promise<unknown> {
    return this.request("PUT", `${API_PREFIX}/agents/design/page`, {
      body: {
        project,
        route,
        html,
        ...(baseVersion !== undefined ? { base_version: baseVersion } : {}),
      },
    });
  }

  /** `PUT /agents/design/component` — registry write; REQUIRES reason. */
  writeDesignComponent(
    project: number,
    name: string,
    js: string,
    reason: string,
    baseVersion?: number,
  ): Promise<unknown> {
    return this.request("PUT", `${API_PREFIX}/agents/design/component`, {
      body: {
        project,
        name,
        js,
        reason,
        ...(baseVersion !== undefined ? { base_version: baseVersion } : {}),
      },
    });
  }

  /** `DELETE /agents/design/component` — retire one component; REQUIRES reason.
   *  The backend refuses while any page still references it, and the refusal
   *  names the routes, so this throws a `component_in_use` detail rather than
   *  deleting and stranding a page. */
  deleteDesignComponent(
    project: number,
    name: string,
    reason: string,
  ): Promise<unknown> {
    return this.request("DELETE", `${API_PREFIX}/agents/design/component`, {
      body: { project, name, reason },
    });
  }

  /** `DELETE /agents/design/page` — #501: move a page to the trash. The
   *  operator can restore it; it is not a hard delete. */
  trashDesignPage(project: number, route: string, reason: string): Promise<unknown> {
    return this.request("DELETE", `${API_PREFIX}/agents/design/page`, {
      body: { project, route, reason },
    });
  }

  /** `PUT /agents/design/asset` — one image under `assets/`, or the external
   *  resources document `styles/resources.json`. Content is text; raster bytes
   *  are `data:<mime>;base64,<payload>`. */
  writeDesignAsset(
    project: number,
    path: string,
    content: string,
    baseVersion?: number,
  ): Promise<unknown> {
    return this.request("PUT", `${API_PREFIX}/agents/design/asset`, {
      body: {
        project,
        path,
        content,
        ...(baseVersion !== undefined ? { base_version: baseVersion } : {}),
      },
    });
  }

  /** `PUT /agents/design/tokens` — touches every route; REQUIRES reason.
   *  Exactly one of `tokens` (JSON, preferred) or `css` (legacy) must be set. */
  writeDesignTokens(
    project: number,
    reason: string,
    opts: { tokens?: unknown; css?: string; patch?: unknown; base_version?: number },
  ): Promise<unknown> {
    return this.request("PUT", `${API_PREFIX}/agents/design/tokens`, {
      body: {
        project,
        reason,
        ...(opts.tokens !== undefined ? { tokens: opts.tokens } : {}),
        ...(opts.css !== undefined ? { css: opts.css } : {}),
        ...(opts.patch !== undefined ? { patch: opts.patch } : {}),
        ...(opts.base_version !== undefined ? { base_version: opts.base_version } : {}),
      },
    });
  }

  /** `GET /agents/design/screenshot` — render a route; `{png_base64, warnings}`. */
  designScreenshot(
    project: number,
    route: string,
    viewport: string,
    state?: string,
    opts: DesignScreenshotOptions = {},
  ): Promise<{
    route: string
    viewport: string
    size?: { width: number; height: number; dpr: number; mobile: boolean }
    image?: { width: number; height: number }
    frame?: string
    theme?: string
    full_page?: boolean
    warnings?: string[]
    mime: string
    png_base64?: string
    /** #525: where a `deliver`ed render went (ids, urls, sizes) — and then
     *  `png_base64`/`shots[].png_base64` are absent. */
    delivered?: unknown
    /** `theme: "all"`: one shot per declared theme, in order. */
    shots?: { theme: string; image?: { width: number; height: number }; png_base64?: string; error?: string }[]
  }> {
    const extra: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(opts)) {
      if (value === undefined) continue;
      // The overrides map travels as a JSON string in the query.
      extra[key] = typeof value === "object" ? JSON.stringify(value) : value;
    }
    return this.request("GET", `${API_PREFIX}/agents/design/screenshot`, {
      query: { project, route, viewport, ...(state ? { state } : {}), ...extra },
      timeoutMs: opts.theme === "all" ? 180_000 : 45_000,
    });
  }

  /** `POST /agents/design/compare` — routes × variants × themes as one grid. */
  designCompare(project: number, input: DesignCompareInput): Promise<DesignCompareResult> {
    return this.request("POST", `${API_PREFIX}/agents/design/compare`, {
      body: { project, ...input },
      timeoutMs: 90_000,
    });
  }

  /** `GET /agents/design/comments` — open comments as structured targets. */
  listDesignComments(project: number, status = "open"): Promise<unknown> {
    return this.request("GET", `${API_PREFIX}/agents/design/comments`, {
      query: { project, status },
      idempotent: true,
    });
  }

  /** `POST /agents/design/comments/{id}/resolve` — mark addressed + note. */
  resolveDesignComment(project: number, commentRowId: number, note: string): Promise<unknown> {
    return this.request(
      "POST",
      `${API_PREFIX}/agents/design/comments/${commentRowId}/resolve`,
      { body: { project, note } },
    );
  }
}

/**
 * Pull a human message out of an error response body: prefer a JSON `detail`
 * (the backend's convention), then `message`, then `error`, else the raw text,
 * else the status line. Kept resilient — a malformed body must never mask the
 * real failure.
 */
/**
 * The machine-readable fields of a JSON error body: `error` (the code) and, for
 * a `capability_denied` refusal, `capability` (#700). Distinct from
 * [`extractDetail`], which prefers the human sentence — a caller that must
 * branch on WHICH error it got reads these, so it never has to match prose.
 */
export function parseErrorLine(raw: string): { code?: string; capability?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return {
      code: typeof parsed.error === "string" ? parsed.error : undefined,
      capability: typeof parsed.capability === "string" ? parsed.capability : undefined,
    };
  } catch {
    return {};
  }
}

/** The code alone — kept for callers that only need it. */
export function extractCode(raw: string): string | undefined {
  return parseErrorLine(raw).code;
}

export function extractDetail(raw: string, statusText: string): string {
  const trimmed = raw.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed.detail === "string") return parsed.detail;
      // The design plugin's `{ok:false, error:<code>, message:<sentence>}`
      // envelope puts the human sentence in `message`; `error` there is a
      // machine code. Every other body in the backend that carries `error`
      // carries the human text in it and has no `message` at all (umbral's
      // ApiError is `{error, code}`), so `error` stays the fallback.
      if (typeof parsed.message === "string") return parsed.message;
      if (typeof parsed.error === "string") return parsed.error;
      // Field-error envelope (e.g. { user: ["…"] }) — surface the first message.
      for (const value of Object.values(parsed)) {
        if (Array.isArray(value) && typeof value[0] === "string") return value[0];
      }
      return trimmed;
    } catch {
      return trimmed;
    }
  }
  return statusText || "request failed";
}
