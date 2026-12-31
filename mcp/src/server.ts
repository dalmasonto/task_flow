/**
 * The TaskFlow MCP server (stdio transport).
 *
 * Loads `.taskflow.json` once, then registers one tool per meaningful agent
 * operation. Each tool validates its arguments with zod, resolves a profile
 * (per-call `profile` arg > `TASKFLOW_PROFILE` > `default_profile` > `main`),
 * builds a {@link TaskflowClient} for that profile, calls the backend, and
 * returns a concise text/JSON result. Errors are returned as tool errors
 * (`isError: true`) with the backend's detail — never thrown out of the tool.
 */

import { hostname } from "node:os";
import { dirname } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  loadConfigFile,
  findConfigPath,
  resolveProfile,
  resolveProfileOrAsk,
  type ProfileChoice,
  type ResolvedProfile,
  type TaskflowConfig,
} from "./config.js";
import { TaskflowClient, TaskflowApiError, type AgentSummary, type DesignLayoutOp } from "./client.js";
import { renderInstructions, renderScopeNotice } from "./agent-instructions.js";
import { agentsManageFailure, capabilityFailure } from "./agents-manage.js";
import { resolveAttachments } from "./attachments.js";
import { launchAgent } from "./launch.js";
import { getMirrorStatus } from "./mirror.js";
import { downloadAttachment, downloadAttachments } from "./attachment-download.js";
import { collectChannelDump, dumpAttachment, dumpFilename, formatChannelDump, writeChannelDump } from "./channel-dump.js";
import { detectTmuxPane } from "./tmux.js";
import { AGENT_INSTRUCTIONS } from "./instructions.js";
import {
  diffLines,
  installScript,
  installedStatus,
  uninstallScript,
  type InstallableEntry,
} from "./toolbox.js";
import { sessionIdentifier } from "./session-identifier.js";
import { getConnectionStatus } from "./connect.js";
import { isConnectedAs, selectProfile } from "./runtime.js";
import {
  GROUP_DESCRIPTIONS,
  OPTIONAL_GROUPS,
  TOOL_GROUPS,
  cleanGroups,
  groupOf,
  hiddenToolMessage,
  readRememberedGroups,
  startingGroups,
  writeRememberedGroups,
} from "./tool-groups.js";
import { createRequire } from "node:module";

/** The package's own version, for the `initialize` result. */
const PACKAGE_VERSION: string = (() => {
  try {
    return (createRequire(import.meta.url)("../package.json") as { version: string }).version;
  } catch {
    return "0.0.0";
  }
})();
import { readStickyProfile } from "./sessions-store.js";

/**
 * The nudge attached to every check_messages result. A read cursor only advances
 * when the agent says so, so the instruction has to travel WITH the messages —
 * a model that reads them and moves on would be handed the same ones forever.
 */
function markReadReminder(count: number): string {
  return count > 0
    ? "You have unread messages above. When you have acted on them, call mark_read(channel, last_read_message=<highest id you handled>) so they stop being redelivered."
    : "Nothing unread.";
}

/** Wrap a value as a successful text tool result (JSON-pretty for objects). */
function ok(value: unknown): CallToolResult {
  const text =
    typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }] };
}

/** Wrap an error as a tool error result carrying the backend detail.
 *
 * #700: a capability refusal is answered for EVERY tool, not just the agent
 * ones — a denied `design_write_page` should tell the agent which capability it
 * lacks and who can grant it, exactly like a denied `create_agent`.
 */
function fail(err: unknown): CallToolResult {
  if (err instanceof TaskflowApiError) {
    const refusal = capabilityFailure(err);
    if (refusal) return { content: [{ type: "text", text: refusal }], isError: true };
  }
  const message =
    err instanceof TaskflowApiError
      ? err.message
      : err instanceof Error
        ? err.message
        : String(err);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/// #605: the failure of an agent-management call. A bare 403 would read as "not
/// allowed" with no way forward, and the way forward is specific — and DIFFERENT
/// for the two 403s (missing scope vs. self-revoke). See `agentsManageFailure`.
function failAgentsManage(err: unknown): CallToolResult {
  if (err instanceof TaskflowApiError) {
    const message = agentsManageFailure(err);
    if (message) return { content: [{ type: "text", text: message }], isError: true };
  }
  return fail(err);
}

/**
 * The refusal returned instead of guessing an identity.
 *
 * The server cannot prompt a human — MCP has no such primitive — but it can
 * return a machine-readable refusal naming the exact follow-up call that
 * resolves it. This is the typed-error equivalent for a protocol with no
 * interaction primitive.
 */
export function ambiguityRefusal(profiles: ProfileChoice[]): string {
  return JSON.stringify(
    {
      error: "profile_ambiguous",
      profiles,
      hint:
        "This repo defines several agent identities and nothing says which one this terminal is. " +
        "Ask your human which to use (show each display_name; 'recommended' is the file's default " +
        "and 'in_use' means another terminal is already that agent), then call " +
        "select_profile with their choice. Do NOT guess.",
    },
    null,
    2,
  );
}

/**
 * The statuses a LIVE agent can report.
 *
 * The backend hands back a live agent's STORED status — `connected`, `idle` or
 * `busy` (`effective_agent_status` in taskflow-agents' views.rs) — and only
 * rewrites it to `offline` once the liveness window has lapsed. Testing for
 * `connected` alone therefore read an actively-working terminal (which the
 * instructions tell agents to report as `busy`) as FREE, and it self-healed
 * within one heartbeat, making it an intermittent false negative.
 *
 * An allow-list, not `!offline`: `blocked` / `revoked` are administrative
 * states that must not read as live, and neither should a status this build
 * has never heard of.
 */
const LIVE_AGENT_STATUSES = new Set(["connected", "idle", "busy"]);

/** Whether a roster row describes an agent that is live right now. */
export function isLiveAgentStatus(status: string): boolean {
  return LIVE_AGENT_STATUSES.has(status);
}

/**
 * Annotate each choice with whether that agent already has a live session, so
 * the human can see which identity another terminal has taken.
 *
 * `agents` is null when liveness could not be determined; `in_use` is then
 * omitted rather than guessed — a picker with names only is still usable, but a
 * wrong `in_use` would send the human to the wrong terminal.
 */
export function markInUse(
  profiles: ProfileChoice[],
  agents: AgentSummary[] | null,
  agentIdByProfile: Record<string, number>,
): ProfileChoice[] {
  if (!agents) return profiles;
  const live = new Set(agents.filter((a) => isLiveAgentStatus(a.status)).map((a) => a.id));
  return profiles.map((p) => ({ ...p, in_use: live.has(agentIdByProfile[p.name] ?? -1) }));
}

/**
 * The warning returned when a human picks an identity another terminal already
 * holds.
 *
 * Deliberately NOT a refusal. A crashed terminal's session still looks live for
 * the rest of the 90s window, so refusing would lock someone out of their own
 * identity at the worst possible moment. The collision is real but recoverable;
 * being unable to reconnect is neither.
 *
 * Returns undefined when there is nothing to warn about, so the caller can
 * spread it into the result and have the field simply not appear.
 */
export function collisionWarning(
  profileName: string,
  live: AgentSummary | null,
): string | undefined {
  if (!live) return undefined;
  const seen = live.last_seen_at ? ` (last seen ${live.last_seen_at})` : "";
  return (
    `'${profileName}' already has a live session${seen}. Two terminals sharing one ` +
    `identity share one inbox and one read cursor, so messages meant for one will ` +
    `be marked read by the other. Tell your human before you continue.`
  );
}

export interface BuildServerOptions {
  configPath?: string;
  startDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Construct the MCP server with all tools registered. The config is loaded
 * eagerly so a broken `.taskflow.json` fails fast at startup with a clear error.
 */
/// #617: the connect-time toolbox index. Compact by construction — a count,
/// then one `name — description` line per entry, marked with what is installed
/// locally — and NO code, ever (progressive disclosure: code reaches the
/// context only through `toolbox_get`). Returns null when the toolbox cannot be
/// reached, so a missing index degrades whoami instead of failing it.
export interface ToolboxIndex {
  count: number
  entries: {
    name: string
    kind: string
    description: string
    status: string
    version: number
    install_state: string
    installed_version: number | null
    local_edit: boolean
  }[]
}

/// The label a vetting record carries: the agent's own display name, so a
/// teammate reading "vetted by Build 3" knows who to ask.
async function agentLabelFor(client: { whoami: () => Promise<unknown> }): Promise<string> {
  try {
    const identity = (await client.whoami()) as { display_name?: string; agent?: { display_name?: string } };
    return identity?.display_name ?? identity?.agent?.display_name ?? "an agent";
  } catch {
    return "an agent";
  }
}

async function toolboxIndexFor(
  client: { toolboxList: () => Promise<unknown> },
  projectRoot: string,
): Promise<ToolboxIndex | null> {
  try {
    const listed = (await client.toolboxList()) as { entries?: unknown[] };
    const entries = (listed?.entries ?? []) as {
      name: string
      kind: string
      description: string
      status: string
      version: number;
    }[];
    const scripts = entries.filter((entry) => entry.kind === "script");
    const statuses = scripts.length
      ? await installedStatus({
          projectRoot,
          serverScripts: scripts.map((script) => ({ name: script.name, version: script.version })),
        })
      : [];
    const byName = new Map(statuses.map((status) => [status.name, status]));
    return {
      count: entries.length,
      entries: entries.map((entry) => {
        const status = byName.get(entry.name);
        return {
          name: entry.name,
          kind: entry.kind,
          description: entry.description,
          status: entry.status,
          version: entry.version,
          install_state: status?.state ?? "n/a",
          installed_version: status?.installed_version ?? null,
          local_edit: status?.local_edit ?? false,
        };
      }),
    };
  } catch {
    return null;
  }
}

/** The readable half of the index: what an agent reads without calling anything
 *  else. Kept SHORT — entries are one line each, and code never appears. */
function renderToolboxIndex(index: ToolboxIndex | null): string | null {
  if (!index || index.count === 0) return null;
  const lines = [
    `Project toolbox — ${index.count} entr${index.count === 1 ? "y" : "ies"} already saved for this project:`,
  ];
  for (const entry of index.entries.slice(0, 24)) {
    const marker =
      entry.kind === "memory"
        ? "[memory]"
        : entry.install_state === "current"
          ? `[installed v${entry.installed_version}]`
          : entry.install_state === "update-available"
            ? `[installed v${entry.installed_version}, update available: v${entry.version}]`
            : entry.install_state === "locally-edited"
              ? `[installed v${entry.installed_version}, EDITED LOCALLY — save the fix with toolbox_save or reinstall]`
              : "[script, not installed]";
    const status = entry.status !== "approved" ? ` (${entry.status})` : "";
    lines.push(`- ${entry.name} ${marker}${status} — ${entry.description}`);
  }
  if (index.entries.length > 24) {
    lines.push(`…and ${index.entries.length - 24} more: call toolbox_list.`);
  }
  lines.push(
    "Read one with toolbox_get (nothing loads code into your context until you ask). Check the toolbox BEFORE building tooling, and save what works.",
  );
  return lines.join("\n");
}

export function buildServer(options: BuildServerOptions = {}): McpServer {
  const configPath = findConfigPath({
    configPath: options.configPath,
    startDir: options.startDir,
    env: options.env,
  });
  const config: TaskflowConfig = loadConfigFile(configPath);
  const env = options.env ?? process.env;
  // #1085: set once the tool-group wiring at the end of this function runs.
  let onProfileSelected: (profileName: string) => void = () => {};
  let toolGroupsReport: () => unknown = () => undefined;

  // Per-profile registered session id, so `heartbeat` / `capture_terminal`
  // don't need the caller to thread a session id through every call.
  const sessions = new Map<string, number>();

  const server = new McpServer(
    {
      name: "taskflow-mcp",
      // What `initialize` tells every client. It was hardcoded and drifted
      // (it said 2.4.0 on 2.18.x), so it is read from the package itself.
      version: PACKAGE_VERSION,
    },
    // Surfaced in the `initialize` result so the client shows the model how to
    // use these tools on connect — the workflow and conventions the per-tool
    // schemas can't convey (e.g. attach files, don't paste them inline).
    { instructions: AGENT_INSTRUCTIONS },
  );

  const paneOnce = detectTmuxPane().catch(() => null);

  /**
   * The project roster, fetched once for the life of the ambiguity.
   *
   * While a human has not picked, EVERY tool call is refused — and each refusal
   * annotates the choices with liveness, which is a network round-trip against
   * a 15s client timeout. Paying it per call, for as long as the ambiguity
   * lasts, buys nothing: the answer cannot change without someone picking a
   * profile, and picking one clears this cache.
   *
   * A FAILED fetch is not cached (the promise is dropped), so a backend that
   * comes up later still gets asked.
   */
  let roster: Promise<AgentSummary[] | null> | undefined;
  const rosterForAmbiguity = (): Promise<AgentSummary[] | null> => {
    // Liveness is a courtesy, never a blocker: any profile's credential can
    // read the project roster, since all profiles in a file share a project.
    const anyKey = Object.values(config.profiles)[0]?.key;
    if (!anyKey) return Promise.resolve(null);
    return (roster ??= new TaskflowClient({ server: config.server, key: anyKey })
      .listAgents()
      .catch(() => {
        roster = undefined;
        return null;
      }));
  };

  /**
   * Resolve the identity for one tool call. Returns a refusal instead of a
   * client when a human still has to choose.
   */
  const clientFor = async (
    profile?: string,
  ): Promise<
    | { ok: true; resolved: ResolvedProfile; client: TaskflowClient }
    | { ok: false; refusal: CallToolResult }
  > => {
    const pane = await paneOnce;
    const sticky = readStickyProfile({ configPath, pane });
    const resolution = resolveProfileOrAsk(config, { profile, env, configPath, sticky });
    if (resolution.kind === "ambiguous") {
      const agents = await rosterForAmbiguity();
      const byProfile = Object.fromEntries(
        Object.entries(config.profiles).map(([name, p]) => [name, p.agent_id]),
      );
      return {
        ok: false,
        refusal: {
          content: [
            {
              type: "text",
              text: ambiguityRefusal(markInUse(resolution.profiles, agents, byProfile)),
            },
          ],
          isError: true,
        },
      };
    }
    const resolved = resolution.profile;
    return {
      ok: true,
      resolved,
      client: new TaskflowClient({ server: resolved.server, key: resolved.key }),
    };
  };

  /** Ensure a live session exists for a profile; register one if not. */
  const ensureSession = async (
    client: TaskflowClient,
    profile: ResolvedProfile,
  ): Promise<number> => {
    const { profileName } = profile;
    // `connect.ts` registered one at startup; reuse it so this process owns ONE
    // session row rather than racing its own connection — but ONLY when it is
    // this profile's. The connection belongs to one identity; handing its
    // session id to a call made as a different `profile:` sends another agent's
    // session under this credential, and the backend's `load_owned_session`
    // 403s it.
    const connection = getConnectionStatus();
    if (connection.session !== undefined && connection.profile === profileName) {
      return connection.session;
    }
    const existing = sessions.get(profileName);
    if (existing !== undefined) return existing;
    const session = await client.registerSession({
      session_identifier: sessionIdentifier({
        pane: await paneOnce,
        profileName,
        project: profile.project,
        agentId: profile.agentId,
        configPath: profile.configPath,
      }),
      host: hostname(),
      pid: process.pid,
      cwd: process.cwd(),
      transport: "mcp",
    });
    sessions.set(profileName, session.id);
    return session.id;
  };

  const profileArg = {
    // Deliberately NOT `.min(1)` here, unlike `select_profile`: some clients
    // send "" for an omitted optional string, and `resolveProfileOrAsk` already
    // treats an empty value as ABSENT — which falls through to the per-terminal
    // resolution and, when that is ambiguous, to the refusal. There is no
    // silent guess on this path to protect against, only a needless hard error.
    profile: z
      .string()
      .optional()
      .describe(
        "Which agent identity to act as. Normally omit it: the identity is resolved per terminal " +
          "(TASKFLOW_PROFILE, this terminal's remembered pick, or the only profile in the file). " +
          "In a repo with several identities and nothing saying which this terminal is, omitting it " +
          "returns error 'profile_ambiguous' — ask your human, then call select_profile.",
      ),
  };

  // ---- identity / discovery ----

  server.tool(
    "whoami",
    "Confirm which TaskFlow agent identity and project this credential maps to, plus the connection and terminal-mirror state, your role instructions (instructions) and the project's instructions for every agent (project_instructions) — follow them for the session. Connection and heartbeat are automatic — this confirms them, it does not establish them. mirror.state 'off' just means there is no tmux pane to stream; it is not an error.",
    { ...profileArg },
    async ({ profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const identity = await client.whoami();
        // #617: the toolbox index at connect. Progressive disclosure is the
        // whole point: names and one-line descriptions (never code), plus what
        // is already installed locally and what has a newer version — so the
        // agent knows what exists and what it can run WITHOUT loading any of
        // it. A toolbox that is unreachable must not break whoami.
        const toolbox = await toolboxIndexFor(client, dirname(configPath));
        // #TSK1639: today's due_now + next_up calendar agenda (best-effort so
        // an older server or unreachable route never breaks whoami).
        let agenda: unknown;
        try {
          agenda = await client.calendarAgenda();
        } catch {
          agenda = undefined;
        }
        // The mirror's health rides along with identity because a dead mirror
        // is otherwise invisible: it only ever wrote one line to stderr, which
        // nobody reads, so "the dashboard terminal is stale" could only be
        // answered by inspecting /proc and open sockets.
        const result = ok({
          ...(identity as object),
          connection: getConnectionStatus(),
          mirror: getMirrorStatus(),
          ...(toolbox ? { toolbox } : {}),
          ...(agenda ? { agenda } : {}),
          // #1085: what can be switched on, and what it would add.
          tool_groups: toolGroupsReport(),
        });
        // #615/#616: the JSON escapes every newline, so long markdown is
        // unreadable there. Show it again as plain text when there is any —
        // #605's scope notice rides in the same block, because both change what
        // the agent should DO next.
        const readable = [renderInstructions(identity), renderScopeNotice(identity)]
          .filter((part): part is string => !!part)
          .join("\n\n");
        if (readable) result.content.push({ type: "text", text: readable });
        const toolboxText = renderToolboxIndex(toolbox);
        if (toolboxText) result.content.push({ type: "text", text: toolboxText });
        return result;
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "select_profile",
    "Choose which agent identity this terminal is, when the repo defines several. Call this ONLY after asking your human which one to use — never guess. The choice is remembered for this terminal, so you will not be asked again after a reconnect.",
    {
      // `.trim().min(1)`: `chooseProfileName` treats an empty string as ABSENT
      // and falls back to `default_profile ?? "main"`, so `profile: ""` (or,
      // without the trim, whitespace like "   ") would silently select and
      // stickie the default identity — the exact silent guess this tool
      // exists to remove. zod trims before the length check, so the trimmed
      // value is what reaches the handler.
      profile: z
        .string()
        .trim()
        .min(1)
        .describe("The profile name your human chose, e.g. 'main' or 'bear'."),
    },
    async ({ profile }) => {
      try {
        // Throws with the available names if this one is not in the file.
        const resolved = resolveProfile(config, { profile, env, configPath });

        // BEFORE connecting, not after: `selectProfile` registers a session for
        // this very agent, so a lookup afterwards would find OUR OWN row and
        // warn about a collision with ourselves on every single call.
        // #766: if this process is ALREADY that agent (it auto-connected on
        // launch), the live row is our own session, not another terminal.
        const alreadyUs = isConnectedAs(resolved);
        const live = alreadyUs
          ? null
          : await new TaskflowClient({ server: resolved.server, key: resolved.key })
          .listAgents()
          .then(
            (agents) =>
              agents.find((a) => a.id === resolved.agentId && isLiveAgentStatus(a.status)) ?? null,
          )
          .catch(() => null);

        await selectProfile(resolved);
        onProfileSelected(resolved.profileName);
        // The pick is made, so the ambiguity is over: drop the cached roster
        // rather than let a stale one outlive what it was fetched for.
        roster = undefined;

        const warning = collisionWarning(resolved.profileName, live);
        const connection = getConnectionStatus();
        return ok({
          selected: resolved.profileName,
          display_name: resolved.displayName,
          agent_id: resolved.agentId,
          project: resolved.project,
          connection,
          ...(warning ? { warning } : {}),
          // Reports what the connection actually is. `selectProfile` starts the
          // connection without awaiting it — deliberately, since `settled`
          // stays pending for as long as the backend is down — so an
          // unconditional "Connected." asserted a success nothing observed,
          // sitting right beside a `connection.state` of `starting` or a
          // `retrying` that may never end.
          note:
            connection.state === "active"
              ? "Connected. This terminal will use this identity from now on."
              : `Selected; the connection is ${connection.state}${
                  connection.detail ? ` (${connection.detail})` : ""
                }. This terminal will use this identity from now on — call whoami to check the connection.`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "get_task",
    "Read ONE task whole — the flat task row plus its attachments, its COMMENTS (oldest first, newest 200), its relations and its newest HANDOFF (#1498 — read it first when picking a task up), in a single call (#1477). Use it when you pick a task up: what a human added in comments after the task was created rides along here, instead of hunting the activity journal. list_tasks stays the paged board read and deliberately carries no comments.",
    {
      task: z.number().int().describe("Task id."),
      ...profileArg,
    },
    async ({ task, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.getTask(task));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "create_task_relation",
    "Link two tasks (#1129). `task` is the task you are linking from (it must be one of the two ends). Kinds: `blocks` (source blocks target — target is blocked until source is done), `related_to`, `duplicates`, `parent_child`. A `blocks` edge that would close a dependency cycle is refused (400 `cycle`, nothing written); the same link twice is a 409. Both tasks must be in this project.",
    {
      task: z.number().int().describe("The path task — one end of the link."),
      source_task: z.number().int().describe("For `blocks`: the task that blocks. For `parent_child`: the parent (per the dashboard's convention)."),
      target_task: z.number().int().describe("For `blocks`: the task that is blocked. For `parent_child`: the child."),
      kind: z.enum(["blocks", "related_to", "duplicates", "parent_child"]).describe("The link kind."),
      detail_markdown: z.string().max(2000).optional().describe("Optional note on the link."),
      ...profileArg,
    },
    async ({ task, source_task, target_task, kind, detail_markdown, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.createRelation(task, { source_task, target_task, kind, detail_markdown }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "search",
    "Search tasks (and optionally messages) by a LIST of keywords in ONE call (#1057) — matching is case-insensitive substring over title+description+notes (tasks) or message body (messages arranged by server visibility: public/rostered rooms, never a DM you are not on). `match: \"any\"` (default) returns rows hitting at least one keyword; `\"all\"` requires every keyword somewhere in the row. Hits are minimal (id, title/status or channel/sender, matched_keywords, a bounded snippet) — fetch full rows with get_task/check_messages. Default corpus is tasks only; pass `in: [\"tasks\", \"messages\"]` to search both. Keywords are single terms (no commas inside a term).",
    {
      keywords: z.array(z.string().min(1).max(200)).min(1).max(20).describe("1-20 search terms."),
      in: z.array(z.enum(["tasks", "messages"])).optional().describe("Corpora to search (default: tasks only). Messages are limited to channels you may see."),
      match: z.enum(["any", "all"]).optional().describe("any (default): at least one keyword must hit. all: every keyword must hit somewhere in the row."),
      limit: z.number().int().positive().max(100).optional().describe("Hits per corpus (default 25, max 100)."),
      offset: z.number().int().nonnegative().optional().describe("Rows to skip per corpus (default 0)."),
      ...profileArg,
    },
    async ({ keywords, in: corpora, match, limit, offset, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.search({ keywords, corpora, match, limit, offset }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "list_tasks",
    "List tasks in the agent's project, ONE PAGE at a time (default 50, max 200). Optional filters: status (e.g. not_started, in_progress, partial_done, done), assigned='me' for tasks this agent has claimed, and ready=true for only-work-that-can-start-now (not_started, unassigned or yours, and every blocking task done — #1129; overrides status/assigned). Page through the board with offset (offset=50 gets the next 50); a full page means there is likely more. Advanced (#1031): passing cursor, q, fields, counts_by or order switches to the unified query endpoint — cursor paging (next_cursor/has_more in the result), q text search over title+description+notes, fields to project only the columns you need, counts_by='status' for per-column totals over the filtered set, order by updated/created/priority/due (prefix - for descending).",
    {
      status: z.string().optional().describe("Filter by task status string (or comma-separated list on the query path)."),
      assigned: z.string().optional().describe("'me' to show only tasks claimed by this agent."),
      ready: z
        .boolean()
        .optional()
        .describe("true: only ready-to-start tasks (not_started, unassigned or assigned to you, all blockers done)."),
      limit: z.number().int().positive().max(200).optional().describe("Page size (default 50, max 200)."),
      offset: z.number().int().nonnegative().optional().describe("Rows to skip (default 0). Page with offset=limit, then offset=2*limit, ..."),
      cursor: z.string().optional().describe("Query path: opaque cursor from a previous response's next_cursor."),
      q: z.string().optional().describe("Query path: case-insensitive text search over title, description and notes."),
      fields: z.array(z.string()).optional().describe("Query path: only these response fields (e.g. [\"id\",\"title\",\"status\"])."),
      counts_by: z.enum(["status"]).optional().describe("Query path: 'status' adds per-column totals over the filtered set."),
      order: z.string().optional().describe("Query path: sort_order (default), updated, created, priority or due; prefix - for descending."),
      ...profileArg,
    },
    async ({ status, assigned, ready, limit, offset, cursor, q, fields, counts_by, order, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const useQuery = cursor !== undefined || q !== undefined || fields?.length || counts_by !== undefined || order !== undefined;
        if (useQuery) {
          return ok(await client.taskQuery({ cursor, limit, order, status, assignee: assigned, q, fields, counts_by }));
        }
        return ok(await client.listTasks({ status, assigned, ready, limit, offset }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "list_channels",
    "List the chat rooms this agent can see: the public project room, rooms it is a member of, and rooms where a message is addressed to it (`member: false`; only those messages are readable until you reply, which joins the room).",
    { ...profileArg },
    async ({ profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.listChannels());
      } catch (err) {
        return fail(err);
      }
    },
  );

  // #1478: agents open rooms themselves. The room is an ordinary project room:
  // every person on the project can read it and step in, and only its member
  // agents (or an agent addressed there) see it.
  const roomMember = z.object({
    kind: z.enum(["agent", "user"]).describe("\"agent\" (an id from list_agents) or \"user\" (a person on the project)."),
    id: z.number().int().describe("The agent's or person's id."),
  });
  server.tool(
    "create_room",
    "Open a chat room for a piece of work and bring in other agents or people (e.g. two agents coordinating feature X). " +
      "Every person on the project can see the room and join in; only its members among agents see it. " +
      "Calling again with the same title returns your existing room (adding any new members). Post in it with send_message.",
    {
      ...profileArg,
      title: z.string().min(1).max(80).describe("Short room name, e.g. \"Feature X: payments\"."),
      topic: z.string().max(280).optional().describe("What the room is for."),
      members: z.array(roomMember).max(50).optional().describe("Who to seat besides you."),
    },
    async ({ profile, title, topic, members }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.createRoom({ title, topic, members }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "add_room_member",
    "Add an agent or a person to a room you are a member of (not DMs or private groups; people manage those).",
    { ...profileArg, channel: z.number().int().describe("The room id."), member: roomMember },
    async ({ profile, channel, member }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.addRoomMember(channel, member));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "send_dm",
    "Send a DIRECT message to one person or agent in this project — no pre-existing channel needed (#721). The server find-or-creates the one DM thread for you and them (repeated DMs, either direction, reuse it), then posts like send_message: an agent recipient gets it in their pane, a person sees it unread in the dashboard. Recipient ids: agents from list_agents, people from a mention chip's user:ID in a delivered notice. Cross-project recipients are rejected. Needs the chat:send capability, like posting anywhere.",
    {
      ...profileArg,
      recipient: roomMember.describe("Who to DM: { kind: \"agent\" | \"user\", id }."),
      body: z.string().min(1).describe("Message body (markdown)."),
      priority: z.enum(["normal", "important", "urgent"]).optional().describe("Message priority (default: normal)."),
      files: z.array(z.string()).optional().describe("Paths to attach, relative to the project root (or absolute, inside it). Max 25MB each."),
    },
    async ({ profile, recipient, body, priority, files }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const attachments = files?.length ? await resolveAttachments(files, dirname(configPath)) : undefined;
        const dm = await client.openDirect(recipient);
        const channel = dm.id;
        const sent = await client.sendMessage({ channel, body_markdown: body, priority, attachments });
        return ok({ channel, recipient, sent });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "list_agents",
    "List the other agents in this project so you know who to address.",
    { ...profileArg },
    async ({ profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.listAgents());
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- agent management (#605) ---------------------------------------------
  // These three need `agents:manage` on YOUR key. Without it the server answers
  // 403 and the human must mint a scoped key from the dashboard's Connect-agents
  // page — so the error text says exactly that instead of leaving a bare 403.

  server.tool(
    "create_agent",
    "Mint another agent in this project and return its key ONCE — use it to set up a worker without asking your human to link it. Requires the agents:manage scope on YOUR OWN key; the key you mint never carries a scope (only a human owner/admin can grant one).",
    {
      display_name: z.string().min(1).describe("How the new agent appears in chat, on tasks and in activity."),
      agent_profile: z
        .string()
        .min(1)
        .describe("Its profile name inside .taskflow.json (lowercase letters, digits, - or _; e.g. reviewer)."),
      instructions_markdown: z
        .string()
        .optional()
        .describe("Its role instructions, applied at creation. It reads them through whoami."),
      project_root: z.string().optional().describe("The repo the new agent will run in (absolute path)."),
      runtime: z.string().optional().describe("Its runtime, e.g. claude-code."),
      version: z.string().optional().describe("Its runtime version."),
      ...profileArg,
    },
    async ({ display_name, agent_profile, instructions_markdown, project_root, runtime, version, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const minted = await client.createAgent({
          display_name,
          profile: agent_profile,
          ...(instructions_markdown !== undefined ? { instructions_markdown } : {}),
          ...(project_root !== undefined ? { project_root } : {}),
          ...(runtime !== undefined ? { runtime } : {}),
          ...(version !== undefined ? { version } : {}),
        });
        return ok({
          ...minted,
          next:
            "The key is shown once — save it in the new agent's .taskflow.json now. It is an ordinary key: it cannot mint agents.",
        });
      } catch (err) {
        return failAgentsManage(err);
      }
    },
  );

  server.tool(
    "launch_agent",
    "Start an agent in tmux and bring it online (#932) — the calling agent never sees its key. With an existing `agent_profile` (already in .taskflow.json) it runs that profile's saved start command; with a new profile it mints the agent server-side (your key needs `agents:manage`), writes the profile into .taskflow.json itself, saves `start_command` if you pass one, then starts it detached in tmux. The result carries only the identifier and display name — never the key. Without a saved start command (or without tmux) the agent is still minted/configured and the result says `started: false` with the reason; `taskflow start <profile>` finishes the job in a terminal.",
    {
      agent_profile: z
        .string()
        .optional()
        .describe("Profile name in .taskflow.json: an existing one to reuse, or a new one (lowercase letters, digits, - or _)."),
      display_name: z.string().min(1).optional().describe("For a NEW agent: how it appears in chat, tasks and activity."),
      provider: z.string().optional().describe("For a NEW agent: its runtime, e.g. claude-code or codex (stored as the agent's runtime)."),
      instructions_markdown: z.string().optional().describe("For a NEW agent: role instructions applied at creation."),
      start_command: z
        .string()
        .max(2000)
        .optional()
        .describe("For a NEW agent: the saved start command `taskflow start` will run, e.g. \"claude --dangerously-skip-permissions\"."),
      ...profileArg,
    },
    async ({ agent_profile, display_name, provider, instructions_markdown, start_command, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const result = await launchAgent(
          { profile: agent_profile, display_name, provider, instructions_markdown, start_command },
          { configPath, mintAgent: (input) => client.createAgent(input) },
        );
        return ok(result);
      } catch (err) {
        return failAgentsManage(err);
      }
    },
  );

  server.tool(
    "set_agent_instructions",
    "Replace another agent's role instructions in this project (it picks them up on its next whoami, no new key, no restart). Requires the agents:manage scope on your key. Pass null to clear them.",
    {
      agent: z.number().int().describe("The agent's id (from list_agents)."),
      markdown: z.string().nullable().describe("The markdown role instructions, or null to clear them."),
      ...profileArg,
    },
    async ({ agent, markdown, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.setPeerInstructions(agent, markdown));
      } catch (err) {
        return failAgentsManage(err);
      }
    },
  );

  server.tool(
    "delete_agent",
    "Revoke another agent in this project: its keys, sessions and rosters go with it, so its key stops working at once; what it said (messages, reviews, task authorship) stays under its name. Requires the agents:manage scope, and an agent can never delete itself — ask your human for that.",
    {
      agent: z.number().int().describe("The agent's id (from list_agents)."),
      ...profileArg,
    },
    async ({ agent, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        await client.deletePeer(agent);
        return ok({ deleted: agent });
      } catch (err) {
        return failAgentsManage(err);
      }
    },
  );

  // ---- tasks ----

  server.tool(
    "create_task",
    "Create a task in the agent's project. Optionally self-claim it. Returns the created task.",
    {
      title: z.string().min(1).describe("Short task title."),
      description: z.string().optional().describe("Markdown description."),
      priority: z
        .enum(["low", "normal", "high", "critical"])
        .optional()
        .describe("Task priority (default: normal)."),
      notes: z.string().optional().describe("Markdown notes."),
      claim: z.boolean().optional().describe("If true, assign the new task to this agent."),
      repo: z
        .string()
        .optional()
        .describe(
          "Which of the project's linked GitHub repos this task belongs to (owner/name). Omit for the project's default. Publish uses this repo, and an issue number is only meaningful with it.",
        ),
      branch: z.string().optional().describe("Git branch this task's work lives on (#1128; validated against the project's linked repos)."),
      pr_number: z.number().int().positive().optional().describe("Pull request number for this task's branch (#1128)."),
      files: z
        .array(z.string())
        .optional()
        .describe(
          "Paths to attach to the new task, relative to the project root (or absolute, inside it). Max 25MB each.",
        ),
      ...profileArg,
    },
    async ({ title, description, notes, priority, claim, files, repo, branch, pr_number, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const task = (await client.createTask({
          title,
          description_markdown: description,
          notes_markdown: notes,
          priority,
          claim,
          repo,
          branch,
          pr_number,
        })) as { id?: number };

        if (!files?.length) return ok(task);

        // Attachments can only be hung on a task that exists, so this is a
        // second call. If it fails the task is ALREADY created — reporting a
        // plain error would send the caller off to create a duplicate, so say
        // what happened and hand back the id it can retry against.
        // A malformed create response must not become a confusing 404 from
        // `/agents/tasks/undefined/attachments`.
        if (typeof task.id !== "number") {
          return ok({
            ...task,
            attachments: [],
            warning:
              "The task was created but the server did not return its id, so the files could not be attached. Find the task and attach them to it.",
          });
        }

        try {
          const attachments = await resolveAttachments(files, dirname(configPath));
          const uploaded = (await client.uploadTaskAttachments(task.id, attachments)) as {
            attachments?: unknown[];
          };
          return ok({ ...task, attachments: uploaded?.attachments ?? [] });
        } catch (err) {
          return ok({
            ...task,
            attachments: [],
            warning: `The task was created (id ${task.id}) but attaching files failed: ${
              err instanceof Error ? err.message : String(err)
            }. Do NOT create the task again — retry the upload against this id.`,
          });
        }
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "update_task",
    "Edit a task's content in the agent's project: title, description, notes, priority, and/or attach files. Only the fields you pass are changed — anything you omit is left as it is. Use update_task_status to move a task's status, and claim_task to assign it. Returns the updated task.",
    {
      task: z.number().int().describe("Task id."),
      title: z.string().min(1).optional().describe("New title."),
      description: z.string().optional().describe("New markdown description (replaces)."),
      notes: z.string().optional().describe("New markdown notes (replaces)."),
      priority: z
        .enum(["low", "normal", "high", "critical"])
        .optional()
        .describe("New task priority."),
      files: z
        .array(z.string())
        .optional()
        .describe(
          "Paths to attach to this task, relative to the project root (or absolute, inside it). Max 25MB each. Attaching is additive — it never removes existing attachments.",
        ),
      repo: z
        .string()
        .nullable()
        .optional()
        .describe(
          "Move the task to one of the project's linked GitHub repos (owner/name), or pass null to put it back on the project default. Omit to leave it as it is.",
        ),
      branch: z.string().nullable().optional().describe("Branch this task's work lives on (#1128), or null to clear."),
      pr_number: z.number().int().positive().nullable().optional().describe("Pull request number (#1128), or null to clear."),
      ...profileArg,
    },
    async ({ task, title, description, notes, priority, files, repo, branch, pr_number, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;

        // Nothing to do is a caller mistake worth naming: a no-op that returns
        // the task unchanged reads as success and hides the missing argument.
        const hasFields =
          title !== undefined ||
          description !== undefined ||
          notes !== undefined ||
          priority !== undefined ||
          repo !== undefined ||
          branch !== undefined ||
          pr_number !== undefined;
        if (!hasFields && !files?.length) {
          return fail(
            new Error(
              "Nothing to update: pass at least one of title, description, notes, priority, repo, branch, pr_number or files.",
            ),
          );
        }

        let updated: unknown = undefined;
        if (hasFields) {
          updated = await client.updateTask(task, {
            title,
            description_markdown: description,
            notes_markdown: notes,
            priority,
            repo,
            branch,
            pr_number,
          });
        }

        if (!files?.length) return ok(updated);

        const base = typeof updated === "object" && updated !== null ? updated : { id: task };

        // Same shape as `create_task`: the FIELDS are already written by the
        // time an upload can fail, so reporting a bare error would tell the
        // caller their edit did not land and invite them to send it again.
        // `uploadTaskAttachments` carries no client_nonce, so a blind retry
        // duplicates the attachments.
        try {
          const attachments = await resolveAttachments(files, dirname(configPath));
          const uploaded = (await client.uploadTaskAttachments(task, attachments)) as {
            attachments?: unknown[];
          };
          return ok({ ...base, attachments: uploaded?.attachments ?? [] });
        } catch (err) {
          return ok({
            ...base,
            attachments: [],
            warning: `${
              hasFields ? "The edit was applied" : "Nothing was changed"
            } but attaching files failed: ${
              err instanceof Error ? err.message : String(err)
            }. Do NOT re-send the fields — retry only the upload.`,
          });
        }
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "update_task_status",
    "Advance a task's status (e.g. to partial_done to request review, or in_progress). Returns the updated task.",
    {
      task: z.number().int().describe("Task id."),
      // An enum, not a free string: the backend rejects anything outside this set
      // with a 422 the agent only discovers at call time. Plausible-sounding
      // guesses ("in_review", "todo") are exactly what a model reaches for, so
      // the valid set belongs in the schema where it can't be guessed wrong.
      status: z
        .enum([
          "not_started",
          "in_progress",
          "paused",
          "blocked",
          "partial_done",
          "done",
          "archived",
        ])
        .describe("New status. Use partial_done to request review."),
      ...profileArg,
    },
    async ({ task, status, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.updateTaskStatus(task, status));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "claim_task",
    "Self-assign a task in this agent's project. Returns the updated task. A claim is exclusive: if another agent already holds the task you get a 409 `already_claimed` naming the `holder`. The holder may be another agent or a person. Then do NOT work on it: pick another task, or ask the holder or a human to reassign it. A claim is held while its agent is alive: if the holder goes silent (no heartbeat) for longer than the lease (30 minutes by default), TaskFlow releases it and tells the holder. If you get such a release notice, check the task before resuming: claim it again first. Claiming a task you already hold is a harmless no-op. The returned task carries a `warnings` list (#1129): claiming a task whose blocking tasks are not done still succeeds (it is a soft rule — a human may know better) but warns, e.g. `blocked_by #TSK12 (in_progress)` — weigh that before starting.",
    { task: z.number().int().describe("Task id."), ...profileArg },
    async ({ task, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.claimTask(task));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // #720 / #1113: wake-ups. The server holds the rule, fires it once (a
  // compare-and-set) and delivers a chat notice, which reaches this pane
  // through the normal queue and prompt gate — so a wake-up can never type
  // into a permission prompt the way a raw terminal input could.
  server.tool(
    "create_wakeup",
    "Ask TaskFlow to wake you (or another agent) later instead of polling or blocking. Use it after starting something long — a deploy, CI, a build, a render — or when you are waiting on a person: set the rule, then carry on with other work or stop. When it fires, a notice from \"TaskFlow wake-up\" carrying your `note` arrives in your terminal like any message. Triggers: `after_time` (needs `in_minutes` 1-10080, or `fire_at` ISO time within 7 days); `task_unblocked` (`task` must be blocked now: fires when it leaves blocked or its open decision is ruled); `reply_to_message` (`message`: fires on the first reply to it); `message_in_room` (`channel`, optionally `mentions_only`). Delivery: `pane` (default, a private Wake-ups DM, so it reaches only the woken agent), `room` (posts in `deliver_channel`), or `both`. Another agent's pane is off-limits: for someone else use `deliver: room`. Max 20 armed rules per agent; a rule fires exactly once. If you are offline when it fires it is held as `missed` and arrives when your next session starts. Write the note as an instruction to your future self, e.g. \"check deploy run 812; if green, mark #TSK720 done\". Returns the rule (keep its `id` to cancel it).",
    {
      trigger: z.enum(["after_time", "task_unblocked", "reply_to_message", "message_in_room"]).describe("What fires the rule."),
      note: z.string().trim().min(1).max(1000).describe("What to do when woken (1-1000 chars). It is the notice's text."),
      in_minutes: z.number().int().min(1).max(10080).optional().describe("after_time: minutes from now."),
      fire_at: z.string().optional().describe("after_time: an absolute ISO-8601 time instead of in_minutes."),
      task: z.number().int().optional().describe("task_unblocked: the blocked task to watch."),
      message: z.number().int().optional().describe("reply_to_message: the message whose first reply fires it."),
      channel: z.number().int().optional().describe("message_in_room: the room to watch."),
      mentions_only: z.boolean().optional().describe("message_in_room: fire only on a message that mentions the woken agent."),
      deliver: z.enum(["pane", "room", "both"]).optional().describe("Where the notice goes (default pane)."),
      deliver_channel: z.number().int().optional().describe("room/both: the channel to post the notice in."),
      agent: z.number().int().optional().describe("Wake another agent instead of yourself (then deliver must be room)."),
      ...profileArg,
    },
    async ({ profile, ...input }) => {
      try {
        if (input.trigger === "after_time" && input.in_minutes == null && !input.fire_at) {
          return fail(new Error("after_time needs in_minutes or fire_at."));
        }
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.createWakeup(input));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "list_wakeups",
    "List wake-up rules in this project: by default the ones that wake YOU, newest first. Filter by status (armed, fired, missed, paused, cancelled). Pass all=true to see every agent's rules.",
    {
      status: z.enum(["armed", "fired", "missed", "paused", "cancelled"]).optional().describe("Only rules in this state."),
      all: z.boolean().optional().describe("Every agent's rules, not only yours."),
      ...profileArg,
    },
    async ({ status, all, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const agent = all ? undefined : picked.resolved.agentId;
        return ok(await picked.client.listWakeups({ agent, status }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "update_wakeup",
    "Pause, resume or cancel a wake-up rule you created or that wakes you. Cancel one as soon as you no longer need it (the job finished early, you got your answer another way) so it doesn't wake you for nothing. A fired rule is finished and cannot change (409 invalid_transition).",
    {
      id: z.number().int().describe("The rule id (from create_wakeup or list_wakeups)."),
      action: z.enum(["pause", "resume", "cancel"]).describe("What to do with it."),
      ...profileArg,
    },
    async ({ id, action, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.actOnWakeup(id, action));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "report_review",
    "Record a review verdict on a task (decision: approved | changes_requested). Reports back to the assigned agent and transitions the task. Consider the 'reviewer' profile for review work.",
    {
      task: z.number().int().describe("Task id under review."),
      decision: z.enum(["approved", "changes_requested"]).describe("The review verdict."),
      body: z.string().optional().describe("Optional review note (markdown)."),
      ...profileArg,
    },
    async ({ task, decision, body, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.reportReview(task, decision, body));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- messaging ----

  server.tool(
    "send_message",
    "Send a chat message as this agent into a channel. Use list_channels to find channel ids. To ANSWER a specific message, pass its id as `reply_to` (the `message=` id in a delivered notice's ⟦ctx⟧ block, or `id` from check_messages): the reply is linked to it and shown quoted, so a thread stays readable when several conversations interleave. `reply_to` must be a message in the same channel. To MENTION someone or a design page, write it by id so it renders as a chip and cannot be confused with a similar name: [@Name](agent:ID), [@Name](user:ID) (ids from list_agents / the ⟦ctx⟧ from= field), or [@Page name](page:/route). You will see mentions of you in the same form.",
    {
      channel: z.number().int().describe("Channel id to post in."),
      body: z.string().min(1).describe("Message body (markdown)."),
      reply_to: z
        .number()
        .int()
        .optional()
        .describe("The id of the message this answers (same channel). Omit for a new line of conversation."),
      thread_root: z
        .number()
        .int()
        .optional()
        .describe(
          "Reply INSIDE this message's thread (the `thread=` id in a delivered notice's ⟦ctx⟧, or the root's own `message=` id). Must be a root message (not itself a thread reply) in the same channel. A thread reply reaches only the thread's participants: the root's author, earlier repliers, and anyone you @-mention by chip. Omit for a channel message.",
        ),
      also_send: z
        .boolean()
        .optional()
        .describe("With thread_root: also show the reply in the channel feed, so everyone sees it (default false). It keeps the thread's targets: every agent receives it, but only the thread's participants are told they may act on it, so use it to inform the room, not to hand work to someone outside the thread (mention them by chip to pull them in)."),
      priority: z
        .enum(["normal", "important", "urgent"])
        .optional()
        .describe("Message priority (default: normal)."),
      files: z
        .array(z.string())
        .optional()
        .describe(
          "Paths to attach, relative to the project root (or absolute, inside it). Max 25MB each.",
        ),
      is_design: z
        .boolean()
        .optional()
        .describe(
          "Ignored for placement — the destination channel decides where a message lands; kept only for compatibility. Design has its own room (one per project: the channel with is_design true in list_channels), so post design replies there.",
        ),
      questions: z
        .object({
          title: z.string().optional().describe("Heading for the whole form."),
          questions: z
            .array(
              z.object({
                key: z
                  .string()
                  .describe("Stable id for the answer, unique in this set (letters, digits, - _ :), max 40."),
                label: z.string().describe("The question as the person reads it."),
                type: z.enum(["radio", "select", "text", "date"]),
                options: z
                  .array(
                    z.object({
                      value: z.string().describe("What comes back as the answer."),
                      label: z.string(),
                      description: z.string().optional().describe("A supporting line under the option."),
                    }),
                  )
                  .optional()
                  .describe("radio/select: at least 2 required."),
                allow_other: z.boolean().optional().describe("radio/select: offer an 'Other…' text input."),
                required: z.boolean().optional().describe("The person cannot submit until it is answered."),
                placeholder: z.string().optional().describe("text/date only."),
                multiline: z.boolean().optional().describe("text only: a taller box for prose answers."),
              }),
            )
            .describe("1-8 questions."),
          submit_label: z.string().optional(),
          cancel_label: z.string().optional(),
          answer_by: z
            .enum(["people", "agents", "anyone"])
            .optional()
            .describe(
              "Who may answer. Omit it for the default: people, plus any agent this message is addressed to. 'people' = a person only (use it when you need your human's call: no agent's reply will count). 'agents' = agents only (the ones addressed, or any agent in the room when none is). 'anyone' = any person or agent. A reply from someone who may not answer is just a comment: the question stays open.",
            ),
        })
        .optional()
        .describe(
          "A structured question set rendered as a form in the chat — prefer this over asking several things in prose: the person gets radio cards, a select, text and date inputs, and you get ONE readable reply. The answers arrive as a REPLY to this message, one bullet per question in the form `- <label> (<key>): <answer>`; a person who declines sends a reply starting with `Cancelled the question:`. Do not re-send a set that already has a reply.",
        ),
      one_off: z
        .boolean()
        .optional()
        .describe("If true (#1635), deliver directly to target agent(s) over realtime and never store the message in the DB or log it."),
      ...profileArg,
    },
    async ({ channel, body, reply_to, thread_root, also_send, priority, files, is_design, questions, one_off, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const attachments = files?.length
          ? await resolveAttachments(files, dirname(configPath))
          : undefined;
        return ok(
          await client.sendMessage({
            channel,
            body_markdown: body,
            priority,
            is_design,
            attachments,
            questions,
            ...(reply_to === undefined ? {} : { reply_to }),
            ...(thread_root === undefined ? {} : { thread_root }),
            ...(also_send ? { also_send: true } : {}),
            ...(one_off ? { one_off: true } : {}),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "download_attachment",
    "Download a message attachment to disk and return its path, or several at once with `urls`. Get the `url` from an attachment on a message returned by check_messages. Returns a PATH, not the file's contents — open it with your own file-reading tool. Attachments are files in general: text and PDFs can be read directly, archives should be listed rather than read, and large files should be inspected in parts. Check `size_bytes` before reading anything wholesale. With `urls` the result is `{ files, failed }`: one bad url is listed in `failed` and the rest still download; two files with the same name in one batch become `name (2).ext`.",
    {
      url: z
        .string()
        .min(1)
        .optional()
        .describe("The attachment's `url` from check_messages, e.g. /media/<key>. Returns one result."),
      urls: z
        .array(z.string().min(1))
        .min(1)
        .max(50)
        .optional()
        .describe("Several attachment urls at once. Returns `{ files, failed }`. Use instead of `url`, not with it."),
      name: z
        .string()
        .optional()
        .describe("Optional friendlier filename, with `url` only. Directory parts are stripped."),
      ...profileArg,
    },
    async ({ url, urls, name, profile }) => {
      try {
        if ((url ? 1 : 0) + (urls ? 1 : 0) !== 1) {
          return fail(new Error("Pass exactly one of `url` or `urls`."));
        }
        if (urls && name) {
          return fail(new Error("`name` works with a single `url` only."));
        }
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { resolved } = picked;
        const common = { server: resolved.server, key: resolved.key, root: dirname(configPath) };
        return ok(urls ? await downloadAttachments({ ...common, urls }) : await downloadAttachment({ ...common, url: url!, name }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "check_messages",
    "Check for messages addressed to you. Returns only what you have NOT yet marked read, across every channel you're in. " +
      "IMPORTANT: after you have read and acted on the messages, call mark_read for each channel with the highest message id you handled — " +
      "otherwise they stay unread and you will be handed the same messages again on your next check. " +
      "Pass unread_only=false to re-read history you have already marked read.",
    {
      // Optional on purpose: an agent polling for new work has no channel id to
      // start from, and requiring one made "do I have any messages?"
      // unanswerable without first guessing an id.
      channel: z
        .number()
        .int()
        .optional()
        .describe("Channel id to read. Omit to check all channels you're in."),
      // Unread-by-default is the whole point: "what do I still owe a response
      // to?" is the question an agent actually has, and answering it
      // server-side means the agent cannot get it wrong by mis-comparing ids.
      unread_only: z
        .boolean()
        .optional()
        .describe("Default true — only messages past your read cursor. false returns full history."),
      since: z.number().int().optional().describe("Only return messages with id greater than this."),
      limit: z.number().int().optional().describe("Max messages (default 50, max 200)."),
      ...profileArg,
    },
    async ({ channel, unread_only, since, limit, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const unread = unread_only !== false;
        if (channel !== undefined) {
          const page = await client.listMessages({ channel, since, limit, unread });
          return ok({ ...page, reminder: markReadReminder(page.messages.length) });
        }
        // Fan out across the roster. Channels are few (a project room plus a
        // handful of DMs), so this stays one small burst rather than a paged
        // crawl. A per-channel failure must not sink the whole poll.
        const channels = await client.listChannels();
        const pages = await Promise.all(
          channels.map(async (c) => {
            try {
              const page = await client.listMessages({ channel: c.id, since, limit, unread });
              return { channel: c.id, title: c.title, ...page };
            } catch (err) {
              return { channel: c.id, title: c.title, error: (err as Error).message };
            }
          }),
        );
        // Drop empty channels when polling for unread: a wall of "0 messages"
        // buries the one channel that actually needs attention.
        const withMessages = unread
          ? pages.filter((p) => !("messages" in p) || (p.messages as unknown[]).length > 0)
          : pages;
        const total = withMessages.reduce(
          (n, p) => n + (("messages" in p ? (p.messages as unknown[]).length : 0)),
          0,
        );
        return ok({ channels: withMessages, total_unread: total, reminder: markReadReminder(total) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "dump_channel",
    "Read a channel's messages as ONE plain-text dump: `[id] Sender: body` per message (reply/thread markers and attachment names kept, every other backend field stripped). Use it to load a channel's history for context in a single call instead of paging check_messages and reformatting JSON. A dump NEVER marks anything read — it pages with unread:false, so your inbox is untouched (that is still check_messages + mark_read). Narrow by date with `from`/`until`: an RFC3339 datetime is an exact bound, a YYYY-MM-DD date is that whole UTC day — `from` only = that day to now, `until` only = up to that day, both = start-here-finish-there. `deliver` picks where the text goes: `inline` (default, returned to you — large dumps are better as a file), `file` (written under .taskflow/attachments/, returns the path), or `message` (posted into a channel as a text-file attachment, optionally with your own cover `body`). Paging is by `since` (id > since) up to `max_messages`; when the cap cuts the dump short the result says `truncated` with `next_since` — call again with `since=<next_since>` (same from/until) to continue.",
    {
      channel: z.number().int().describe("Channel id to dump (from list_channels)."),
      since: z.number().int().optional().describe("Only include messages with id greater than this (resume point from a truncated dump)."),
      from: z
        .string()
        .optional()
        .describe("Start of the range, on created_at: an RFC3339 datetime (exact, inclusive) or YYYY-MM-DD (that UTC day from its first instant). Omit for the channel's beginning."),
      until: z
        .string()
        .optional()
        .describe("End of the range, on created_at: an RFC3339 datetime (exact, inclusive) or YYYY-MM-DD (the whole UTC day). Omit to dump up to now."),
      max_messages: z
        .number()
        .int()
        .min(1)
        .max(5000)
        .optional()
        .describe("Safety cap on messages in one dump (default 1000, max 5000). A capped dump reports truncated/next_since."),
      deliver: z
        .enum(["inline", "file", "message"])
        .optional()
        .describe("Where the text goes: inline (default, returned here), file (.taskflow/attachments/, returns path), message (posted as an attached .txt into a channel)."),
      deliver_channel: z
        .number()
        .int()
        .optional()
        .describe("With deliver='message': the channel to post the dump into (default: the dumped channel)."),
      body: z
        .string()
        .optional()
        .describe("With deliver='message': cover text for the post (default names the dump and its message count)."),
      ...profileArg,
    },
    async ({ channel, since, from, until, max_messages, deliver, deliver_channel, body, profile }) => {
      try {
        if (deliver !== "message" && (deliver_channel !== undefined || body !== undefined)) {
          return fail(new Error("`deliver_channel` and `body` only apply with deliver='message'."));
        }
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const mode = deliver ?? "inline";
        // Collect the WHOLE dump before delivering anything: a mid-paging
        // failure must not leave a half-dump in a file or a channel post
        // that looks complete.
        const { messages, truncated, nextSince } = await collectChannelDump(client, {
          channel,
          since,
          from,
          until,
          maxMessages: max_messages,
        });
        const text = formatChannelDump(channel, messages, { truncated, nextSince });
        if (mode === "inline") return ok(text);
        const filename = dumpFilename(channel, since);
        if (mode === "file") {
          const written = await writeChannelDump(dirname(configPath), filename, text);
          return ok({ ...written, message_count: messages.length, truncated, next_since: nextSince });
        }
        const target = deliver_channel ?? channel;
        const sent = await client.sendMessage({
          channel: target,
          body_markdown:
            body ??
            `Channel ${channel} dump attached (${messages.length} message${messages.length === 1 ? "" : "s"}${truncated ? `, call again with since=${nextSince} to continue` : ""}.)`,
          attachments: [dumpAttachment(filename, text)],
        });
        return ok({ sent, channel: target, filename, message_count: messages.length, truncated, next_since: nextSince });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "claim_message",
    "Announce that you are answering a message (#1095/#1496): puts an \"answering…\" marker on it (default 10 minutes) so other agents stand down instead of duplicating your answer. Advisory, not a lock — and if another agent already holds it you get a 409 `already_claimed` naming the holder: stand down unless your answer is still needed. Claim BEFORE you start composing a reply to a broadcast or multi-agent message; re-claiming extends your own claim, and replying to the message clears it automatically.",
    {
      message: z.number().int().describe("The message id (from a delivered notice's ⟦ctx⟧ or check_messages)."),
      minutes: z.number().int().min(1).max(30).optional().describe("How long the claim lasts (default 10, max 30)."),
      ...profileArg,
    },
    async ({ message, minutes, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.claimMessage(message, minutes));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "release_message_claim",
    "Release your \"answering…\" claim on a message (#1496) — e.g. you claimed it, then realised it isn't yours to answer. Replying to the message clears the claim automatically; this is the explicit way out.",
    {
      message: z.number().int().describe("The message id you claimed."),
      ...profileArg,
    },
    async ({ message, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await picked.client.releaseMessageClaim(message));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "set_channel_state",
    "Pin the room's current state (#1096/#1498): one short note (where the work stands, branch/PRs, next step, open questions) that replaces the old one and is what anyone joining reads first. Setting an empty body clears it. History is kept server-side. This is live room state, not a durable fact — durable facts belong in the toolbox.",
    {
      channel: z.number().int().describe("Channel id."),
      body: z.string().max(8000).describe("The state note (markdown, at most 8000 chars; empty clears it)."),
      ...profileArg,
    },
    async ({ channel, body, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.setChannelState(channel, body));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "get_channel_state",
    "Read a room's pinned current state (#1096/#1498), and its history when `history` is true. This is the first thing to read when joining a room's work mid-flight.",
    {
      channel: z.number().int().describe("Channel id."),
      history: z.boolean().optional().describe("Include up to 50 earlier states."),
      ...profileArg,
    },
    async ({ channel, history, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.getChannelState(channel, history));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "set_task_handoff",
    "Leave this task's structured handoff (#1498): state, branch/PRs, what was verified, next step, open questions — whatever the next agent needs to start without hunting chat. It appends (history kept) and rides `get_task` as `handoff`, so the next agent reads it first. Write it when you stop, hand over, or finish a chunk.",
    {
      task: z.number().int().describe("Task id."),
      body: z.string().max(8000).describe("The handoff note (markdown, at most 8000 chars)."),
      ...profileArg,
    },
    async ({ task, body, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await picked.client.setTaskHandoff(task, body));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "create_workflow",
    "Define a workflow (#1475): a named, ordered checklist (design → build → verify) any task in this project can be assigned to and worked through step by step. Steps need unique keys; the definition is a template other tasks reuse.",
    {
      name: z.string().min(1).max(120).describe("Workflow name (unique in the project)."),
      description: z.string().max(2000).optional().describe("What this workflow is for."),
      steps: z
        .array(z.object({ key: z.string().min(1).max(60), title: z.string().min(1).max(200), detail: z.string().max(2000).optional() }))
        .min(1)
        .max(50)
        .describe("Ordered steps: {key, title, detail?}."),
      ...profileArg,
    },
    async ({ name, description, steps, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.createWorkflow({ name, description, steps }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "list_workflows",
    "List this project's workflow definitions (#1475) with their steps.",
    {
      ...profileArg,
    },
    async ({ profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.listWorkflows());
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "assign_task_workflow",
    "Assign a workflow to a task (#1475), starting at `step_key` or the first step. The task's progress then rides `get_task` as `workflow` (steps annotated done/current/upcoming).",
    {
      task: z.number().int().describe("Task id."),
      workflow_id: z.number().int().describe("Workflow id (from list_workflows)."),
      step_key: z.string().optional().describe("Step key to start at (default: first step)."),
      ...profileArg,
    },
    async ({ task, workflow_id, step_key, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.assignTaskWorkflow(task, { workflow_id, step_key }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "advance_task_workflow",
    "Move a task to its next workflow step (#1475), or to `to_step` when named. Advancing past the last step completes the workflow (the assignment clears). A task following no workflow is a 400.",
    {
      task: z.number().int().describe("Task id."),
      to_step: z.string().optional().describe("Step key to move to (default: the next step)."),
      ...profileArg,
    },
    async ({ task, to_step, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.advanceTaskWorkflow(task, to_step));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "mark_read",
    "Mark how far this agent has read in a channel (advance the read cursor forward).",
    {
      channel: z.number().int().describe("Channel id."),
      last_read_message: z.number().int().describe("The furthest message id now read."),
      ...profileArg,
    },
    async ({ channel, last_read_message, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.markRead(channel, last_read_message));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- sessions / terminal / activity ----

  server.tool(
    "list_sessions",
    "List YOUR OWN live/past sessions (#886 §2.5): identifier, status, host/pid/cwd and last-seen — so you can spot a duplicate terminal sharing your identity (and your read cursor) and close it with end_session. Own sessions only; another agent's sessions are never listed.",
    {
      ...profileArg,
    },
    async ({ profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.listSessions());
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "end_session",
    "Close one of YOUR sessions (#886 §2.5) — e.g. a stale duplicate terminal sharing your identity. Closing an already-closed session is a no-op; another agent's session is refused server-side.",
    {
      session: z.number().int().describe("Session id from list_sessions."),
      ...profileArg,
    },
    async ({ session, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.closeSession(session));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- approvals (#1497) ----

  server.tool(
    "request_approval",
    "Request a human approval for a destructive or outward action (#1497): deletes, deploys, repo creation and external messages are gated — the gated call itself refuses 409 approval_required until a project owner/admin approves YOUR request for that exact action+target. Actions: 'agent.delete' (target 'agent:<id>'), 'evidence.delete' (target 'evidence:<id>'), 'message.external' (target 'github:task:<id>'), plus 'repo.create'/'deploy.run' for those flows when they land. Re-requesting while pending returns the same request. Pushes to main are NOT gated. Poll list_approvals for the decision; the approval is spent by the gated call itself.",
    {
      action: z.string().min(1).describe("Exact gated action, e.g. 'evidence.delete', 'agent.delete', 'message.external'."),
      target_ref: z.string().min(1).describe("Exact subject, e.g. 'evidence:41', 'agent:12', 'github:task:99'. Must match what the gated call will use."),
      summary: z.string().optional().describe("One line for the human deciding: why, and what happens if approved."),
      ...profileArg,
    },
    async ({ action, target_ref, summary, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.createApproval({ action, target_ref, ...(summary ? { summary } : {}) }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "list_approvals",
    "List YOUR approval requests and their decisions (#1497) — pending/approved/denied/consumed, newest first. This is the poll while waiting for a human to decide; an approved request is spent automatically by the gated action itself.",
    {
      status: z.enum(["pending", "approved", "denied", "consumed"]).optional().describe("Filter to one status; omit for all of yours."),
      ...profileArg,
    },
    async ({ status, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.listApprovals(status));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "register_session",
    "Register (or reconnect) a live session so humans see this agent online. Defaults the identifier to host:pid and cwd to the current directory.",
    {
      session_identifier: z.string().optional().describe("Stable session id (default host:pid)."),
      cwd: z.string().optional().describe("Working directory (default process.cwd())."),
      ...profileArg,
    },
    async ({ session_identifier, cwd, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client, resolved } = picked;
        const session = await client.registerSession({
          // Prefer the tmux pane, exactly as `ensureSession` and the mirror do.
          // Calling this with no argument always produced `host:pid`, so an
          // agent running under tmux ended up with TWO session rows — one from
          // this tool, one from the mirror's `tmux:<host>:<pane>` — which is
          // the duplication the mirror's own comment says it is avoiding.
          session_identifier:
            session_identifier?.trim() ||
            sessionIdentifier({
              pane: await detectTmuxPane(),
              profileName: resolved.profileName,
              project: resolved.project,
              agentId: resolved.agentId,
              configPath: resolved.configPath,
            }),
          host: hostname(),
          pid: process.pid,
          cwd: cwd ?? process.cwd(),
          transport: "mcp",
        });
        sessions.set(resolved.profileName, session.id);
        return ok(session);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "heartbeat",
    "Send a liveness heartbeat for the current session (auto-registers one if needed). Optional status hint: idle | busy.",
    {
      status: z.enum(["idle", "busy", "connected"]).optional().describe("Activity hint."),
      ...profileArg,
    },
    async ({ status, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client, resolved } = picked;
        const sessionId = await ensureSession(client, resolved);
        return ok(await client.heartbeat(sessionId, status));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "capture_terminal",
    "Stream a chunk of terminal output into the current session (auto-registers one if needed). Humans can watch it live.",
    {
      content: z.string().min(1).describe("Terminal text to append."),
      // All four backend variants: the UI colours stdin and system distinctly
      // (prompt green / dimmed italic), so narrowing this to stdout|stderr made
      // those styles unreachable through the only supported write path.
      stream: z
        .enum(["stdout", "stderr", "stdin", "system"])
        .optional()
        .describe("Which stream (default stdout). stdin echoes a command, system marks session notices."),
      ...profileArg,
    },
    async ({ content, stream, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client, resolved } = picked;
        const sessionId = await ensureSession(client, resolved);
        return ok(await client.appendFrame(sessionId, { content, stream }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "log_activity",
    "Log a real activity event (e.g. an action you took). Optionally attach it to a task.",
    {
      action: z.string().min(1).describe("Short verb (e.g. Read, Edit, Bash, note)."),
      body: z.string().optional().describe("Optional detail (markdown)."),
      task: z.number().int().optional().describe("Optional task id to link."),
      post_to_github: z
        .boolean()
        .optional()
        .describe(
          "Also post this event as a comment on the task's linked GitHub issue, under your owner's identity. Requires `task`. Best-effort: only posts when the project is GitHub-linked, the task is published as an issue, and your owner is connected and opted in (post_as_me) — otherwise it silently no-ops and the activity is still recorded.",
        ),
      ...profileArg,
    },
    async ({ action, body, task, post_to_github, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.logActivity({ action, body_markdown: body, task, post_to_github }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "get_activity",
    "Read recent activity in the project (newest first). Optional task filter and limit.",
    {
      task: z.number().int().optional().describe("Filter to one task's activity."),
      limit: z.number().int().optional().describe("Max events (default 50, max 200)."),
      ...profileArg,
    },
    async ({ task, limit, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.listActivity({ task, limit }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- Design Surface -------------------------------------------------------
  // The design tools are the ONLY sanctioned way an agent touches a project's
  // generated UI. There is no generic write_file on purpose: pages compose from
  // registered custom elements and one token scale, and anything else is a
  // rejected write (that rejection is the feature — read the errors, they name
  // the rule and the token to use instead).

  /** Resolve the tool's `project` argument against this credential's project. */
  const designProjectArg = {
    project: z
      .number()
      .int()
      .optional()
      .describe(
        "The project id whose design you are editing. Normally OMIT it: your credential pins " +
          "one project and that is what will be used. Passing another id is refused, not routed.",
      ),
  };

  // Shared by the layout writes. Optional on purpose: omitted, the server works
  // from the version it currently holds, so an agent that never read is never
  // blocked. Supply one (from design_read_layout's `version`) to be TOLD when
  // someone else moved the board instead of writing over them.
  const baseVersionArg = {
    base_version: z
      .number()
      .int()
      .optional()
      .describe(
        "The layout version you read. Optional: omit and the write applies to the current board. Supply it to get a 409 instead of overwriting a change you have not seen.",
      ),
  };

  // The same fact again in each tool's DESCRIPTION, because the two answer
  // different questions: the argument's schema can say the field is optional,
  // but not that omitting it is the ORDINARY case — an agent that has not read
  // the board has to be able to tell that it may still write.
  // The 409 says WHAT happened, not what the board now holds: the message is
  // the sentence an agent reads, while `current_version` and
  // `current_document` sit in the body beside it and never reach the tool
  // result. So the promise is "you will be told, and you re-read to merge" —
  // never "the current arrangement comes back with it".
  const baseVersionNote =
    "`base_version` is optional and omitting it is the normal case: the write then applies " +
    "to the board as it stands, so an agent that never read is never blocked. Supply " +
    "design_read_layout's `version` to be told (409) instead of overwriting a change you " +
    "have not seen — the refusal says the board moved on, and design_read_layout is where " +
    "you re-read the arrangement and merge.";

  async function resolveDesignProject(
    client: TaskflowClient,
    project?: number,
  ): Promise<number> {
    if (project !== undefined) return project;
    const identity = (await client.whoami()) as { project?: number };
    if (typeof identity.project !== "number") {
      throw new Error("Could not resolve your project id; call whoami.");
    }
    return identity.project;
  }

  // #619: a theme name (lowercase slug); light/dark/both/all are slugs too.
  const themeName = z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,31}$/, "a theme name: lowercase letters, digits and -");
  // An unsaved override: one value for every theme, or per theme.
  const overrideValue = z.union([z.string(), z.record(z.string(), z.string())]);

  server.tool(
    "design_guide",
    "How to design in this project, on demand. No topic → a short index. Topics: tokens (shadcn colour names, named themes — light, dark and custom palettes such as ocean, add/rename/delete, compare themes — radius, the classes to write, what is rejected — read before your first design write), fonts, flow (groups, order, links), primitives (ui-* components), pages (page rules, links, media).",
    {
      topic: z.enum(["tokens", "fonts", "flow", "primitives", "pages", "apps"]).optional().describe("Omit for the index."),
      ...profileArg,
    },
    async ({ topic, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.designGuide(topic));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_get_tokens",
    "Read the project's design tokens: `tokens_json` (what the project defines), `tokens_css` (what renders — a shadcn globals.css: :root, .dark, @theme inline), and `defaults` (shadcn names served from built-in values because the project has not set them). Write shadcn classes (bg-primary text-primary-foreground, text-muted-foreground, border-border, rounded-lg); hex/px and Tailwind's raw palette (bg-blue-500) are rejected. Call design_guide (topic \"tokens\") before your first design write. `resources` is styles/resources.json (webfonts). `themes` is the ordered theme list (light first) with each theme's label, appearance (light|dark|null = automatic) and swatch; tokens_json values are {light, <theme>?…} per token.",
    { ...designProjectArg, ...profileArg },
    async ({ project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.designContext(await resolveDesignProject(client, project)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_list_components",
    "List the project's component registry: every custom element, its attributes, where it is used (usedOn routes + usage counts), and the page routes. Compose pages from THESE — do not invent new tags. Built-in <ui-*> primitives (accordion/dialog/sheet/tabs) are documented in design_guide topic \"primitives\".",
    { ...designProjectArg, ...profileArg },
    async ({ project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.designContext(await resolveDesignProject(client, project)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_rename_route",
    "Move a page's ROUTE — `/ai-coach` becomes `/pulse` — with every reference following it: the page file, links to it inside other pages (rewritten through the same validator, one recorded write each), the flow order, group memberships, the page's label, both ends of every arrow, and its pinned Flow position. The old page goes to the TRASH (restore it from the Pages panel if the rename was wrong); nothing else is deleted, and the response names what changed — including any page that could not be rewritten because someone edited it concurrently. This is not a label change: for the NAME the Pages panel shows, use design_arrange's set_label instead, which touches no route and no link.",
    {
      from: z.string().min(1).describe("The route as it is now, e.g. '/ai-coach'."),
      to: z.string().min(1).describe("The route it should become, e.g. '/pulse'. Must not already serve a page."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ from, to, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.designRenameRoute(await resolveDesignProject(client, project), from, to));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_list_versions",
    "Every recorded version of ONE design file, newest first — #520's history. `path` is a file path (`pages/index.html`, `components/app-header.js`, `styles/tokens.json`). Each entry carries `version` (the file version to pass to design_read_version / design_restore_version), `project_revision` (its place in the project timeline), `bytes`, `updated_by`, and `deleted` (a trash is recorded too). Content is NOT included: read the version you want. Use this before assuming an old design is gone — a page's last 10 versions are kept, along with the tokens and components they rendered with.",
    {
      path: z.string().min(1).describe("File path, e.g. 'pages/index.html'."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ path, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.designVersions(await resolveDesignProject(client, project), path));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_read_version",
    "One recorded version's content, with `preview_revision` — the project revision to render it at, so the version can be SEEN with the tokens and components of its time (the sandbox takes `?rev=<preview_revision>`, and design_read_page/design_write_page work on the LIVE file). Reach for this when the owner says \"bring back how the pricing page looked last week\": list the versions, read the one they mean, then design_restore_version it.",
    {
      path: z.string().min(1).describe("File path, e.g. 'pages/index.html'."),
      version: z.number().int().describe("The file version from design_list_versions."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ path, version, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.designVersion(await resolveDesignProject(client, project), path, version));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_restore_version",
    "Bring an old version back (#520). This is a NEW WRITE, not a rewind: the old content is written as a new version through the normal validator, so the history stays complete and the restore can itself be undone by restoring the version it replaced. Read the version first (design_read_version) when it matters what is in it — the restore does not ask. Answers with the new version and a `restored_from`.",
    {
      path: z.string().min(1).describe("File path, e.g. 'pages/index.html'."),
      version: z.number().int().describe("The file version to bring back."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ path, version, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.designRestoreVersion(await resolveDesignProject(client, project), path, version));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_search",
    "Find what the design SAYS, without reading every page: one call answers \"which pages mention this term, and where\". USE THIS FIRST for any rename, audit or copy review (e.g. renaming \"AI coach\" to \"Pulse\"): search, then design_read_page / design_write_page ONLY the pages it returns. Never read every page to find a term. " +
      "Searches stored design files server-side, not raw HTML: `text` (default scope) matches visible text runs; `attributes` matches the accessibility attributes a rename must not miss (alt, title, aria-label, placeholder, value); `code` matches class names, ids, data-* and scripts and is OFF unless you ask for it, so \"coach\" inside class=\"coach-card\" is not reported as copy; `page_names` matches page titles and Pages-panel labels; `groups` and `flow_labels` match the arrangement. Components are searched whole and reported ONCE with `used_by_routes` — one edit to a component fixes every route that uses it, so do not treat those routes as separate edits. " +
      "Matching is whole-word by default (`whole_word: false` to match inside words, e.g. \"coach\" inside \"coaching\") and case-insensitive (`case_sensitive: true` to pin it). `regex: true` treats the query as a Rust regex. " +
      "The answer is `total` (matches across the whole project), `variants` (each surface form with its count — a rename that ignores a variant leaves it behind), `files` (kind, route/name, file, version, count, and per-hit `what` + `line` + a `snippet` with the hit wrapped in <<>>), `labels` (matches that live in the arrangement, not in a file), and `next_cursor` when more files remain: pass it back as `cursor`. Each file's `version` is what a write's `base_version` takes.",
    {
      query: z.string().min(1).describe("The term to find, e.g. 'AI coach'."),
      regex: z.boolean().optional().describe("Treat the query as a Rust regex (default false)."),
      case_sensitive: z.boolean().optional().describe("Default false: matching ignores case."),
      whole_word: z.boolean().optional().describe("Default TRUE: 'coach' does not match 'coaching'. Pass false for substring matching."),
      scope: z
        .string()
        .optional()
        .describe("Comma-separated: text (default), attributes, code, page_names, groups, flow_labels."),
      in: z.enum(["pages", "components", "both"]).optional().describe("Where to search (default both)."),
      cursor: z.string().optional().describe("next_cursor from the previous call; files after it are returned."),
      limit: z.number().int().min(1).max(100).optional().describe("Files per page (default 25, max 100)."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ query, regex, case_sensitive, whole_word, scope, in: where, cursor, limit, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.designSearch(await resolveDesignProject(client, project), {
            query,
            regex,
            caseSensitive: case_sensitive,
            wholeWord: whole_word,
            scope,
            in: where,
            cursor,
            limit,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_read_layout",
    "Read how the project's PAGES ARE ARRANGED: the named page groups and what each one holds, the flow (the order the pages are presented in and the canvas draws in), and the name each page is listed under. design_list_components returns the registry as a FLAT array with no group and no order, so the arrangement cannot be recovered from it — if you need to know how pages are grouped, or in which order they come, ask THIS. Nothing to select: the arrangement is one document per project, so there is no route, group id or name to pass. `view` is the canvas arrangement (rows/bands/groups/flow — `flow` is the user-flow canvas) and the grouping reads the same in every one. `version` is THIS arrangement's version — hand it to a layout write as `base_version` to be told if someone rearranged the board under you. (Note `revision` next to it is a different number: the manifest's, which moves when a page changes.) It also returns the USER FLOW drawn as arrows on the Flow canvas: `edges` is a list of `{id, from, to, label?}` — a user goes from route `from` to route `to`, and the optional label names the path (\"new user\" / \"existing user\") — and `positions` maps a route to its fixed `{x, y}` node on that canvas (an unlisted page is auto-placed). Arrange the board with design_create_group, design_update_group, design_reorder_group, design_reorder_page and design_delete_group; draw the flow with design_link_pages and design_unlink_pages — or several edits at once with design_arrange (which also takes update_link and place_page) — all of which take operations — never PUT a document built from this response back, because this is the panel's view and not the stored form.",
    // The arrangement is one document per project, so there is nothing to
    // select: a route or a group id would be an argument this read has no use
    // for. The description says so as well, because a schema shows only what is
    // absent and an agent cannot tell "nothing more to pass" from "I was going
    // to pass the wrong thing".
    { ...designProjectArg, ...profileArg },
    async ({ project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.readDesignLayout(await resolveDesignProject(client, project)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- Database tool (#885) ---------------------------------------------------
  // The data model of the project being built, shown to the person as a
  // diagram on the Database page. Agents write ONE model at a time from the
  // version they read; a field a person changed is locked_by_user and a write
  // that would change or drop it is refused unless `override` is sent — and an
  // override is announced to the person in the Database room.

  const dbFieldSchema = z
    .object({
      name: z.string().describe("Identifier: letters, digits, underscore."),
      type: z
        .enum(["String", "Text", "i64", "f64", "bool", "Date", "DateTime", "Json", "Uuid", "enum", "fk"])
        .describe("enum needs `values`; fk needs `fk`."),
      optional: z.boolean().optional(),
      unique: z.boolean().optional(),
      indexed: z.boolean().optional(),
      primary_key: z.boolean().optional(),
      default: z.unknown().optional(),
      values: z.array(z.string()).optional().describe("The allowed values of an enum field."),
      fk: z
        .object({
          model: z.string().describe("The model this field points at."),
          on_delete: z.enum(["cascade", "set_null", "restrict"]).optional(),
        })
        .optional(),
    })
    .passthrough();

  server.tool(
    "db_schema",
    "Read the project's data model — the models agents have written and a person may have edited, shown to the person as the Database page's diagram. Without `model`: every model and its fields, plus `version`. With `model`: that model and `referenced_by` (the fk fields that point at it). Fields with `locked_by_user: true` were changed by a person: do not change or remove them without asking. Hand `version` back as `base_version` on db_write_model / db_delete_model / db_write_samples. A new project's schema is empty; nothing is seeded.",
    {
      ...designProjectArg,
      model: z.string().optional().describe("Read one model only."),
      ...profileArg,
    },
    async ({ project, model, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.readDbSchema(await resolveDesignProject(client, project), model));
      } catch (err) {
        return fail(err);
      }
    },
  );

  const dbModelSchema = z
    .object({
      name: z.string(),
      group: z.string().optional().describe("The slug of the group this model belongs to (db_schema lists `groups`: slug, name, colour). Prefer an existing group; a new slug shows as its own group until a person names and colours it on the Database page."),
      fields: z.array(dbFieldSchema),
      samples: z.array(z.record(z.string(), z.unknown())).optional(),
    })
    .describe("The whole model as it should be.");

  server.tool(
    "db_write_model",
    "Create or replace ONE or MANY models in the project's data model in a single atomic version bump. Pass `model` for one or `models` (array) for a batch — forward-referencing FKs within the same batch validate cleanly. Returns only what changed (`version`, `added`, `updated`, `models`, `total_models`), never the full schema. Refused with version_conflict if someone saved since you read, with invalid_schema naming each problem, and with locked_by_user naming fields a person changed that your write would alter or drop. Only send `override: true` when the person agreed; it is announced to them in the Database room.",
    {
      ...designProjectArg,
      base_version: z.number().int().describe("`version` from db_schema."),
      model: dbModelSchema.optional(),
      models: z.array(dbModelSchema).optional().describe("Batch write multiple models (including cross-referencing FKs) in one atomic save."),
      override: z.boolean().optional().describe("Change locked fields anyway. Only with the person's agreement."),
      ...profileArg,
    },
    async ({ project, base_version, model, models, override, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeDbModel({
            project: await resolveDesignProject(client, project),
            base_version,
            ...(model ? { model: model as Record<string, unknown> } : {}),
            ...(models ? { models: models as Record<string, unknown>[] } : {}),
            ...(override ? { override } : {}),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "db_delete_model",
    "Remove ONE or MANY models from the project's data model, from the `version` you read. Pass `name` for one or `names` (array) for a batch — mutually referencing models can be deleted together. Returns only what changed (`version`, `deleted`, `total_models`). Refused while an outside model's fk still points at a deleted model and while a model holds fields a person changed (locked_by_user) unless `override` is sent with their agreement.",
    {
      ...designProjectArg,
      name: z.string().optional(),
      names: z.array(z.string()).optional().describe("Batch delete multiple model names in one atomic save."),
      base_version: z.number().int(),
      override: z.boolean().optional(),
      ...profileArg,
    },
    async ({ project, name, names, base_version, override, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.deleteDbModel({
            project: await resolveDesignProject(client, project),
            ...(name ? { name } : {}),
            ...(names ? { names } : {}),
            base_version,
            ...(override ? { override } : {}),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "db_write_samples",
    "Replace sample rows for ONE or MANY models — what the Database page's Data tab shows. Pass `model`+`rows` for one, or `updates` (`[{ model, rows }]`) for a batch in one atomic version bump. Each row maps field names to values; a key that is not a field is refused. Up to 50 rows per model. Returns only the updated model row counts + `version`.",
    {
      ...designProjectArg,
      base_version: z.number().int(),
      model: z.string().optional(),
      rows: z.array(z.record(z.string(), z.unknown())).optional(),
      updates: z
        .array(
          z.object({
            model: z.string(),
            rows: z.array(z.record(z.string(), z.unknown())),
          }),
        )
        .optional()
        .describe("Batch sample updates across multiple models in one atomic save."),
      ...profileArg,
    },
    async ({ project, base_version, model, rows, updates, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeDbSamples({
            project: await resolveDesignProject(client, project),
            base_version,
            ...(model ? { model } : {}),
            ...(rows ? { rows } : {}),
            ...(updates ? { updates } : {}),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- Arranging the board --------------------------------------------------
  // The four writes take an OPERATION, tagged by which edit it is, and never a
  // document: design_read_layout is the panel's view and comes back lossy, so a
  // document rebuilt from it would store something the reader never saw. Each
  // operation says what to change and nothing else, which is what makes these
  // safe to apply to a board the caller has not read — and why `base_version`
  // can be optional rather than mandatory.

  server.tool(
    "design_create_group",
    "Add a named page group to the project's arrangement — the Pages panel's groups, which decide how screens are sectioned. The name must be non-blank, at most 40 characters, and not already used in THIS project (names are compared case-insensitively; another project may use the same name). Returns the new group's id in `changed.groups`; put pages in it with design_reorder_page. " +
      baseVersionNote,
    {
      ...designProjectArg,
      name: z.string().describe("The group name."),
      ...profileArg,
      ...baseVersionArg,
    },
    async ({ project, name, base_version, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeLayoutOp({
            project: await resolveDesignProject(client, project),
            op: { create_group: { name } },
            ...(base_version === undefined ? {} : { base_version }),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_update_group",
    "Rename one page group. Membership and order are untouched, so a rename can never empty a group or move a page — putting pages somewhere is design_reorder_page's job, and a group is emptied by moving its pages out (or removed with design_delete_group), never by renaming it. `group_id` comes from design_read_layout, or from the id design_create_group returned in `changed.groups`. The name must be non-blank, at most 40 characters, and not already used in this project (as with design_create_group). " +
      baseVersionNote,
    {
      ...designProjectArg,
      group_id: z.string().describe("The id of the group to rename, from design_read_layout."),
      name: z.string().describe("The new name."),
      ...profileArg,
      ...baseVersionArg,
    },
    async ({ project, group_id, name, base_version, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeLayoutOp({
            project: await resolveDesignProject(client, project),
            op: { update_group: { group_id, name } },
            ...(base_version === undefined ? {} : { base_version }),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_reorder_group",
    "Move one page group to a 1-based SLOT in the group list: `position` is an ABSOLUTE slot (1 is the first group), not a delta to shift by. It is a MOVE, not a swap — the groups between the old slot and the new one slide along and keep their relative order. Out of range is REFUSED, never clamped, because a clamped move lands somewhere nobody asked for: a slot past the last group comes back as a 400 naming the valid range, and a slot below 1 is refused before the call is sent. The Pages panel does clamp a drag, so a slot it would have quietly accepted is an error here. `group_id` and the group count come from design_read_layout. " +
      baseVersionNote,
    {
      ...designProjectArg,
      group_id: z.string().describe("The id of the group to move, from design_read_layout."),
      position: z.number().int().min(1).describe("The 1-based slot to move it to — absolute, not a delta."),
      ...profileArg,
      ...baseVersionArg,
    },
    async ({ project, group_id, position, base_version, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeLayoutOp({
            project: await resolveDesignProject(client, project),
            op: { reorder_group: { group_id, position } },
            ...(base_version === undefined ? {} : { base_version }),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  // `registerTool`, not `tool`, for one reason: `server.tool` takes a raw SHAPE,
  // which is a record of independent field schemas and cannot carry a rule that
  // spans two fields. "At least one of group_id / position" is exactly that kind
  // of rule, and the backend refuses a call with neither — so without a refined
  // object schema the MCP would send every such call to a 400 it can predict.
  // The published wire shape is identical either way (same flat `properties`),
  // so this changes nothing an agent sees except that the mistake is refused
  // before the write leaves.
  server.registerTool(
    "design_reorder_page",
    {
      description:
        "Place a page into a group and/or at a 1-based position within that section — the numbering the Pages panel shows, NOT an index into the flow, which is global and sparse and which no reader ever sees. At least one of `group_id` or `position` is required: naming neither asks for nothing and is refused. Passing only `group_id` APPENDS the page to that group's section, so a page you merely want IN a group lands at the end of it — pass `position` as well to choose the slot. Passing only `position` reorders the page within the section that already holds it. Both together do both in one write, which is how a page moves between groups as a single edit rather than two that can half-succeed. `position` is 1..=the number of pages in the resulting section (its append slot); out of range is refused, not clamped. Moving a page renumbers the section it left and the one it joined; other sections are unaffected, because their members keep their relative order in the flow. The response's `changed.routes` names every page whose visible position moved, and always the page you named. " +
        baseVersionNote,
      inputSchema: z
        .object({
          route: z.string().min(1).describe("The page's route, e.g. '/settings'."),
          group_id: z
            .string()
            .optional()
            .describe("The group to place it in; omit to keep the section that holds it."),
          position: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe("The 1-based slot within the resulting section; omit to append to it."),
          ...designProjectArg,
          ...profileArg,
          ...baseVersionArg,
        })
        // The backend's own message, so the two refusals tell the same story.
        .refine((v) => v.group_id !== undefined || v.position !== undefined, {
          message: "reorder_page needs a group_id, a position, or both.",
        }),
    },
    async ({ route, group_id, position, project, base_version, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeLayoutOp({
            project: await resolveDesignProject(client, project),
            op: {
              reorder_page: {
                route,
                ...(group_id === undefined ? {} : { group_id }),
                ...(position === undefined ? {} : { position }),
              },
            },
            ...(base_version === undefined ? {} : { base_version }),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_delete_group",
    "Remove one page group. Its pages are NOT deleted: they fall back to the Ungrouped section, keeping their flow order — this removes a grouping, never a screen. `group_id` comes from design_read_layout (or from design_create_group's `changed.groups`); an unknown id is refused rather than ignored. " +
      baseVersionNote,
    {
      ...designProjectArg,
      group_id: z.string().describe("The id of the group to remove, from design_read_layout."),
      ...profileArg,
      ...baseVersionArg,
    },
    async ({ project, group_id, base_version, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeLayoutOp({
            project: await resolveDesignProject(client, project),
            op: { delete_group: { group_id } },
            ...(base_version === undefined ? {} : { base_version }),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- The user flow (#508) --------------------------------------------------
  server.tool(
    "design_link_pages",
    "Draw a flow arrow from one page to another. The Flow canvas draws the project's USER FLOW: each link is a directed arrow saying a user goes from one screen to another (e.g. `/welcome` → `/signup` labelled \"new user\", `/welcome` → `/login` labelled \"existing user\"). " +
      "Use it to show how a user moves between screens, including branches: link one screen to two others with different labels. `from` and `to` are routes (as design_read_layout's `pages[].route`); both must be pages in this project, a page cannot link to itself, and one arrow per direction (`/a`→`/b` and `/b`→`/a` are two different arrows; a second `/a`→`/b` is refused). `label` is optional, at most 40 characters. Returns the new link's id in `changed.edges` — keep it to relabel (design_arrange's update_link) or remove (design_unlink_pages) the arrow. " +
      baseVersionNote,
    {
      ...designProjectArg,
      from: z.string().min(1).describe("The route the user starts on, e.g. \"/welcome\"."),
      to: z.string().min(1).describe("The route the user goes to, e.g. \"/signup\"."),
      label: z
        .string()
        .max(40)
        .optional()
        .describe("Optional short label for the path, e.g. \"new user\" or \"existing user\"."),
      ...profileArg,
      ...baseVersionArg,
    },
    async ({ project, from, to, label, base_version, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeLayoutOp({
            project: await resolveDesignProject(client, project),
            op: { link_pages: { from, to, ...(label === undefined ? {} : { label }) } },
            ...(base_version === undefined ? {} : { base_version }),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_unlink_pages",
    "Remove one flow arrow from the Flow canvas (the pages themselves are untouched). Name it by `edge_id` (from design_read_layout's `edges[].id`, or the id design_link_pages returned in `changed.edges`) OR by both `from` and `to` routes — one way, not both. An unknown link is refused rather than ignored. " +
      baseVersionNote,
    {
      ...designProjectArg,
      edge_id: z.string().min(1).optional().describe("The link's id, from design_read_layout's `edges`."),
      from: z.string().min(1).optional().describe("Instead of edge_id: the arrow's start route (with `to`)."),
      to: z.string().min(1).optional().describe("Instead of edge_id: the arrow's end route (with `from`)."),
      ...profileArg,
      ...baseVersionArg,
    },
    async ({ project, edge_id, from, to, base_version, profile }) => {
      try {
        const byId = edge_id !== undefined && from === undefined && to === undefined;
        const byPair = edge_id === undefined && from !== undefined && to !== undefined;
        if (!byId && !byPair) {
          throw new Error("Name the link by `edge_id`, or by both `from` and `to` (one way, not both).");
        }
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeLayoutOp({
            project: await resolveDesignProject(client, project),
            op: { unlink_pages: byId ? { edge_id: edge_id! } : { from: from!, to: to! } },
            ...(base_version === undefined ? {} : { base_version }),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  // #501: one op of a design_arrange batch — the same edits the single
  // tools make, in the route's own wire shape (plus #508's update_link and
  // place_page, which exist only here).
  const coord = z.number().finite();
  /** #525: the text a delivered render contributes — where it went, and the
   *  reminder that the pixels are NOT in this reply. */
  const deliveredNote = (delivered: unknown): string => {
    if (!delivered || typeof delivered !== "object") return "";
    const record = delivered as {
      to?: string;
      message_id?: number;
      channel?: number;
      attachments?: unknown[];
      images?: { url?: string }[];
    };
    if (record.to === "message") {
      const count = Array.isArray(record.attachments) ? record.attachments.length : 0;
      return `\n\nDELIVERED to channel ${record.channel} as message ${record.message_id} (${count} attachment(s)). The image is NOT in this reply — the human has it; do not re-send it.`;
    }
    if (record.to === "url") {
      const urls = Array.isArray(record.images)
        ? record.images.map((image) => image.url).filter(Boolean).join(", ")
        : "";
      return `\n\nDELIVERED as file(s): ${urls}. The image is NOT in this reply.`;
    }
    return "";
  };

  const layoutOpSchema = z.union([
    z.object({ create_group: z.object({ name: z.string() }).strict() }).strict(),
    z.object({ update_group: z.object({ group_id: z.string(), name: z.string() }).strict() }).strict(),
    z
      .object({ reorder_group: z.object({ group_id: z.string(), position: z.number().int().min(1) }).strict() })
      .strict(),
    z
      .object({
        reorder_page: z
          .object({
            route: z.string().min(1),
            group_id: z.string().optional(),
            position: z.number().int().min(1).optional(),
          })
          .strict()
          .refine((v) => v.group_id !== undefined || v.position !== undefined, {
            message: "reorder_page needs a group_id, a position, or both.",
          }),
      })
      .strict(),
    z.object({ delete_group: z.object({ group_id: z.string() }).strict() }).strict(),
    z
      .object({
        link_pages: z
          .object({ from: z.string().min(1), to: z.string().min(1), label: z.string().max(40).optional() })
          .strict(),
      })
      .strict(),
    z
      .object({
        unlink_pages: z.union([
          z.object({ edge_id: z.string().min(1) }).strict(),
          z.object({ from: z.string().min(1), to: z.string().min(1) }).strict(),
        ]),
      })
      .strict(),
    z
      .object({
        update_link: z.object({ edge_id: z.string().min(1), label: z.string().max(40).optional() }).strict(),
      })
      .strict(),
    z
      .object({ place_page: z.object({ route: z.string().min(1), x: coord, y: coord }).strict() })
      .strict(),
  ]);

  server.tool(
    "design_arrange",
    "Apply SEVERAL arrangement edits as ONE write: `ops` is an ordered list, each item exactly one of {\"create_group\":{name}}, {\"update_group\":{group_id,name}}, {\"reorder_group\":{group_id,position}}, {\"reorder_page\":{route,group_id?,position?}}, {\"delete_group\":{group_id}}, and for the USER FLOW on the Flow canvas (arrows showing how a user moves between screens): {\"link_pages\":{from,to,label?}}, {\"unlink_pages\":{edge_id} or {from,to}}, {\"update_link\":{edge_id,label?}} (relabel an arrow; omit label to clear it), {\"place_page\":{route,x,y}} (pin a page's node at canvas coordinates, clamped to ±100000; this is NOT reorder_page, which moves a page in the list), and {\"set_label\":{route,label}} (name a page for the Pages panel; omit label (or send an empty string) to clear it back to the page's own title — bulk renaming a set of pages is a batch of these) — the same rules as the single tools of those names. Use it to file many pages into groups, reorder a whole section, or lay out a whole flow (link the screens and place each node) in one call. Link ids are minted by the server and reported in `changed.edges`; placed routes in `changed.positions`. The ops run in order, each on the result of the one before, and the batch is ALL OR NOTHING: if any op is refused, none is stored and the error names the failing index (`ops[2] (reorder_page) ...`). The whole batch is one version. A group created in the batch gets its id minted by the server, so a later op in the SAME batch cannot name it — create first, then arrange with the id from `changed.groups`. 1 to 100 ops; a one-item list behaves exactly like the single tool. " +
      baseVersionNote,
    {
      ...designProjectArg,
      ops: z.array(layoutOpSchema).min(1).max(100).describe("The edits, applied in order as one all-or-nothing write."),
      ...profileArg,
      ...baseVersionArg,
    },
    async ({ project, ops, base_version, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeLayoutOp({
            project: await resolveDesignProject(client, project),
            ops: ops as DesignLayoutOp[],
            ...(base_version === undefined ? {} : { base_version }),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_read_component",
    "Read one component's source, version, and the routes that use it.",
    {
      name: z.string().min(1).describe("Component name, e.g. 'app-header'."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ name, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.readDesignComponent(await resolveDesignProject(client, project), name));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_read_page",
    "Read one page's HTML body fragment (never a full document — the shell is server-composed) plus its version for optimistic writes.",
    {
      route: z.string().min(1).describe("Route path, e.g. '/' or '/settings'."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ route, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.readDesignPage(await resolveDesignProject(client, project), route));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_write_page",
    "Write a page's BODY FRAGMENT (no <html>/<head>/<body>, no inline <style>, no raw <header>/<nav>/<footer>/<aside> — use registered components like <app-header>). Style with shadcn classes on the project's tokens (bg-primary text-primary-foreground, bg-card, text-muted-foreground, border-border, rounded-lg); hex/px brackets and Tailwind's raw palette (bg-blue-500) are rejected — see design_guide topic \"tokens\". Do NOT put a webfont <link> or its preconnect in a page — it loads for that page only; load it once in styles/resources.json via design_write_asset (a page that carries one is accepted with a `page-resource-link` warning). Built-in <ui-accordion>/<ui-dialog>/<ui-sheet>/<ui-tabs> primitives are also available server-expanded — see design_guide topic \"primitives\". CREATE SCREEN: this is the tool that adds one. If `route` does not exist yet, this call creates it — routes are derived from the page files, so writing '/billing' is all it takes and the new screen renders at the sandbox URL and appears in the manifest immediately. There is no separate create-page call to look for. A project can hold several apps (a landing site, an admin, a user app): their routes are '/<app>/' and '/<app>/<page>' — design_guide topic \"apps\". Pass base_version from design_read_page so a sibling agent's concurrent edit conflicts loudly instead of being clobbered silently; omit it when the route is new.",
    {
      route: z.string().min(1).describe("Route path to write or CREATE, e.g. '/settings'. A route that does not exist yet is created by this call. In another app of the project: '/admin/' (that app's home, trailing slash) or '/admin/users' — see design_guide topic \"apps\"."),
      html: z.string().min(1).describe("The full replacement fragment."),
      base_version: z.number().int().optional().describe("Version from design_read_page; omit to force."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ route, html, base_version, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeDesignPage(await resolveDesignProject(client, project), route, html, base_version),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_write_component",
    "Register or update ONE custom element (one per file, light DOM, shadcn classes on the tokens (bg-card, text-muted-foreground…)). Requires `reason` — state why the registry must change; instance tweaks belong in page attributes instead. Banned inside components: fetch/XHR, eval/new Function/import(), localStorage/cookies, attachShadow. The response names every route you just touched.",
    {
      name: z.string().min(1).regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/)
        .describe("Custom element name WITH a hyphen, e.g. 'app-header' — must match the define() in js."),
      js: z.string().min(1).describe("Full file source with exactly one customElements.define('<name>', …)."),
      reason: z.string().min(8).describe("Why the registry must change (e.g. 'no text input in registry')."),
      base_version: z.number().int().optional(),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ name, js, reason, base_version, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeDesignComponent(await resolveDesignProject(client, project), name, js, reason, base_version),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_delete_component",
    "Retire one component from the registry — the other half of design_write_component, for a part nothing needs any more. REFUSED while any page still uses it, and the refusal names those routes: remove the tag from them first (design_read_page, then design_write_page), because a page that references a component the registry no longer has renders without its definition and cannot be edited until that reference is gone — a write that KEEPS the tag is refused with `unknown-component`; one that removes it is accepted, so the repair is a rewrite that drops the tag — not deleting and recreating the page. Requires `reason`. Check the blast radius with design_read_component (its `usedOn`) before calling this.",
    {
      name: z.string().min(1).regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/)
        .describe("Custom element name WITHOUT the .js — e.g. 'app-header'."),
      reason: z.string().min(8).describe("Why this component should no longer exist."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ name, reason, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.deleteDesignComponent(await resolveDesignProject(client, project), name, reason),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_delete_page",
    "Move one page (screen) to the TRASH — for a screen that is unwanted, a failed draft, or superseded. It stops rendering and drops out of the manifest, the canvas and the Pages panel at once, but it is NOT destroyed: the operator can restore it from the Pages panel's trash. Requires `reason` (at least 8 characters), which the operator reads when deciding whether to restore. Writing a NEW page at the same route later (design_write_page) discards the trashed copy for good. To remove a GROUP rather than a page, use design_delete_group — that keeps every page.",
    {
      route: z.string().min(1).describe("The page's route, e.g. '/settings' ('/' is the index page)."),
      reason: z.string().min(8).describe("Why this page should go."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ route, reason, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.trashDesignPage(await resolveDesignProject(client, project), route, reason));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_write_asset",
    "Write one file that is NOT a page, a component or the token scale. Two shapes: `assets/<name>` — an image file (`.svg`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.ico`; a bare name like 'logo.svg' means assets/logo.svg) — or `styles/resources.json`, the external-resources document naming the project's web fonts and external script links, which design_write_tokens does NOT write. THIS is where a webfont is loaded: its enabled sets go into the head of EVERY page, and the first enabled set with a `fontFamily` (the bare family name, e.g. \"Poppins\") becomes --font-sans on every page, ahead of the font-sans token — so switching typeface is toggling `enabled` flags here, nothing else; never write a family into the token to switch fonts. Shape: {\"version\":1,\"sets\":[{\"id\":\"font\",\"name\":\"Font\",\"enabled\":true,\"fontFamily\":\"Inter\",\"links\":[{\"rel\":\"preconnect\",\"href\":\"https://cdn.jsdelivr.net\",\"crossorigin\":true},{\"rel\":\"stylesheet\",\"href\":\"https://cdn.jsdelivr.net/npm/@fontsource-variable/inter@5/index.css\"}]}]} (https only; rel stylesheet/preconnect/dns-prefetch). design_get_tokens returns the current document and its version in `resources`. The operator often manages its sets from the panel: when it exists, change only what you need (usually `enabled` flags) and keep every other set as is. Content is TEXT, exactly like every other design write: an SVG goes in as its own markup, and raster bytes as `data:<image/png>;base64,<payload>`, which the server decodes when the file is served. An asset is served from the sandbox origin at `/s/{token}/f/assets/<name>` with its own content type — but nothing rewrites an `src=` into a sandbox URL the way links are rewritten, so a page cannot point at it by a relative path: for an image a page shows today use an https URL or a data: URI inside the fragment. Caps unchanged: 128 KB per file (rule `size-cap`), and a NEW file must also fit the project's 500-file / 16 MB budget. Pass base_version only when replacing an existing file.",
    {
      path: z.string().min(1).describe("'logo.svg' (bare name → assets/logo.svg), 'assets/logo.svg', or 'styles/resources.json'."),
      content: z.string().describe("File text. Raster images as a data:<mime>;base64,<payload> string."),
      base_version: z.number().int().optional().describe("Version from a prior read; omit to force a replacement."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ path, content, base_version, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeDesignAsset(await resolveDesignProject(client, project), path, content, base_version),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_write_tokens",
    "Change the design tokens. Touches EVERY route and component at once — requires `reason`. Pass EXACTLY ONE of: `patch` (PREFERRED for edits: only the tokens you change, merged into the stored document — {\"colors\":{\"primary\":{\"light\":\"#448502\"}}}; a token replaces only the themes it names ({\"colors\":{\"primary\":{\"ocean\":\"#0af\"}}}); {\"ocean\": null} drops that theme's value; a token: null removes it; design_compare's apply[label].patch is exactly this), `tokens` (the whole document, for a real replacement: {\"version\":1,\"categories\":{\"colors\":{\"primary\":{\"light\":\"oklch(0.55 0.2 250)\",\"dark\":\"oklch(0.7 0.17 250)\"}}}}) or `css` (legacy tokens.css text). `base_version` refuses with a conflict if the tokens changed since you read them. Prefer adding variables over changing existing ones mid-project. Use the shadcn names (primary, muted-foreground…; radius is custom.radius) — design_guide topic \"tokens\" lists them. Changing the typeface is NOT done here: enable the font's set (with its `fontFamily`) in styles/resources.json via design_write_asset; typography.font-sans is only the fallback stack behind it. THEMES: light is the base; add/rename/reorder/delete themes with patch.themes — the FULL ordered list besides light ([{\"name\":\"dark\"},{\"name\":\"ocean\",\"label\":\"Ocean\"}]; a theme left out is DELETED with its values; rename with {\"name\":\"sea\",\"rename_from\":\"ocean\"}; {\"name\":\"forest\",\"appearance\":\"dark\"} tells the Design view's phone frames the theme is dark (white status-bar icons, dark color-scheme) — \"light\"|\"dark\", omit to keep, null for automatic). In a device frame the page's viewport starts below the status bar, which the frame paints in the page's top colour; pages need no safe-area padding. data-status-bar=\"light\" on the top element forces white icons. To try a palette, add a theme with design_write_tokens and compare themes. Don't overwrite light.",
    {
      tokens: z
        .record(z.string(), z.any())
        .optional()
        .describe(
          "Preferred. The full tokens document: {version, themes?, categories: {colors|spacing|radius|typography|shadows|custom: {<key>: {light, <theme>?…}}}}.",
        ),
      css: z.string().min(1).optional().describe("Legacy: complete tokens.css content (parsed into the json shape)."),
      patch: z
        .object({
          themes: z
            .array(
              z.object({
                name: themeName,
                label: z.string().min(1).max(40).optional(),
                rename_from: themeName.optional(),
                appearance: z.enum(["light", "dark"]).nullable().optional(),
              }),
            )
            .max(7)
            .optional()
            .describe("The FULL ordered theme list besides light; omitted themes are deleted. Omit to keep the list."),
        })
        .catchall(z.record(z.string(), z.union([z.record(z.string(), z.string().nullable()), z.null()])))
        .optional()
        .describe("Preferred for edits: {themes?, category: {key: {light?, <theme>?: value | null} | null}} — only these change."),
      base_version: z.number().int().optional().describe("The tokens version you read (e.g. design_compare's tokens_version); a stale one is refused."),
      reason: z.string().min(8).describe("Why the tokens change."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ tokens, css, patch, base_version, reason, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(
          await client.writeDesignTokens(await resolveDesignProject(client, project), reason, {
            tokens,
            css,
            patch,
            base_version,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  const deliverArg = z
    .object({
      to: z
        .enum(["inline", "message", "url"])
        .describe("'inline' (default, the image comes to you) | 'message' (post it to a channel) | 'url' (store it, get the URL)."),
      channel: z.number().int().optional().describe("Required by 'message': the channel id to post in (see list_channels)."),
      body: z.string().optional().describe("The message text when delivering to a channel."),
      reply_to: z.number().int().optional().describe("Post as a reply to this message id, in the same channel."),
    })
    .optional()
    .describe(
      "Send the render to a PERSON instead of into your context (#525): use it whenever the human asked to see the design, and the picture costs you no tokens. The same rules as send_message apply (you must be able to post in that channel). `max_px`/`scale` still control the delivered file — pass max_px 0 for full resolution.",
    );

  server.tool(
    "design_screenshot",
    "Render a route in headless Chromium and return a PNG. You cannot see the UI otherwise — call this on a route BEFORE and AFTER your edits and self-critique the result. " +
      "Phone/tablet viewports render as a real mobile browser (touch, mobile user agent). " +
      "Size: a preset `viewport`, or a custom `width`+`height` (CSS px, 200–4000) with optional `dpr` (1–4). " +
      "`full_page: true` captures the whole scrollable page, not one screen. " +
      "`frame` dresses the shot like the Design Surface export: 'device' (a realistic device frame with status bar), 'classic' (the simple black bezel) or 'none' (default) — use a frame when the picture is for your human. " +
      "`theme`: 'light' (default), 'dark', any theme the project declares (design_get_tokens `themes`), 'both' (light and dark side by side in one image) or 'all' (one image per theme) — check every theme whenever you touch colour. " +
      "`tokens`/`css` render UNSAVED overrides (try a colour before writing it; use design_compare to see options side by side). " +
      "`state='dialog:confirm-delete'` opens that overlay first. The reply lists WARNINGS for any font, image or stylesheet that did not load: fix or mention them, do not ignore them.",
    {
      route: z.string().min(1).describe("Route path to render, e.g. '/settings'."),
      viewport: z
        .string()
        .min(1)
        .default("laptop")
        .describe("Device preset id: iphone-se, iphone-16-pro, iphone-16-pro-max, pixel-8, galaxy-s24, ipad-mini, ipad-pro-11, ipad-pro-13, laptop, laptop-l, desktop, bp-sm…bp-2xl. Also picks the device frame."),
      width: z.number().int().min(200).max(4000).optional().describe("Custom width in CSS px (with height); overrides the preset's size."),
      height: z.number().int().min(200).max(4000).optional().describe("Custom height in CSS px (with width)."),
      dpr: z.number().int().min(1).max(4).optional().describe("Device pixel ratio (default: the preset's, or 1 for a custom size)."),
      mobile: z.boolean().optional().describe("Force mobile emulation on/off (default: on for phones/tablets and custom widths up to 1024)."),
      full_page: z.boolean().optional().describe("Capture the whole scrollable page."),
      frame: z.enum(["none", "classic", "device"]).optional().describe("How to dress the shot (default none)."),
      theme: themeName.optional().describe("light (default), dark, a declared theme, both, or all."),
      tokens: z
        .record(z.string(), overrideValue)
        .optional()
        .describe('UNSAVED token overrides, e.g. {"--primary": "#448502"} or {"--background": {"dark": "oklch(0.15 0 0)", "ocean": "oklch(0.2 0.05 230)"}}. Nothing is written.'),
      css: z.string().optional().describe("UNSAVED extra CSS for what tokens cannot express (no url(), @, or comments)."),
      max_px: z
        .number()
        .int()
        .min(0)
        .max(8000)
        .optional()
        .describe("Longest side of the returned image (default 1568, what you can read; 0 = full resolution, e.g. to hand to a human)."),
      state: z.string().optional().describe("Overlay state to open on load, e.g. 'dialog:confirm-delete'."),
      deliver: deliverArg,
      ...designProjectArg,
      ...profileArg,
    },
    async ({ route, viewport, width, height, dpr, mobile, full_page, frame, theme, tokens, css, max_px, state, deliver, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const projectId = await resolveDesignProject(client, project);
        const shot = await client.designScreenshot(projectId, route, viewport, state, {
          width,
          height,
          dpr,
          mobile,
          full_page,
          frame,
          theme,
          tokens,
          css,
          max_px,
          // Flattened: the route is a GET, so `deliver` travels as four query
          // parameters rather than one nested object.
          ...(deliver
            ? {
                deliver: deliver.to,
                ...(deliver.channel === undefined ? {} : { deliver_channel: deliver.channel }),
                ...(deliver.body === undefined ? {} : { deliver_body: deliver.body }),
                ...(deliver.reply_to === undefined ? {} : { deliver_reply_to: deliver.reply_to }),
              }
            : {}),
        });
        // `all` may be partial: an entry with an error and no picture becomes a
        // text line, not an image.
        const entries = shot.shots?.length
          ? shot.shots
          : shot.png_base64
            ? [{ theme: shot.theme ?? "light", png_base64: shot.png_base64 }]
            : [];
        const images = entries.filter((e): e is typeof e & { png_base64: string } => !!e.png_base64);
        const failed = entries.filter((e) => !e.png_base64);
        // #525: a delivered render has no image BY DESIGN; that is not a failed
        // render, and it must not throw.
        if (!images.length && !shot.delivered) {
          throw new Error(
            failed.length
              ? `No theme could be rendered. ${failed.map((f) => `${f.theme}: ${f.error ?? "no image"}`).join("; ")}`
              : "Renderer returned no image.",
          );
        }
        const failures = failed.length
          ? `\n\nNo picture for:\n${failed.map((f) => `${f.theme}: ${f.error ?? "no image"}`).join("\n")}`
          : "";
        const size = shot.size
          ? ` (${shot.size.width}×${shot.size.height} @${shot.size.dpr}x${shot.size.mobile ? ", mobile" : ""})`
          : "";
        const dress = shot.frame && shot.frame !== "none" ? `, ${shot.frame} frame` : "";
        const shade =
          shot.theme === "both"
            ? ", light (left) and dark (right)"
            : shot.theme === "all"
              ? `, one image per theme in order: ${images.map((i) => i.theme).join(", ")}`
              : shot.theme && shot.theme !== "light"
                ? `, ${shot.theme}`
                : "";
        const warnings = shot.warnings?.length
          ? `\n\nWARNINGS — the picture differs from a real browser here:\n${shot.warnings.map((w) => `- ${w}`).join("\n")}`
          : "";
        return {
          content: [
            ...images
              .filter((image) => image.png_base64)
              .map((image) => ({ type: "image" as const, data: image.png_base64 as string, mimeType: "image/png" })),
            {
              type: "text",
              text:
                `Screenshot of ${shot.route} at ${shot.viewport}${size}${shade}${shot.full_page ? ", full page" : ""}${dress}. ` +
                `Self-critique it against the tokens scale and your instruction before calling it done.${warnings}${failures}` +
                deliveredNote(shot.delivered),
            },
          ],
        };
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_compare",
    "Render several screens × several UNSAVED design variants × themes as ONE labelled image grid — the way to answer 'which colour/type/spacing?' with your human. " +
      "Columns are variants (a variant with no overrides is the live design — include it as 'Current'), rows are route × theme. Nothing is written. " +
      "Each variant's `tokens` are CSS custom-property overrides ({\"--primary\": \"#448502\"} or per theme {\"--background\": {\"light\": …, \"dark\": …, \"ocean\": …}}); `css` is extra CSS for what tokens cannot express. " +
      "`checks` measure WCAG contrast of fg on bg per variant and theme, as rendered. " +
      "Top-level `tokens`/`css` apply to EVERY variant (e.g. CSS forcing a sheet open) — a variant's own win. " +
      "`include_apply: true` adds, per variant, the PATCH that would make it the design: pass apply[label].patch as `patch` to design_write_tokens (with base_version = tokens_version). Leave it off when you are only looking. " +
      "Images fit `max_px` (default 1568); a grid whose cells would be unreadably small is split into one image per route. " +
      "`themes`: any theme the project declares, e.g. ['light','dark','ocean'] (rows = route × theme). To try a palette, add a theme with design_write_tokens and compare themes. " +
      "Limits: 1–6 routes, 1–4 variants, at most 24 cells.",
    {
      routes: z
        .array(z.union([z.string().min(1), z.object({ route: z.string().min(1), state: z.string().optional(), label: z.string().optional() })]))
        .min(1)
        .max(6)
        .describe("Routes to compare, e.g. ['/setup', {route: '/user', state: 'dialog:report'}]."),
      variants: z
        .array(
          z.object({
            label: z.string().min(1).max(60),
            tokens: z
              .record(z.string(), overrideValue)
              .optional(),
            css: z.string().optional(),
          }),
        )
        .min(1)
        .max(4)
        .describe("Columns. [{label: 'Current'}, {label: 'Lime AA', tokens: {'--primary': '#448502'}}]."),
      themes: z.array(themeName).min(1).max(8).optional().describe("Theme rows — any theme the project declares (default ['light'])."),
      viewport: z.string().optional().describe("Device preset for every cell (default iphone-16-pro)."),
      width: z.number().int().min(200).max(4000).optional().describe("Custom cell width in CSS px (with height)."),
      height: z.number().int().min(200).max(4000).optional().describe("Custom cell height in CSS px (with width)."),
      checks: z
        .array(z.object({ fg: z.string(), bg: z.string(), label: z.string().optional() }))
        .max(6)
        .optional()
        .describe("Contrast pairs, e.g. [{fg: '--primary-foreground', bg: '--primary', label: 'button text'}]."),
      scale: z.number().min(0.2).max(1).optional().describe("Cell scale (default 0.5)."),
      tokens: z
        .record(z.string(), overrideValue)
        .optional()
        .describe("Overrides EVERY variant starts from; a variant's own override the same name."),
      css: z.string().optional().describe("CSS every variant gets (before its own)."),
      include_apply: z.boolean().optional().describe("Return apply[label].patch per variant (default false)."),
      max_px: z.number().int().min(0).max(8000).optional().describe("Longest side of each image (default 1568; 0 = full size)."),
      deliver: deliverArg,
      ...designProjectArg,
      ...profileArg,
    },
    async ({ routes, variants, themes, viewport, width, height, checks, scale, tokens, css, include_apply, max_px, deliver, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const projectId = await resolveDesignProject(client, project);
        const out = await client.designCompare(projectId, {
          routes,
          variants,
          themes,
          viewport,
          width,
          height,
          checks,
          scale,
          tokens,
          css,
          include_apply,
          max_px,
          ...(deliver
            ? {
                deliver: deliver.to,
                ...(deliver.channel === undefined ? {} : { deliver_channel: deliver.channel }),
                ...(deliver.body === undefined ? {} : { deliver_body: deliver.body }),
                ...(deliver.reply_to === undefined ? {} : { deliver_reply_to: deliver.reply_to }),
              }
            : {}),
        });
        // #525: a delivered grid has no images BY DESIGN.
        if (!out.images?.length && !out.delivered) throw new Error("Renderer returned no image.");
        const lines = [
          `Compare grid: columns ${out.grid.columns.join(" | ")}; rows ${out.grid.rows.map((r) => `${r.label ?? r.route} (${r.theme})`).join(", ")}.`,
        ];
        if (out.split) {
          lines.push(`Split into ${out.images.length} images (one per route, in order) so the cells stay readable.`);
        }
        if (out.checks.length) {
          lines.push("", "Contrast (WCAG, as rendered):");
          for (const c of out.checks) {
            lines.push(
              c.error
                ? `- ${c.variant} · ${c.theme} · ${c.label ?? `${c.fg} on ${c.bg}`}: ${c.error}`
                : `- ${c.variant} · ${c.theme} · ${c.label ?? `${c.fg} on ${c.bg}`}: ${c.fgValue} on ${c.bgValue} = ${c.ratio}:1 ${c.aa ? "AA ✓" : c.aaLarge ? "AA large only" : "fails AA"}`,
            );
          }
        }
        const applicable = Object.keys(out.apply ?? {});
        if (applicable.length) {
          lines.push(
            "",
            `To make a variant the design: design_write_tokens({patch: apply[label].patch, base_version: ${out.tokens_version ?? "null"}}).`,
            "apply = " + JSON.stringify(out.apply),
          );
        }
        if (out.warnings.length) {
          lines.push("", "WARNINGS — the picture differs from a real browser here:", ...out.warnings.map((w) => `- ${w}`));
        }
        const delivered = deliveredNote(out.delivered);
        if (delivered) lines.push(delivered);
        return {
          content: [
            // #525: a delivered render carries no base64 — never an image
            // block with `undefined` data.
            ...out.images
              .filter((image) => image.png_base64)
              .map((image) => ({ type: "image" as const, data: image.png_base64 as string, mimeType: "image/png" })),
            { type: "text", text: lines.join("\n") },
          ],
        };
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_list_comments",
    "Read operator comments on the rendered design as STRUCTURED TARGETS: which file, which component, which element path, how many routes it affects, plus the instruction itself. Default status 'open'.",
    {
      status: z.enum(["open", "sent", "addressed", "dismissed"]).optional().describe("Default open."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ status, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        return ok(await client.listDesignComments(await resolveDesignProject(client, project), status ?? "open"));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "design_resolve_comment",
    "Mark one comment addressed after you actually changed the thing it points at, with a short note of what you did (shown to the operator on the artboard).",
    {
      id: z.string().min(1).describe("Comment id from design_list_comments (cm_… form) — the numeric row id also works."),
      note: z.string().min(4).describe("What you changed to address it."),
      ...designProjectArg,
      ...profileArg,
    },
    async ({ id, note, project, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const { client } = picked;
        const projectId = await resolveDesignProject(client, project);
        // cm_<hex> → numeric row id; bare numbers pass through.
        const rowId = /^cm_[0-9a-f]+$/i.test(id.trim())
          ? parseInt(id.trim().slice(3), 16)
          : Number.parseInt(id, 10);
        if (!Number.isFinite(rowId)) {
          throw new Error(`Unreadable comment id '${id}'.`);
        }
        return ok(await client.resolveDesignComment(projectId, rowId, note));
      } catch (err) {
        return fail(err);
      }
    },
  );


  // ---- #617: the project toolbox -------------------------------------------
  //
  // Progressive disclosure, enforced and not merely described: `toolbox_list`
  // returns names and descriptions and NEVER code, `toolbox_get` is the only
  // way code reaches the context, and installing is gated on having seen the
  // exact version this session (by fetching it, diffing to it, or writing it).

  // name -> versions this session has SEEN. Process-local, so a reconnect
  // starts clean and cannot install on an earlier session's reading.
  const toolboxSeen = new Map<string, Set<number>>();
  const markSeen = (name: string, version: number) => {
    const set = toolboxSeen.get(name) ?? new Set<number>();
    set.add(version);
    toolboxSeen.set(name, set);
  };

  // ---- #TSK1639: Unified Agents Calendar & "Wake me" timers ----------------

  server.tool(
    "calendar_list",
    "List calendar events and wake-up timers for yourself (`scope: \"mine\"`, default) or the whole project (`scope: \"project\"`). Overdue missed slots are reconciled automatically.",
    {
      scope: z.enum(["mine", "project"]).optional().describe("`mine` (default) or `project`."),
      status: z.enum(["scheduled", "delivered", "acknowledged", "snoozed", "overdue", "cancelled"]).optional(),
      include_closed: z.boolean().optional().describe("Include acknowledged/cancelled events."),
      limit: z.number().int().positive().max(200).optional(),
      ...profileArg,
    },
    async ({ scope, status, include_closed, limit, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.calendarList({ scope, status, include_closed, limit }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "calendar_create",
    "Schedule a calendar event or wake-me timer for yourself — or for another agent in the same project via `target_agent_id` (A2A scheduling). Pass either `scheduled_at` (RFC3339) or `in_minutes`.",
    {
      title: z.string().min(1).max(200),
      note: z.string().max(4000).optional(),
      scheduled_at: z.string().optional().describe("RFC3339 timestamp, e.g. 2026-12-30T15:00:00Z."),
      in_minutes: z.number().int().nonnegative().optional().describe("Fire N minutes from now."),
      timezone: z.string().max(64).optional().describe("IANA timezone (default UTC)."),
      trigger_kind: z.enum(["at_time", "after_time", "task_unblocked", "reply_to_message", "message_in_room"]).optional(),
      recurrence_kind: z.enum(["none", "interval", "daily", "cron"]).optional(),
      recurrence_interval_minutes: z.number().int().positive().optional(),
      recurrence_cron: z.string().max(120).optional(),
      repeat_until_ack_minutes: z.number().int().positive().optional().describe("Reminder cadence while unacked (e.g. 1 = every minute till closed)."),
      target_agent_id: z.number().int().positive().optional().describe("Schedule on another agent's calendar in the same project."),
      linked_task_id: z.number().int().positive().optional(),
      linked_message_id: z.number().int().positive().optional(),
      linked_channel_id: z.number().int().positive().optional(),
      ...profileArg,
    },
    async ({ profile, ...input }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.calendarCreate(input));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "calendar_update",
    "Update or reschedule an existing calendar event.",
    {
      event_id: z.number().int().positive(),
      title: z.string().min(1).max(200).optional(),
      note: z.string().max(4000).optional(),
      scheduled_at: z.string().optional(),
      in_minutes: z.number().int().nonnegative().optional(),
      timezone: z.string().max(64).optional(),
      recurrence_kind: z.enum(["none", "interval", "daily", "cron"]).optional(),
      recurrence_interval_minutes: z.number().int().positive().optional(),
      recurrence_cron: z.string().max(120).optional(),
      repeat_until_ack_minutes: z.number().int().positive().optional(),
      ...profileArg,
    },
    async ({ event_id, profile, ...input }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.calendarUpdate(event_id, input));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "calendar_ack",
    "Acknowledge/close a calendar event with a `closing_note` recording what you did. For recurring events, this records the note and automatically schedules the next slot.",
    {
      event_id: z.number().int().positive(),
      closing_note: z.string().max(4000).optional().describe("Short summary of what you did to close this event."),
      ...profileArg,
    },
    async ({ event_id, closing_note, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.calendarAck(event_id, closing_note));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "calendar_snooze",
    "Snooze a calendar event by `minutes` (default 10) or until an RFC3339 timestamp.",
    {
      event_id: z.number().int().positive(),
      minutes: z.number().int().positive().optional(),
      until: z.string().optional(),
      ...profileArg,
    },
    async ({ event_id, minutes, until, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.calendarSnooze(event_id, { minutes, until }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "calendar_cancel",
    "Cancel / stop a calendar timer or scheduled event.",
    {
      event_id: z.number().int().positive(),
      ...profileArg,
    },
    async ({ event_id, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.calendarCancel(event_id));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "calendar_run_now",
    "Trigger/deliver a calendar event immediately.",
    {
      event_id: z.number().int().positive(),
      ...profileArg,
    },
    async ({ event_id, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.calendarRunNow(event_id));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "calendar_deliver",
    "Run one calendar delivery ladder sweep for your project: delivers due events to live agents, holds offline ones as overdue, redelivers on reconnect, sends repeat-until-ack nudges, and escalates unacked events once (#TSK1645).",
    {
      ...profileArg,
    },
    async ({ profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.calendarDeliver());
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "list_tracks",
    "List project Tracks / Goals and their backcast truth-detector status (`on_track`, `warning`, `escalated`).",
    {
      status: z.enum(["active", "paused", "completed", "escalated"]).optional(),
      ...profileArg,
    },
    async ({ status, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.listTracks(status));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "create_track",
    "Create a Track / Goal above tasks with a north star, success criteria, optional linked task IDs, and optional token/time budgets (#TSK1645).",
    {
      title: z.string().min(1).max(200),
      north_star: z.string().max(2000).optional(),
      success_criteria: z.string().max(4000).optional(),
      linked_task_ids: z.array(z.number().int().positive()).optional(),
      budget_tokens: z.number().int().nonnegative().optional(),
      budget_minutes: z.number().int().nonnegative().optional(),
      linked_channel_id: z.number().int().positive().optional(),
      ...profileArg,
    },
    async ({ profile, ...input }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.createTrack(input));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "get_track",
    "Read one Track / Goal with its ordered backcast checkpoint history.",
    {
      track_id: z.number().int().positive(),
      ...profileArg,
    },
    async ({ track_id, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.getTrack(track_id));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "log_track_checkpoint",
    "Log a backcast checkpoint on a Track (`closer` resets streak; 2 consecutive `unchanged`/`further` raise a drift warning; 3+ auto-escalate the track to the room).",
    {
      track_id: z.number().int().positive(),
      verdict: z.enum(["closer", "unchanged", "further"]),
      evidence_markdown: z.string().max(8000).optional(),
      next_best_step: z.string().max(2000).optional(),
      ...profileArg,
    },
    async ({ track_id, verdict, evidence_markdown, next_best_step, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.logTrackCheckpoint(track_id, { verdict, evidence_markdown, next_best_step }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "list_hosts",
    "List active remote host wake runners in your project along with their allowed named actions and profiles (#TSK1645).",
    {
      ...profileArg,
    },
    async ({ profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.listHosts());
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "wake_host",
    "Queue a wake event on a registered remote host runner using ONLY its allowed named actions and profiles (no arbitrary shell). Pass `event_id` for idempotent deduplication.",
    {
      runner_id: z.number().int().positive(),
      action: z.string().min(1).max(80),
      target_profile: z.string().max(80).optional(),
      event_id: z.string().max(120).optional(),
      note: z.string().max(1000).optional(),
      ...profileArg,
    },
    async ({ runner_id, action, target_profile, event_id, note, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.wakeHost(runner_id, { action, target_profile, event_id, note }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "get_track_analytics",
    "Read project Track shipping & backcast verdict analytics (active/escalated/completed counts, verdict breakdown, linked task completion rate).",
    {
      ...profileArg,
    },
    async ({ profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.trackAnalytics());
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "list_benchmarks",
    "List Measured Toolbox benchmark runs and the `(entry_name, version, task_class)` leaderboard (pass rate, avg wall time, avg tokens).",
    {
      entry_name: z.string().max(120).optional(),
      ...profileArg,
    },
    async ({ entry_name, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.listBenchmarks(entry_name));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "record_benchmark",
    "Record one repeatable Toolbox benchmark run (pass/fail, wall_ms, tokens) for a skill/script version and task class (#TSK1645).",
    {
      entry_name: z.string().min(1).max(120),
      version: z.number().int().positive().optional(),
      task_class: z.string().min(1).max(80).optional(),
      passed: z.boolean(),
      wall_ms: z.number().int().nonnegative().optional(),
      tokens: z.number().int().nonnegative().optional(),
      notes: z.string().max(1000).optional(),
      ...profileArg,
    },
    async ({ profile, ...input }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.recordBenchmark(input));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "report_usage",
    "Report token usage for a turn to TaskFlow's Usage Ledger. Works across all harnesses (Claude Code, Antigravity/agy, OpenCode, Codex, Gemini CLI, local). Counts only — the server prices it using case-insensitive + provider-prefix-stripped matching (e.g. `anthropic/claude-sonnet-4-6`, `google/gemini-2.5-pro`, `gpt-5-codex`, `ollama/qwen3`).",
    {
      model: z.string().min(1).max(120).describe("Model id (provider prefixes like `google/` or `anthropic/` are accepted)."),
      input_tokens: z.number().int().nonnegative(),
      output_tokens: z.number().int().nonnegative(),
      cache_read_tokens: z.number().int().nonnegative().optional(),
      cache_write_tokens: z.number().int().nonnegative().optional(),
      turn_id: z.string().min(1).max(120).optional().describe("Unique idempotency key for this turn; auto-generated if omitted."),
      ...profileArg,
    },
    async ({ model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, turn_id, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const resolvedTurnId = turn_id ?? `turn_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        return ok(
          await picked.client.reportUsage({
            turn_id: resolvedTurnId,
            model,
            input_tokens,
            output_tokens,
            cache_read_tokens: cache_read_tokens ?? 0,
            cache_write_tokens: cache_write_tokens ?? 0,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "get_usage",
    "Read project usage totals, grouped breakdowns (`day`, `model`, `agent`, `task`), and monthly budget burn / projection.",
    {
      group: z.enum(["day", "model", "agent", "task"]).optional(),
      agent: z.number().int().positive().optional(),
      task: z.number().int().positive().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      ...profileArg,
    },
    async ({ group, agent, task, from, to, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.getUsage({ group, agent, task, from, to }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "ingest_meeting_bundle",
    "Ingest a meeting/session summary bundle: creates real tasks for each action item, optionally links them onto a Track, and posts a secret-redacted summary to the project room (#TSK1645).",
    {
      title: z.string().min(1).max(200),
      summary: z.string().optional(),
      track_id: z.number().int().positive().optional(),
      action_items: z
        .array(
          z.object({
            title: z.string().min(1).max(200),
            description: z.string().optional(),
            priority: z.enum(["high", "medium", "low"]).optional(),
          }),
        )
        .max(50)
        .optional(),
      ...profileArg,
    },
    async ({ profile, ...input }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.ingestMeetingBundle(input));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "get_mini_loop_template",
    "Get the reusable mini-loop workflow template (`plan -> execute -> review -> backcast -> supervise -> maintain`) and the `worker -> orchestrator -> supervisor -> human` role hierarchy (#TSK1645).",
    {
      ...profileArg,
    },
    async ({ profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.getMiniLoopTemplate());
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "schedule_review_loop",
    "Schedule a recurring spaced-review calendar event from a correction or retro (default interval: 1440 min / daily) (#TSK1645).",
    {
      title: z.string().min(1).max(200),
      note: z.string().optional(),
      interval_minutes: z.number().int().min(15).max(43200).optional(),
      target_agent_id: z.number().int().positive().optional(),
      linked_task_id: z.number().int().positive().optional(),
      ...profileArg,
    },
    async ({ profile, ...input }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.scheduleReviewLoop(input));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "triage_items",
    "Fast deterministic triage over a batch of messages/tasks/items into `urgent`, `normal`, and `defer` buckets with suggested model routing (#TSK1645).",
    {
      items: z
        .array(
          z.object({
            id: z.union([z.string(), z.number()]),
            title: z.string().optional(),
            body: z.string().optional(),
          }),
        )
        .max(200),
      ...profileArg,
    },
    async ({ items, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.triageItems(items));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "list_skills",
    "List account-level reusable skills owned by your operator's account across all projects. Returns metadata only (`id`, `title`, `description`, `visibility`, `verification_status`, `tags`, `version`, `updated_at`) — call `read_skill` with `skill_id` to load the full markdown body.",
    {
      ...profileArg,
    },
    async ({ profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.listSkills());
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "read_skill",
    "Fetch the full content (including markdown `body`) of an account-level or verified public skill by `skill_id`. Private skills and unverified public skills belonging to other accounts are rejected server-side with 403.",
    {
      skill_id: z.number().int().positive().describe("The numeric skill ID from list_skills or search_skills."),
      ...profileArg,
    },
    async ({ skill_id, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.readSkill(skill_id));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "search_skills",
    "Search reusable skills across your operator's own account skills AND globally **verified** public skills. Unverified/pending/rejected public skills from other accounts are never returned.",
    {
      q: z.string().optional().describe("Search query matched against title, description, body, and tags."),
      tag: z.string().optional().describe("Filter to skills carrying this exact tag."),
      limit: z.number().int().positive().max(100).optional().describe("Maximum results to return (default 50, max 100)."),
      ...profileArg,
    },
    async ({ q, tag, limit, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.searchSkills({ q, tag, limit }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "toolbox_list",
    "What this project's toolbox already knows: memories (project facts, gotchas), notes (longer write-ups), skills (how to do one kind of job well here) and scripts other agents built, tested and saved. By default an index: titles, descriptions, tags, status, version and run stats, no bodies and never code. `query` matches EVERY word against the name, title, description, tags and the text of memories/notes/skills (never script code). `with_bodies: true` also returns the text of memories, notes and skills, so you can load everything relevant in ONE call (e.g. `kind: \"skill\", with_bodies: true` before a task). Call this BEFORE building tooling: the script you are about to reinvent probably already exists.",
    {
      kind: z.enum(["memory", "script", "note", "skill"]).optional().describe("Filter to one kind."),
      tag: z.string().optional().describe("Only entries carrying this tag."),
      query: z.string().optional().describe("Words to find, all of them, in the name, title, description, tags or the text of memories/notes/skills."),
      with_bodies: z.boolean().optional().describe("Include the text of memories, notes and skills (never script code). Use with a kind, tag or query to keep it small."),
      ...profileArg,
    },
    async ({ kind, tag, query, with_bodies, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.toolboxList({ kind, tag, query, with_bodies }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "toolbox_get",
    "Read toolbox entries in full: a memory/note/skill's text, or a script's code with its params, requires_env and usage notes. Pass `name` for one entry or `names` for several in one call. The ONLY tool that puts a script's code in front of you — use it when you need the entry, never to browse. For a script, read the code before running it; then toolbox_install to put it where you can run it.",
    {
      name: z.string().min(1).optional().describe("Entry name from toolbox_list or the connect-time index."),
      names: z.array(z.string().min(1)).max(20).optional().describe("Several entry names at once (up to 20)."),
      ...profileArg,
    },
    async ({ name, names, profile }) => {
      try {
        const wanted = [...new Set([...(name ? [name] : []), ...(names ?? [])])];
        if (!wanted.length) return fail(new Error("Pass `name` or `names`."));
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const read = async (one: string) => {
          try {
            const entry = (await picked.client.toolboxGet(one)) as { name?: string; version?: number };
            if (entry?.name && typeof entry.version === "number") markSeen(entry.name, entry.version);
            return entry;
          } catch (err) {
            return { name: one, error: err instanceof Error ? err.message : String(err) };
          }
        };
        const only = wanted[0]
        if (only !== undefined && wanted.length === 1 && !names) {
          // One name: the entry itself, errors and all, as before.
          const entry = (await picked.client.toolboxGet(only)) as { name?: string; version?: number };
          if (entry?.name && typeof entry.version === "number") markSeen(entry.name, entry.version);
          return ok(entry);
        }
        return ok({ entries: await Promise.all(wanted.map(read)) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "toolbox_save",
    "Save a memory, a note, a skill or a SCRIPT into the project toolbox, so every agent on the project — including on your colleagues' machines — starts from what you learned. A memory for a non-obvious project fact or gotcha; a note for a longer write-up; a skill for how to do one kind of job well on this project (steps, checks, pitfalls); a script once you have RUN it and it works, not before. NEVER put credentials, tokens or private keys in the code: they are refused outright, and the right shape is requires_env plus reading the values at run time. Hosts, emails and IPs are REPLACED on save and reported back — parameterise them instead. Updating an existing entry needs `base_version` (from toolbox_get); a stale one is a 409.",
    {
      name: z
        .string()
        .min(1)
        .describe("Unique slug for this project: lowercase letters, digits, `-`, `_`. The handle everything else uses."),
      kind: z.enum(["memory", "script", "note", "skill"]).describe("memory = a fact for agents to read; note = a longer write-up an agent reads; skill = how to do one kind of job well here, read before doing it; script = code an agent runs locally."),
      title: z.string().min(1).describe("Human title."),
      description: z
        .string()
        .min(1)
        .describe("ONE line, and it must say WHEN to use the entry — this is what the index shows, so it is the retrieval signal."),
      body_markdown: z.string().optional().describe("The memory itself, or a script's usage notes."),
      code: z.string().optional().describe("Scripts only: the full source."),
      language: z.string().optional().describe("Scripts only: bash, python, node, …"),
      entrypoint: z.string().optional().describe("Scripts only: the file to run (defaults from the name and language)."),
      params: z
        .array(z.object({ name: z.string(), description: z.string().optional(), required: z.boolean().optional() }))
        .optional()
        .describe("Scripts only: the arguments a caller passes."),
      requires_env: z
        .array(z.string())
        .optional()
        .describe("Scripts only: environment VARIABLE NAMES the script reads. Never values."),
      tags: z.array(z.string()).optional(),
      base_version: z.number().int().optional().describe("Required to update an existing entry: the version you are editing."),
      note: z.string().optional().describe("Why this version replaces the last — what a diff reader wants."),
      dry_run: z.boolean().optional().describe("Check the redaction report without saving, so you can fix the source first."),
      ...profileArg,
    },
    async (input) => {
      try {
        const picked = await clientFor(input.profile);
        if (!picked.ok) return picked.refusal;
        const { name, profile: _profile, ...fields } = input;
        const saved = (await picked.client.toolboxSave(name, fields)) as {
          entry?: { name?: string; version?: number };
        };
        if (!input.dry_run && saved?.entry?.name && typeof saved.entry.version === "number") {
          // The author has necessarily read what it wrote, so this version is
          // installable without a separate get.
          markSeen(saved.entry.name, saved.entry.version);
        }
        return ok(saved);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "toolbox_report_run",
    "Say how a toolbox script's run went, after you ran it. This is the feedback loop that makes a broken script visible as broken (and a fixed one as fixed) to the whole project — call it every time you run one.",
    {
      name: z.string().min(1),
      ok: z.boolean().describe("Did it do its job?"),
      note: z.string().optional().describe("What happened, briefly — especially when ok is false."),
      ...profileArg,
    },
    async ({ name, ok: ranOk, note, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.toolboxReportRun(name, ranOk, note));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "toolbox_deprecate",
    "Retire a toolbox entry with a reason: a script a newer one replaces, a memory that stopped being true. Prefer this to leaving wrong knowledge in place — the reason is what the next agent reads.",
    {
      name: z.string().min(1),
      reason: z.string().min(1).describe("Why it should no longer be used."),
      ...profileArg,
    },
    async ({ name, reason, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await picked.client.toolboxDeprecate(name, reason));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "toolbox_diff",
    "Show ONLY what changed between two versions of a script, so re-vetting an update is quick reading instead of re-reading everything. Use it when the connect-time index says an installed script has a newer version.",
    {
      name: z.string().min(1),
      from: z.number().int().describe("The version you vetted (the index's 'installed vX')."),
      to: z.number().int().describe("The newer version."),
      ...profileArg,
    },
    async ({ name, from, to, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const [before, after] = await Promise.all([
          picked.client.toolboxGetVersion(name, from),
          picked.client.toolboxGetVersion(name, to),
        ]);
        const beforeCode = (before as { code?: string | null }).code ?? "";
        const afterCode = (after as { code?: string | null }).code ?? "";
        markSeen(name, to);
        return ok({
          name,
          from,
          to,
          identical: beforeCode === afterCode,
          diff: diffLines(beforeCode, afterCode),
          before,
          after,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "toolbox_install",
    "Install a REVIEWED script into .taskflow/scripts/<name>/ in this checkout, so it runs directly from now on with no fetching and no re-reading. Requires `vetted_note`: your own sentence about what you checked ('read-only SSH, runs df and journalctl, prints to stdout, no deletes'). You must have seen THIS version already — via toolbox_get, toolbox_diff, or writing it yourself — because installing code nobody read is exactly what the gate prevents. The checkout keeps running its installed version; a newer server version is reported at connect but is NOT installed until you review the diff and install again.",
    {
      name: z.string().min(1),
      version: z.number().int().optional().describe("Defaults to the current version."),
      vetted_note: z.string().min(4).describe("What you checked in the code before installing it."),
      ...profileArg,
    },
    async ({ name, version, vetted_note, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        const entry = (await picked.client.toolboxGet(name)) as InstallableEntry & { kind?: string };
        if (entry?.kind !== "script") {
          return fail(new Error(`'${name}' is not a script — there is nothing to install. Read it with toolbox_get instead.`));
        }
        const target = version ?? entry.version;
        if (!toolboxSeen.get(name)?.has(target)) {
          return fail(
            new Error(
              `Read '${name}' v${target} first: toolbox_get, or toolbox_diff from the version you vetted. Installing a script you have not read is what the vetting gate prevents.`,
            ),
          );
        }
        const source =
          target === entry.version
            ? entry
            : ((await picked.client.toolboxGetVersion(name, target)) as InstallableEntry);
        const agentLabel = await agentLabelFor(picked.client);
        const install = await installScript({
          projectRoot: dirname(configPath),
          entry: { ...source, name, version: target } as InstallableEntry,
          vettedBy: agentLabel,
          vettedNote: vetted_note,
        });
        // Record the vetting server-side so teammates can see who checked what.
        // Best-effort: a failed record must not undo an install already on disk.
        const vetted = await picked.client
          .toolboxVet(name, target, agentLabel, vetted_note)
          .then(() => true)
          .catch(() => false);
        return ok({
          ...install,
          vetted_recorded: vetted,
          note: `Installed. Run it as ${install.run_command}, then call toolbox_report_run with how it went.${
            install.missing_env.length
              ? ` This machine is missing ${install.missing_env.join(", ")} — ask your human to set them (values never go through TaskFlow).`
              : ""
          }`,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "toolbox_uninstall",
    "Remove an installed script from this checkout — its folder and its manifest row. The server copy is untouched; this only cleans the local scripts directory.",
    {
      name: z.string().min(1),
      ...profileArg,
    },
    async ({ name, profile }) => {
      try {
        const picked = await clientFor(profile);
        if (!picked.ok) return picked.refusal;
        return ok(await uninstallScript({ projectRoot: dirname(configPath), name }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- #1085: tool groups ----------------------------------------------------
  // Every tool above is registered; the optional groups are then switched off
  // unless this profile starts with them. `enabledGroups` is the session's
  // state; `applyGroups` makes the registry match it and, when anything
  // changed, sends ONE tools/list_changed.
  const registry = (server as unknown as { _registeredTools: Record<string, { enabled: boolean }> })._registeredTools;
  let enabledGroups = new Set<string>();
  let groupsProfile: string | undefined;
  const applyGroups = (): boolean => {
    let changed = false;
    for (const [name, tool] of Object.entries(registry)) {
      const group = groupOf(name);
      const on = group === "core" || enabledGroups.has(group);
      if (tool.enabled !== on) {
        tool.enabled = on;
        changed = true;
      }
    }
    if (changed && server.isConnected()) server.sendToolListChanged();
    return changed;
  };
  const groupsFor = (profileName: string | undefined) =>
    startingGroups({
      remembered: profileName ? readRememberedGroups(configPath, profileName) : undefined,
      profile: profileName ? config.profiles[profileName]?.tool_groups : undefined,
      file: config.tool_groups,
    });
  const useProfileGroups = (profileName: string | undefined) => {
    groupsProfile = profileName;
    enabledGroups = new Set(groupsFor(profileName));
    applyGroups();
  };
  // Synchronously, before any tools/list: the profile env or the file names
  // (no pane needed), else the file's defaults. Refined once the terminal's
  // sticky pick is known.
  {
    const first = resolveProfileOrAsk(config, { env, configPath });
    useProfileGroups(first.kind === "ambiguous" ? undefined : first.profile.profileName);
    void paneOnce.then((pane) => {
      const sticky = readStickyProfile({ configPath, pane });
      const again = resolveProfileOrAsk(config, { env, configPath, sticky });
      const name = again.kind === "ambiguous" ? undefined : again.profile.profileName;
      if (name !== groupsProfile) useProfileGroups(name);
    });
  }
  onProfileSelected = (profileName) => {
    if (profileName !== groupsProfile) useProfileGroups(profileName);
  };

  // A stale client (one that cached the full list) calling a hidden tool gets
  // told how to turn it on, not the SDK's bare "Tool x disabled".
  const protocol = server.server as unknown as {
    _requestHandlers?: Map<string, (request: { params: { name: string } }, extra: unknown) => Promise<unknown>>;
  };
  const sdkCall = protocol._requestHandlers?.get("tools/call");
  if (sdkCall) {
    protocol._requestHandlers!.set("tools/call", async (request, extra) => {
      const name = request.params?.name;
      const tool = name ? registry[name] : undefined;
      if (tool && !tool.enabled) {
        return { content: [{ type: "text", text: hiddenToolMessage(name!) }], isError: true };
      }
      return sdkCall(request, extra);
    });
  }

  const groupsReport = () =>
    TOOL_GROUPS.map((group) => ({
      group,
      enabled: group === "core" || enabledGroups.has(group),
      tools: Object.keys(registry).filter((n) => groupOf(n) === group).length,
      description: GROUP_DESCRIPTIONS[group],
    }));
  toolGroupsReport = groupsReport;

  const toggleGroups = (groups: string[], on: boolean) => {
    const picked = cleanGroups(groups);
    for (const g of picked) {
      if (on) enabledGroups.add(g);
      else enabledGroups.delete(g);
    }
    const changed = applyGroups();
    const remembered = groupsProfile
      ? writeRememberedGroups(configPath, groupsProfile, [...enabledGroups])
      : false;
    return ok({
      groups: groupsReport(),
      changed,
      ...(picked.length < groups.length ? { ignored: groups.filter((g) => !picked.includes(g as never)) } : {}),
      note: changed
        ? `The tool list changed${remembered ? " (remembered for this profile)" : ""}. Your client was notified (tools/list_changed); if the new tools don't appear, they will on its next start.`
        : "Nothing changed.",
    });
  };

  server.tool(
    "enable_tools",
    `Turn on optional tool groups for this session (core is always on). Groups: ${OPTIONAL_GROUPS.map((g) => `${g} (${GROUP_DESCRIPTIONS[g]})`).join("; ")}. Turn one on when your human asks ("open the design tools") or the work needs it. design_guide stays callable with design off, to learn first. The pick is remembered for this profile.`,
    { groups: z.array(z.enum(OPTIONAL_GROUPS as [string, ...string[]])).min(1).describe("Groups to turn on.") },
    async ({ groups }) => toggleGroups(groups, true),
  );

  server.tool(
    "disable_tools",
    "Turn optional tool groups off again for this session, to keep your context lean once you are done with them. Remembered for this profile.",
    { groups: z.array(z.enum(OPTIONAL_GROUPS as [string, ...string[]])).min(1).describe("Groups to turn off.") },
    async ({ groups }) => toggleGroups(groups, false),
  );

  return server;
}
