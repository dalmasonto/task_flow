import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The tool bodies are exercised END TO END — over a real MCP transport, through
 * the real zod schemas — because the parts that go wrong are the parts a helper
 * test cannot see: the ORDER two statements run in, which session id a tool
 * reaches for, and whether a refusal survives serialization. The reviewer
 * swapped `select_profile`'s roster lookup with its connect and got a clean
 * `tsc` and a green suite; that is what these cases exist to stop.
 *
 * Every collaborator that would touch the network, tmux, or the sticky-pick
 * file on disk is replaced at the module boundary (same idiom as
 * `runtime.test.ts`). No socket, no tmux, no real timer.
 */
const harness = vi.hoisted(() => ({
  /** #615/#616: extra keys merged into the fake whoami reply. */
  whoamiExtra: {} as Record<string, unknown>,
  /** Ordered log of the collaborator calls each tool makes. */
  calls: [] as string[],
  /**
   * The payload of each arrangement write the tools sent — the tagged operation
   * and any `base_version` — as JSON.
   */
  layoutOps: [] as string[],
  payloads: [] as string[],
  /**
   * The KEYS of that same payload. `JSON.stringify` DROPS a key whose value is
   * `undefined`, so a write carrying `base_version: undefined` and a write
   * carrying no `base_version` at all serialise to identical bytes; only the
   * own keys tell them apart, and the difference is the whole point of an
   * argument the route reads as `Option<i64>`.
   */
  layoutOpKeys: [] as string[][],
  agents: [] as Array<{
    id: number;
    display_name: string;
    identifier: string;
    status: string;
    last_seen_at: string | null;
  }>,
  /** #1211: the rows `dump_channel` pages over, and what `send_message` sent. */
  dumpRows: [] as unknown[],
  sentMessages: [] as Array<Record<string, unknown>>,
  /** #1477: what the fake `getTask` returns. */
  taskDetail: null as Record<string, unknown> | null,
  /** #721: the channel id the fake `openDirect` hands back. */
  dmChannelId: 55,
  /** #1129: the `ready` flag the last fake `listTasks` call carried. */
  listTasksReady: null as boolean | null,
  listAgentsFails: false,
  /** #766: the agent id this process is already connected as, if any. */
  connectedAgentId: null as number | null,
  registered: [] as Array<{ session_identifier: string }>,
  heartbeats: [] as Array<{ session: number; status?: string }>,
  connection: { state: "starting", attempts: 0 } as {
    state: string;
    attempts: number;
    session?: number;
    profile?: string;
  },
}));

vi.mock("./tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tmux.js")>()),
  // Outside tmux: the pane plays no part in these cases, and detecting one
  // would shell out.
  detectTmuxPane: async () => null,
}));

// `selectProfile` is the connect side of `select_profile`; it is recorded rather
// than run so the ORDER of the lookup and the connect is observable.
vi.mock("./runtime.js", () => ({
  isConnectedAs: (p: { agentId: number }) => harness.connectedAgentId === p.agentId,
  selectProfile: async () => {
    harness.calls.push("selectProfile");
  },
}));

// The status a live connection would publish, under this test's control.
vi.mock("./connect.js", () => ({
  getConnectionStatus: () => ({ ...harness.connection }),
}));

// A remembered pick would resolve the ambiguity these cases depend on — and
// reading it touches the real filesystem and the real ppid.
vi.mock("./sessions-store.js", () => ({
  readStickyProfile: () => undefined,
}));

vi.mock("./client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client.js")>();
  class FakeClient {
    constructor(readonly options: { server: string; key: string }) {}
    async listAgents() {
      harness.calls.push("listAgents");
      if (harness.listAgentsFails) throw new Error("network error");
      return harness.agents;
    }
    async whoami() {
      harness.calls.push("whoami");
      return {
        agent_id: 1,
        display_name: "Claude (main)",
        identifier: "agent:2:x:main",
        project: 2,
        status: "connected",
        ...harness.whoamiExtra,
      };
    }
    async registerSession(input: { session_identifier: string }) {
      harness.calls.push("registerSession");
      harness.registered.push(input);
      return { id: 501, session_identifier: input.session_identifier, status: "connected" };
    }
    async heartbeat(session: number, status?: string) {
      harness.calls.push(`heartbeat:${session}`);
      harness.heartbeats.push({ session, status });
      return { id: session, session_identifier: "x", status: "connected" };
    }
    async createWakeup(input: unknown) {
      harness.calls.push("createWakeup");
      harness.payloads.push(JSON.stringify(input));
      return { id: 9, status: "armed", ...(input as object) };
    }
    async listWakeups(params: { agent?: number; status?: string }) {
      harness.calls.push(`listWakeups:${params.agent ?? "all"}:${params.status ?? "any"}`);
      return { results: [], count: 0 };
    }
    async actOnWakeup(rule: number, action: string) {
      harness.calls.push(`actOnWakeup:${rule}:${action}`);
      return { id: rule, status: action === "cancel" ? "cancelled" : action === "pause" ? "paused" : "armed" };
    }
    async listTasks(params?: { ready?: boolean }) {
      harness.calls.push("listTasks");
      harness.listTasksReady = params?.ready ?? null;
      return [];
    }
    async taskQuery(params: { cursor?: string; q?: string; counts_by?: string }) {
      harness.calls.push(`taskQuery:cursor=${params.cursor ?? ""}:q=${params.q ?? ""}:counts=${params.counts_by ?? ""}`);
      return { tasks: [], next_cursor: null, has_more: false };
    }
    async createRelation(task: number, input: { source_task: number; target_task: number; kind: string }) {
      harness.calls.push(`createRelation:${task}:${input.source_task}->${input.target_task}:${input.kind}`);
      return { id: 9, ...input };
    }
    async claimMessage(message: number, minutes?: number) {
      harness.calls.push(`claimMessage:${message}:${minutes ?? "default"}`);
      return { id: 5, message, claimer_label: "Claude (main)", expires_at: "2026-12-10T03:00:00Z" };
    }
    async setChannelState(channel: number, body: string) {
      harness.calls.push(`setChannelState:${channel}`);
      return { current: { channel, body_markdown: body } };
    }
    async getChannelState(channel: number, history?: boolean) {
      harness.calls.push(`getChannelState:${channel}:${history ?? false}`);
      return { channel, current: { body_markdown: "working on X" } };
    }
    async setTaskHandoff(task: number, body: string) {
      harness.calls.push(`setTaskHandoff:${task}`);
      return { current: { task, body_markdown: body } };
    }
    async createWorkflow(input: { name: string }) {
      harness.calls.push(`createWorkflow:${input.name}`);
      return { id: 31, name: input.name, steps: [] };
    }
    async listWorkflows() {
      harness.calls.push("listWorkflows");
      return { workflows: [{ id: 31, name: "Feature build" }] };
    }
    async assignTaskWorkflow(task: number, input: { workflow_id: number; step_key?: string }) {
      harness.calls.push(`assignTaskWorkflow:${task}:${input.workflow_id}:${input.step_key ?? ""}`);
      return { id: task, workflow: input.workflow_id, workflow_step: input.step_key ?? "design" };
    }
    async advanceTaskWorkflow(task: number, toStep?: string) {
      harness.calls.push(`advanceTaskWorkflow:${task}:${toStep ?? ""}`);
      return { id: task, workflow_step: toStep ?? "build" };
    }
    async listSessions() {
      harness.calls.push("listSessions");
      return [{ id: 11, session_identifier: "sess-a", status: "connected" }];
    }
    async closeSession(session: number) {
      harness.calls.push(`closeSession:${session}`);
      return { id: session, status: "disconnected" };
    }
    async releaseMessageClaim(message: number) {
      harness.calls.push(`releaseMessageClaim:${message}`);
      return { released: true };
    }
    async search(params: { keywords: string[]; corpora?: string[]; match?: string; limit?: number; offset?: number }) {
      harness.calls.push(`search:${params.keywords.join(",")}:${(params.corpora ?? []).join("+")}:${params.match ?? "any"}`);
      return { keywords: params.keywords, tasks: { hits: [], has_more: false } };
    }
    async getTask(task: number) {
      harness.calls.push(`getTask:${task}`);
      return harness.taskDetail ?? { id: task, title: "T", attachments: [], comments: [] };
    }
    async openDirect(recipient: { kind: string; id: number }) {
      harness.calls.push(`openDirect:${recipient.kind}:${recipient.id}`);
      return { id: harness.dmChannelId, title: "Someone", kind: "direct", topic: null, members: [] };
    }
    async listMessages(params: { channel: number; since?: number; limit?: number; unread?: boolean; from?: string; until?: string }) {
      const range = params.from || params.until ? `:from=${params.from ?? ""}until=${params.until ?? ""}` : "";
      harness.calls.push(`listMessages:${params.channel}:${params.since ?? 0}:${params.unread ?? "?"}${range}`);
      const after = harness.dumpRows.filter((r) => {
        const id = (r as { id?: unknown }).id;
        return typeof id === "number" && (params.since === undefined || id > params.since);
      });
      return { messages: after.slice(0, params.limit ?? 50), read_cursor: null, unread_count: 0 };
    }
    async sendMessage(input: {
      channel: number;
      body_markdown: string;
      attachments?: Array<{ filename: string; bytes: Buffer }>;
    }) {
      harness.calls.push(`sendMessage:${input.channel}`);
      harness.sentMessages.push({
        channel: input.channel,
        body_markdown: input.body_markdown,
        attachments: (input.attachments ?? []).map((a) => ({ filename: a.filename, text: a.bytes.toString("utf8") })),
      });
      return { id: 9001, channel: input.channel };
    }
    async readDesignLayout(project: number) {
      // The project is recorded, not just the call: a layout read that reached
      // the wrong project would answer with somebody else's board.
      harness.calls.push(`readDesignLayout:${project}`);
      return { groups: [{ id: "g1", name: "Auth", routes: ["/settings"] }] };
    }
    async designRenameRoute(project: number, from: string, to: string) {
      harness.calls.push(`designRenameRoute:${project}:${from}:${to}`);
      return { ok: true, from, to, pages_rewritten: ["pages/index.html"], pages_skipped: [], layout_updated: true };
    }
    async designVersions(project: number, path: string) {
      harness.calls.push(`designVersions:${project}:${path}`);
      return { path, versions: [{ version: 2, project_revision: 9, bytes: 12, deleted: false, updated_by: "x", created_at: null }] };
    }
    async designVersion(project: number, path: string, version: number) {
      harness.calls.push(`designVersion:${project}:${path}:${version}`);
      return { path, version, project_revision: 9, deleted: false, updated_by: "x", content: "<p>old</p>", preview_revision: 9 };
    }
    async designRestoreVersion(project: number, path: string, version: number) {
      harness.calls.push(`designRestoreVersion:${project}:${path}:${version}`);
      return { ok: true, file: { version: 3, content: "<p>old</p>" }, restored_from: version };
    }
    async designSearch(project: number, params: { query: string; wholeWord?: boolean; scope?: string }) {
      // The PARAMS are recorded, not just the call: the whole point of #664 is
      // that the defaults an agent never spells out (whole word on, code scope
      // off) are the ones the server applies, so a tool that dropped them would
      // hand the agent a different search than the one it asked for.
      harness.calls.push(
        `designSearch:${project}:${params.query}:wholeWord=${params.wholeWord ?? "unset"}:scope=${params.scope ?? "unset"}`,
      );
      return {
        total: 1,
        variants: { "AI coach": 1 },
        files: [{ kind: "page", route: "/settings", file: "pages/settings.html", version: 2, count: 1 }],
      };
    }
    async writeLayoutOp(input: { project: number; op?: unknown; ops?: unknown[]; base_version?: number }) {
      // The project is asserted through `calls` — it is resolved from `whoami`
      // and handed in, not chosen here — and the REST is recorded for the shape
      // assertions: an operation carrying a key nobody asked for would
      // round-trip through the backend and never be seen otherwise.
      const { project, ...payload } = input;
      harness.calls.push(`writeLayoutOp:${project}`);
      harness.layoutOps.push(JSON.stringify(payload));
      harness.layoutOpKeys.push(Object.keys(payload));
      return { ok: true, version: 2, changed: { groups: ["g1"], routes: [] } };
    }
    async writeDesignTokens(project: number, _reason: string, opts: unknown) {
      harness.calls.push(`writeDesignTokens:${project}`);
      harness.payloads.push(JSON.stringify(opts));
      return { ok: true, version: 3, themes: ["light", "dark", "ocean"] };
    }
    async designScreenshot(project: number, route: string, viewport: string, _state: string | undefined, opts: { theme?: string; deliver?: string; deliver_channel?: number }) {
      harness.calls.push(`designScreenshot:${project}:${route}:${opts.theme ?? "light"}`);
      // The opts as the tool passed them: #525's flattening is asserted on this.
      harness.payloads.push(JSON.stringify(opts));
      // #525: a delivered render has NO base64 and a `delivered` block instead.
      if (opts.deliver && opts.deliver !== "inline") {
        return {
          route, viewport, theme: opts.theme ?? "light", mime: "image/png", warnings: [], size: { width: 800, height: 600, dpr: 2, mobile: false },
          delivered:
            opts.deliver === "message"
              ? { to: "message", message_id: 41, channel: opts.deliver_channel, attachments: [{ url: "/media/a.png", name: "x.png", bytes: 10 }] }
              : { to: "url", images: [{ url: "/media/a.png", file: "a", bytes: 10 }] },
        };
      }
      if (opts.theme === "all" && route === "/partial") {
        return {
          route, viewport, theme: "all", mime: "image/png", warnings: [],
          shots: [
            { theme: "light", png_base64: "AAAA" },
            { theme: "dark", error: "Renderer timed out." },
            { theme: "ocean", error: "skipped: time budget" },
          ],
        };
      }
      if (opts.theme === "all" && route === "/none") {
        return {
          route, viewport, theme: "all", mime: "image/png", warnings: [],
          shots: [{ theme: "light", error: "skipped: time budget" }],
        };
      }
      if (opts.theme === "all") {
        return {
          route, viewport, theme: "all", mime: "image/png", warnings: ["ocean: font did not load"],
          shots: [
            { theme: "light", png_base64: "AAAA" },
            { theme: "dark", png_base64: "BBBB" },
            { theme: "ocean", png_base64: "CCCC" },
          ],
        };
      }
      return { route, viewport, theme: opts.theme ?? "light", mime: "image/png", warnings: [], png_base64: "AAAA" };
    }
    async designCompare(project: number, input: { themes?: string[]; deliver?: string; deliver_channel?: number }) {
      harness.calls.push(`designCompare:${project}:${(input.themes ?? []).join(",")}`);
      if (input.deliver && input.deliver !== "inline") {
        return {
          mime: "image/png",
          images: [{ routes: ["/settings"] }],
          delivered: { to: "message", message_id: 42, channel: input.deliver_channel, attachments: [{ url: "/media/g.png" }] },
          split: false,
          grid: { columns: ["Current"], rows: [{ route: "/settings", theme: "light" }] },
          checks: [],
          warnings: [],
        };
      }
      return {
        mime: "image/png",
        images: [{ routes: ["/"], png_base64: "AAAA" }],
        split: false,
        grid: { columns: ["Current"], rows: (input.themes ?? ["light"]).map((t) => ({ route: "/", theme: t })) },
        checks: [],
        warnings: [],
      };
    }
    async trashDesignPage(project: number, route: string, reason: string) {
      harness.calls.push(`trashDesignPage:${project}:${route}:${reason}`);
      return { ok: true, trashed: "pages/x.html" };
    }
    async deleteDesignComponent(project: number, name: string, reason: string) {
      // Every argument is recorded: a delete that dropped the reason would be
      // accepted by the backend and never seen here, and a delete aimed at the
      // wrong project would name someone else's component.
      harness.calls.push(`deleteDesignComponent:${project}:${name}:${reason}`);
      return { ok: true, deleted: `components/${name}.js` };
    }
    async writeDesignAsset(
      project: number,
      path: string,
      content: string,
      baseVersion?: number,
    ) {
      harness.calls.push(
        `writeDesignAsset:${project}:${path}:${content.length}:${baseVersion ?? "none"}`,
      );
      return { ok: true };
    }
  }
  return { ...actual, TaskflowClient: FakeClient };
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

import {
  ambiguityRefusal,
  buildServer,
  collisionWarning,
  isLiveAgentStatus,
  markInUse,
} from "./server.js";
import type { AgentSummary } from "./client.js";
import type { ProfileChoice } from "./config.js";

const CHOICES: ProfileChoice[] = [
  { name: "main", display_name: "Claude (main)", recommended: true },
  { name: "bear", display_name: "Claude (bear)", recommended: false },
];

describe("ambiguityRefusal", () => {
  it("names the error so the model can branch on it", () => {
    expect(JSON.parse(ambiguityRefusal(CHOICES)).error).toBe("profile_ambiguous");
  });

  it("lists every profile with its display name and recommendation", () => {
    const body = JSON.parse(ambiguityRefusal(CHOICES));
    expect(body.profiles).toEqual(CHOICES);
  });

  it("tells the model to ask its human and name the follow-up call", () => {
    const body = JSON.parse(ambiguityRefusal(CHOICES));
    expect(body.hint).toMatch(/ask/i);
    expect(body.hint).toMatch(/select_profile/);
  });
});

/** An agent row in whatever state the backend chose to report. */
function agent(status: string, id = 1): AgentSummary {
  return {
    id,
    display_name: "Claude (main)",
    identifier: "agent:2:x:main",
    status,
    last_seen_at: null,
  };
}

describe("isLiveAgentStatus", () => {
  // The backend reports a LIVE agent's stored status, which is connected OR
  // idle OR busy (`effective_agent_status`); only a dead one reads `offline`.
  // Treating `connected` as the whole of "live" made the collision check
  // silently no-op for the actively-working terminal it exists to protect.
  it("counts every status a live agent can report", () => {
    expect(isLiveAgentStatus("connected")).toBe(true);
    expect(isLiveAgentStatus("idle")).toBe(true);
    expect(isLiveAgentStatus("busy")).toBe(true);
  });

  it("does not count dead or administratively-held states", () => {
    for (const status of ["offline", "blocked", "revoked", "", "something_new"]) {
      expect(isLiveAgentStatus(status), status).toBe(false);
    }
  });
});

describe("markInUse", () => {
  it("flags profiles whose agent has a live session", () => {
    const marked = markInUse(CHOICES, [agent("connected")], { main: 1, bear: 2 });
    expect(marked.find((p) => p.name === "main")?.in_use).toBe(true);
    expect(marked.find((p) => p.name === "bear")?.in_use).toBe(false);
  });

  it("flags a BUSY or IDLE agent too — those are live, not free", () => {
    for (const status of ["busy", "idle"]) {
      const marked = markInUse(CHOICES, [agent(status)], { main: 1, bear: 2 });
      expect(marked.find((p) => p.name === "main")?.in_use, status).toBe(true);
    }
  });

  it("leaves an offline agent free", () => {
    const marked = markInUse(CHOICES, [agent("offline")], { main: 1, bear: 2 });
    expect(marked.find((p) => p.name === "main")?.in_use).toBe(false);
  });

  it("omits in_use entirely when liveness could not be determined", () => {
    const marked = markInUse(CHOICES, null, { main: 1, bear: 2 });
    expect(marked.every((p) => p.in_use === undefined)).toBe(true);
  });
});

describe("collisionWarning", () => {
  it("says nothing when the identity is free", () => {
    expect(collisionWarning("bear", null)).toBeUndefined();
  });

  it("names the live session and the concrete consequence", () => {
    const warning = collisionWarning("bear", {
      id: 2,
      display_name: "Claude (bear)",
      identifier: "agent:2:x:bear",
      status: "connected",
      last_seen_at: "2026-07-24T09:00:00Z",
    });
    expect(warning).toMatch(/bear/);
    expect(warning).toMatch(/inbox|read cursor/i);
    expect(warning).toMatch(/tell your human/i);
  });
});

// ---- end to end, over an in-memory MCP transport ----

/** A throwaway repo whose `.taskflow.json` defines two identities. */
function twoProfileRepo(toolGroups: string[] | null = ["design", "db", "toolbox", "agents-admin", "terminal"]): string {
  const dir = mkdtempSync(join(tmpdir(), "taskflow-server-"));
  const configPath = join(dir, ".taskflow.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      server: "http://localhost:8000",
      project: 2,
      default_profile: "main",
      // #1085: these cases exercise every tool, so every group starts on; the
      // tool-group cases below build with null (core only).
      ...(toolGroups ? { tool_groups: toolGroups } : {}),
      profiles: {
        main: { agent_id: 1, key: "tfk_main", display_name: "Claude (main)" },
        reviewer: { agent_id: 2, key: "tfk_rev", display_name: "Reviewer" },
      },
    }),
  );
  return configPath;
}

/** A connected MCP client talking to a server built over `twoProfileRepo()`. */
async function connectedClient(configPath: string = twoProfileRepo()): Promise<Client> {
  // `env: {}` and an explicit configPath: the real environment must not decide
  // which identity this server resolves to.
  const server = buildServer({ configPath, env: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "taskflow-test", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

/** The tool result's single text block, parsed as the JSON the tools return. */
function body(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

const LIVE_MAIN = {
  id: 1,
  display_name: "Claude (main)",
  identifier: "agent:2:x:main",
  // The status an actively-working terminal reports — NOT `connected`.
  status: "busy",
  last_seen_at: "2026-07-24T09:00:00Z",
};

beforeEach(() => {
  harness.whoamiExtra = {};
  harness.calls.length = 0;
  harness.layoutOps.length = 0;
  harness.payloads.length = 0;
  harness.layoutOpKeys.length = 0;
  harness.agents = [];
  harness.dumpRows = [];
  harness.sentMessages = [];
  harness.taskDetail = null;
  harness.dmChannelId = 55;
  harness.listTasksReady = null;
  harness.listAgentsFails = false;
  harness.connectedAgentId = null;
  harness.registered.length = 0;
  harness.heartbeats.length = 0;
  harness.connection = { state: "starting", attempts: 0 };
});

describe("select_profile (end to end)", () => {
  it("looks up the live agent BEFORE it connects", async () => {
    // Run the other way round, `selectProfile` has already registered a session
    // for this very agent, so the lookup finds OUR OWN row and warns about a
    // collision with ourselves on every single call.
    const client = await connectedClient();
    await client.callTool({ name: "select_profile", arguments: { profile: "main" } });
    expect(harness.calls).toEqual(["listAgents", "selectProfile"]);
  });

  it("warns — and does NOT refuse — when the identity is already live", async () => {
    harness.agents = [LIVE_MAIN];
    const client = await connectedClient();
    const result = await client.callTool({
      name: "select_profile",
      arguments: { profile: "main" },
    });
    // Refusing would lock a human out of their own identity for up to the
    // liveness window after a crash. The collision is recoverable; being
    // unable to reconnect is not.
    expect(result.isError).toBeFalsy();
    const parsed = body(result);
    expect(parsed.selected).toBe("main");
    expect(parsed.warning).toMatch(/already has a live session/);
  });

  // #766: on launch the MCP auto-connects as the default profile, so picking
  // that SAME profile finds this process's own live row. One terminal, no
  // collision: no warning, and the roster is not even consulted.
  it("does not warn when this process is already connected as that agent (#766)", async () => {
    harness.agents = [LIVE_MAIN];
    harness.connectedAgentId = LIVE_MAIN.id;
    const client = await connectedClient();
    const result = await client.callTool({ name: "select_profile", arguments: { profile: "main" } });
    const parsed = body(result);
    expect(parsed.selected).toBe("main");
    expect(parsed.warning).toBeUndefined();
    expect(harness.calls).toEqual(["selectProfile"]);
  });

  it("says nothing when the identity is free", async () => {
    harness.agents = [{ ...LIVE_MAIN, status: "offline" }];
    const client = await connectedClient();
    const parsed = body(
      await client.callTool({ name: "select_profile", arguments: { profile: "main" } }),
    );
    expect(parsed.warning).toBeUndefined();
  });

  it("rejects an EMPTY profile instead of silently selecting the default", async () => {
    // `chooseProfileName` treats "" as absent and falls back to
    // `default_profile ?? "main"` — the exact silent guess this tool removes.
    const client = await connectedClient();
    const result = await client.callTool({ name: "select_profile", arguments: { profile: "" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/validation|Invalid arguments/i);
    // Nothing was looked up and, crucially, nothing was connected or stickied.
    expect(harness.calls).toEqual([]);
  });

  it("rejects a WHITESPACE-ONLY profile the same way as empty", async () => {
    // `.min(1)` alone accepts "   " — it is one space-bar away from the exact
    // silent default-identity guess this tool exists to remove.
    const client = await connectedClient();
    const result = await client.callTool({
      name: "select_profile",
      arguments: { profile: "   " },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/validation|Invalid arguments/i);
    // Nothing was looked up and, crucially, nothing was connected or stickied.
    expect(harness.calls).toEqual([]);
  });

  it("reports the connection state it observed rather than asserting success", async () => {
    // With the backend down this reads `retrying` indefinitely; a note that
    // says "Connected." beside it is simply false.
    harness.connection = { state: "retrying", attempts: 3, detail: "fetch failed" } as never;
    const client = await connectedClient();
    const parsed = body(
      await client.callTool({ name: "select_profile", arguments: { profile: "main" } }),
    );
    expect(parsed.note).not.toMatch(/^Connected\./);
    expect(parsed.note).toMatch(/retrying/);
    expect(parsed.note).toMatch(/this identity/i);
  });

  it("says Connected once the connection really is active", async () => {
    harness.connection = { state: "active", attempts: 1, session: 501, profile: "main" };
    const client = await connectedClient();
    const parsed = body(
      await client.callTool({ name: "select_profile", arguments: { profile: "main" } }),
    );
    expect(parsed.note).toMatch(/^Connected\./);
  });
});

describe("profile ambiguity (end to end)", () => {
  it("refuses to guess, and names the follow-up call", async () => {
    const client = await connectedClient();
    const result = await client.callTool({ name: "list_tasks", arguments: {} });
    expect(result.isError).toBe(true);
    const parsed = body(result);
    expect(parsed.error).toBe("profile_ambiguous");
    expect(parsed.hint).toMatch(/select_profile/);
    // The refusal replaces the work, it does not precede it.
    expect(harness.calls).not.toContain("listTasks");
  });

  it("marks the identity another terminal is BUSY as in a live session", async () => {
    harness.agents = [LIVE_MAIN];
    const client = await connectedClient();
    const parsed = body(await client.callTool({ name: "list_tasks", arguments: {} }));
    const profiles = parsed.profiles as ProfileChoice[];
    expect(profiles.find((p) => p.name === "main")?.in_use).toBe(true);
    expect(profiles.find((p) => p.name === "reviewer")?.in_use).toBe(false);
  });

  it("does the roster round-trip ONCE, not on every refused call", async () => {
    // Each refusal used to pay a listAgents round-trip (15s client timeout)
    // before returning, for the whole time the ambiguity lasted.
    const client = await connectedClient();
    await client.callTool({ name: "list_tasks", arguments: {} });
    await client.callTool({ name: "list_channels", arguments: {} });
    await client.callTool({ name: "list_agents", arguments: {} });
    expect(harness.calls.filter((c) => c === "listAgents")).toHaveLength(1);
  });

  it("retries the roster after a failed fetch rather than caching the failure", async () => {
    harness.listAgentsFails = true;
    const client = await connectedClient();
    const first = body(await client.callTool({ name: "list_tasks", arguments: {} }));
    // Liveness is a courtesy: unknown means `in_use` is omitted, never guessed.
    expect((first.profiles as ProfileChoice[]).every((p) => p.in_use === undefined)).toBe(true);
    harness.listAgentsFails = false;
    harness.agents = [LIVE_MAIN];
    const second = body(await client.callTool({ name: "list_tasks", arguments: {} }));
    expect((second.profiles as ProfileChoice[]).find((p) => p.name === "main")?.in_use).toBe(true);
  });

  it("resolves an explicit profile argument and does the work", async () => {
    const client = await connectedClient();
    const result = await client.callTool({ name: "list_tasks", arguments: { profile: "reviewer" } });
    expect(result.isError).toBeFalsy();
    expect(harness.calls).toContain("listTasks");
  });
});

describe("session reuse (end to end)", () => {
  it("does NOT hand another profile's session to a call made as this one", async () => {
    // The live connection is `main`'s. A heartbeat as `reviewer` that sends
    // main's session id under reviewer's credential is a 403 from
    // `load_owned_session` — and before Task 7 this path registered its own
    // session and worked.
    harness.connection = { state: "active", attempts: 1, session: 999, profile: "main" };
    const client = await connectedClient();
    await client.callTool({ name: "heartbeat", arguments: { profile: "reviewer" } });
    expect(harness.registered).toHaveLength(1);
    expect(harness.heartbeats).toEqual([{ session: 501, status: undefined }]);
  });

  it("reuses the connection's session when it IS this profile's", async () => {
    // One session row per process for the connected identity — the point of
    // the reuse in the first place.
    harness.connection = { state: "active", attempts: 1, session: 999, profile: "main" };
    const client = await connectedClient();
    await client.callTool({ name: "heartbeat", arguments: { profile: "main", status: "busy" } });
    expect(harness.registered).toEqual([]);
    expect(harness.heartbeats).toEqual([{ session: 999, status: "busy" }]);
  });

  it("registers once and caches it when there is no connection at all", async () => {
    const client = await connectedClient();
    await client.callTool({ name: "heartbeat", arguments: { profile: "reviewer" } });
    await client.callTool({ name: "heartbeat", arguments: { profile: "reviewer" } });
    expect(harness.registered).toHaveLength(1);
    expect(harness.heartbeats).toEqual([
      { session: 501, status: undefined },
      { session: 501, status: undefined },
    ]);
  });
});

describe("the profile argument's description", () => {
  it("does not promise a default, and names the refusal omitting it can return", async () => {
    // "(default: main)" is false for a multi-profile repo and tells the model
    // precisely the wrong thing — that omitting it is safe.
    const client = await connectedClient();
    const tools = await client.listTools();
    const whoami = tools.tools.find((t) => t.name === "whoami");
    const description = (
      whoami?.inputSchema.properties as Record<string, { description?: string }> | undefined
    )?.profile?.description;
    expect(description).toBeDefined();
    expect(description).not.toMatch(/default: main/);
    expect(description).toMatch(/profile_ambiguous/);
  });
});

describe("update_task", () => {
  it("requires only the task id, so an edit names just what it changes", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const update = tools.tools.find((t) => t.name === "update_task");

    expect(update, "update_task must be registered").toBeDefined();
    const props = Object.keys(update?.inputSchema.properties ?? {});
    expect(props).toEqual(
      expect.arrayContaining(["task", "title", "description", "notes", "priority", "files"]),
    );
    const required = (update?.inputSchema.required ?? []) as string[];
    expect(required).toContain("task");
    expect(required).not.toContain("title");
  });

  it("refuses a call that names nothing to change", async () => {
    // A no-op that returns the task unchanged reads as success and hides the
    // forgotten argument, so it has to be an error rather than a silent pass.
    const client = await connectedClient();
    const result = await client.callTool({
      name: "update_task",
      // An explicit profile: this harness defines two, so omitting it returns
      // the ambiguity refusal before the tool's own validation is reached.
      arguments: { task: 1, profile: "main" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/Nothing to update/);
  });
});

describe("design_read_layout", () => {
  // The gap this tool closes is not a missing endpoint — it is an agent not
  // knowing the arrangement is something it CAN ask about, having only ever
  // seen design_list_components' flat, group-less, order-less array. So the
  // description is load-bearing rather than decorative, and these assertions
  // are on it rather than on the wiring alone.
  it("is registered, and says it answers the grouping and the order", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const tool = tools.tools.find((t) => t.name === "design_read_layout");

    expect(tool, "design_read_layout must be registered").toBeDefined();
    const description = tool?.description ?? "";
    expect(description).toMatch(/group/i);
    expect(description).toMatch(/order/i);
    // It names the tool it is NOT, so an agent that already knows that one
    // knows this is the different question.
    expect(description).toMatch(/design_list_components/);
    // It points at the write tools rather than claiming there are none. This
    // sentence used to read "there is no tool that writes it", which is exactly
    // the kind of prose that goes stale silently.
    expect(description).toMatch(/design_create_group/);
    expect(description).not.toMatch(/no tool that writes it/i);
  });

  it("reads the layout of THIS credential's project", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_read_layout",
      // The harness defines two profiles, so an omitted one returns the
      // ambiguity refusal before the tool body is reached.
      arguments: { profile: "main" },
    });

    expect(result.isError).toBeFalsy();
    // The FakeClient's `whoami` reports project 2 — the project the tool must
    // have resolved to before it asked for anything.
    expect(harness.calls).toContain("readDesignLayout:2");
    expect(JSON.stringify(result.content)).toMatch(/Auth/);
  });
});

describe("deliver (#525)", () => {
  it("flattens deliver into the four query parameters the GET route takes", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_screenshot",
      arguments: {
        route: "/settings",
        deliver: { to: "message", channel: 36, body: "the colours, side by side" },
        profile: "main",
      },
    });
    expect(result.isError).toBeFalsy();
    expect(harness.calls).toContain("designScreenshot:2:/settings:light");
    // The call itself carries the flattened shape (recorded via harness.payloads
    // in the fake, which stringifies opts).
    const call = harness.payloads.find((p) => p.includes("deliver_channel"));
    expect(call, "the delivery travelled flattened").toBeTruthy();
    // NO image block: the render went to the channel.
    const content = (result as { content: { type: string }[] }).content;
    expect(content.some((c) => c.type === "image")).toBe(false);
    expect(JSON.stringify(content)).toMatch(/DELIVERED to channel 36/);
    expect(JSON.stringify(content)).toMatch(/do not re-send it/);
  });

  it("returns the URL form without an image either", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_screenshot",
      arguments: { route: "/settings", deliver: { to: "url" }, profile: "main" },
    });
    expect(result.isError).toBeFalsy();
    const content = (result as { content: { type: string }[] }).content;
    expect(content.some((c) => c.type === "image")).toBe(false);
    expect(JSON.stringify(content)).toMatch(/DELIVERED as file/);
  });

  it("keeps inline delivery exactly as it was: image plus text", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_screenshot",
      arguments: { route: "/settings", profile: "main" },
    });
    expect(result.isError).toBeFalsy();
    const content = (result as { content: { type: string }[] }).content;
    expect(content.some((c) => c.type === "image")).toBe(true);
    expect(JSON.stringify(content)).not.toMatch(/DELIVERED/);
  });

  it("delivers a compare grid to the channel and says so", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_compare",
      arguments: {
        routes: ["/settings"],
        variants: [{ label: "Current" }],
        deliver: { to: "message", channel: 36 },
        profile: "main",
      },
    });
    expect(result.isError).toBeFalsy();
    const content = (result as { content: { type: string }[] }).content;
    expect(content.some((c) => c.type === "image")).toBe(false);
    expect(JSON.stringify(content)).toMatch(/DELIVERED to channel 36/);
  });
});

describe("design_rename_route (#682)", () => {
  it("is registered, and separates a route rename from a label rename", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const tool = tools.tools.find((t) => t.name === "design_rename_route");
    expect(tool, "design_rename_route must be registered").toBeDefined();
    const description = tool?.description ?? "";
    // The two asks are different operations, and an agent that confuses them
    // either breaks links or leaves the URL alone.
    expect(description).toMatch(/set_label/);
    expect(description).toMatch(/trash/i);
    expect(description).toMatch(/links/i);
  });

  it("passes both routes through", async () => {
    const client = await connectedClient();
    await client.callTool({
      name: "design_rename_route",
      arguments: { from: "/ai-coach", to: "/pulse", profile: "main" },
    });
    expect(harness.calls).toContain("designRenameRoute:2:/ai-coach:/pulse");
  });

  it("documents set_label in design_arrange", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const arrange = tools.tools.find((t) => t.name === "design_arrange");
    expect(arrange?.description ?? "").toContain("set_label");
  });
});

describe("design version history (#520)", () => {
  it("registers the three tools, and says a restore is a NEW write", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    for (const name of ["design_list_versions", "design_read_version", "design_restore_version"]) {
      expect(tools.tools.find((t) => t.name === name), `${name} must be registered`).toBeDefined();
    }
    const restore = tools.tools.find((t) => t.name === "design_restore_version");
    // The sentence that keeps an agent from believing this is a rewind, or
    // from fearing it destroys what it replaces.
    expect(restore?.description ?? "").toMatch(/NEW WRITE/i);
    const list = tools.tools.find((t) => t.name === "design_list_versions");
    expect(list?.description ?? "").toMatch(/project_revision/);
    const read = tools.tools.find((t) => t.name === "design_read_version");
    expect(read?.description ?? "").toMatch(/preview_revision/);
  });

  it("passes path and version through to the endpoints", async () => {
    const client = await connectedClient();
    await client.callTool({
      name: "design_list_versions",
      arguments: { path: "pages/index.html", profile: "main" },
    });
    await client.callTool({
      name: "design_read_version",
      arguments: { path: "pages/index.html", version: 2, profile: "main" },
    });
    await client.callTool({
      name: "design_restore_version",
      arguments: { path: "pages/index.html", version: 2, profile: "main" },
    });
    expect(harness.calls).toContain("designVersions:2:pages/index.html");
    expect(harness.calls).toContain("designVersion:2:pages/index.html:2");
    expect(harness.calls).toContain("designRestoreVersion:2:pages/index.html:2");
  });
});

describe("design_search", () => {
  // #664's whole value is behavioural: an agent that does not know this tool
  // exists reads every page. So the description has to say WHEN to reach for
  // it, and the tool has to pass the caller's flags through UNSPELLED rather
  // than inventing its own defaults.
  it("is registered, and says to search before reading every page", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const tool = tools.tools.find((t) => t.name === "design_search");

    expect(tool, "design_search must be registered").toBeDefined();
    const description = tool?.description ?? "";
    expect(description).toMatch(/rename/i);
    expect(description).toMatch(/never read every page/i);
    // The scopes an agent must not have to guess at.
    expect(description).toMatch(/code/);
    expect(description).toMatch(/whole_word/);
    expect(description).toMatch(/used_by_routes/);
  });

  it("searches THIS credential's project and leaves the defaults to the server", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_search",
      arguments: { query: "AI coach", profile: "main" },
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toMatch(/AI coach/);
    // wholeWord and scope are NOT sent when the caller did not choose them —
    // the server owns those defaults (whole word ON, code scope OFF), and a
    // client that hardcoded them here would drift from it.
    expect(harness.calls).toContain("designSearch:2:AI coach:wholeWord=unset:scope=unset");
  });

  it("passes whole_word=false and a scope through when given", async () => {
    const client = await connectedClient();
    await client.callTool({
      name: "design_search",
      arguments: { query: "coach", whole_word: false, scope: "text,code", profile: "main" },
    });
    expect(harness.calls).toContain("designSearch:2:coach:wholeWord=false:scope=text,code");
  });
});

describe("design_write_page", () => {
  // The defect this pins is a description that lied by OMISSION: the tool has
  // always CREATED routes (writing pages/billing.html IS creating /billing),
  // and nothing said so, so an agent reported it could not create a screen.
  // Capability the caller cannot discover is indistinguishable from capability
  // that is absent, which is exactly what the gap analysis recorded.
  it("says plainly that it creates a route that does not exist yet", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const tool = tools.tools.find((t) => t.name === "design_write_page");

    expect(tool, "design_write_page must be registered").toBeDefined();
    const description = tool?.description ?? "";
    // The claim, not a synonym for it: an agent has to read that THIS call is
    // what brings a new screen into being, and that there is no other tool to
    // go looking for.
    expect(description).toMatch(/creates? (it|the route|a route|a new route)/i);
    expect(description).toMatch(/does not exist/i);
    // And the route argument says the same thing where an agent reads it last.
    const routeArg = tool?.inputSchema.properties?.route as { description?: string };
    expect(routeArg?.description ?? "").toMatch(/creat/i);
  });
});

describe("design_get_tokens", () => {
  it("says the response carries the authoring guide, not only the scale", async () => {
    // The guide is served in this response and nowhere else, and it answers
    // questions no manifest can (how pages link, how a back control is
    // written, what a page may load). An agent that believes the call returns
    // only variables skims straight past it.
    const client = await connectedClient();
    const tools = await client.listTools();
    const tool = tools.tools.find((t) => t.name === "design_get_tokens");

    expect(tool, "design_get_tokens must be registered").toBeDefined();
    expect(tool?.description ?? "").toMatch(/guide/);
  });
});

describe("design_delete_component", () => {
  it("is registered, and warns that a still-referenced component is refused", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const tool = tools.tools.find((t) => t.name === "design_delete_component");

    expect(tool, "design_delete_component must be registered").toBeDefined();
    const description = tool?.description ?? "";
    // The refusal is the whole safety property, and it is not guessable: a
    // tool that only said "deletes a component" would be called on a component
    // pages still use, and the agent would have no idea why it came back 409.
    expect(description).toMatch(/refus/i);
    expect(description).toMatch(/route/i);
    expect(description).toMatch(/reason/);
  });

  it("does not claim the stranded page is unrecoverable", async () => {
    // A page left holding a deleted component is stuck for edits that KEEP the
    // reference — a write that removes the tag is accepted (proved in
    // `phase3_agent_surface.rs`). The earlier wording said "can never be written
    // again", and the overstatement is the harmful direction: it points an agent
    // at deleting and recreating the page when the repair is a rewrite.
    const client = await connectedClient();
    const tools = await client.listTools();
    const tool = tools.tools.find((t) => t.name === "design_delete_component");
    const description = tool?.description ?? "";

    expect(description).not.toMatch(/never be written|permanently/i);
    // And the bound positively, because "it is not permanent" alone does not
    // tell an agent what to do instead.
    expect(description).toMatch(/removes it is accepted|removes the tag/i);
  });

  it("passes the name and the reason through, aimed at the credential's project", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_delete_component",
      // The harness defines two profiles, so an omitted one returns the
      // ambiguity refusal before the tool body is reached.
      arguments: { name: "app-header", reason: "nothing uses it", profile: "main" },
    });

    expect(result.isError).toBeFalsy();
    // `whoami` reports project 2 — the project this credential pins.
    expect(harness.calls).toContain("deleteDesignComponent:2:app-header:nothing uses it");
  });
});

describe("webfont guidance", () => {
  it("steers a webfont to styles/resources.json, never a per-page <link>", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const desc = (name: string) => tools.tools.find((t) => t.name === name)?.description ?? "";
    expect(desc("design_write_asset")).toMatch(/head of EVERY page/);
    expect(desc("design_write_asset")).toMatch(/@fontsource-variable\/inter@5\/index\.css/);
    expect(desc("design_write_page")).toMatch(/Do NOT put a webfont <link>/);
    expect(desc("design_write_tokens")).toMatch(/typography\.font-sans/);
    expect(desc("design_get_tokens")).toMatch(/`resources`/);
  });
});

describe("design_write_asset", () => {
  it("is registered, and names both writable shapes", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const tool = tools.tools.find((t) => t.name === "design_write_asset");

    expect(tool, "design_write_asset must be registered").toBeDefined();
    const description = tool?.description ?? "";
    // Both halves of the gap this closes. `styles/resources.json` especially:
    // it is the one the token tool does NOT write, and a caller who assumed
    // otherwise would keep looking for a tool that does not exist.
    expect(description).toMatch(/assets\//);
    expect(description).toMatch(/resources\.json/);
    // The wire shape, which is not guessable: content is TEXT, so an agent
    // that sent raw PNG bytes would store a mangled file.
    expect(description).toMatch(/base64/);
  });

  it("sends the path and content for the credential's project", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_write_asset",
      arguments: { path: "logo.svg", content: "<svg/>", profile: "main" },
    });

    expect(result.isError).toBeFalsy();
    expect(harness.calls).toContain("writeDesignAsset:2:logo.svg:6:none");
  });
});

describe("create_task", () => {
  it("accepts files so a spec can be hung on the task it belongs to", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const create = tools.tools.find((t) => t.name === "create_task");

    const props = Object.keys(create?.inputSchema.properties ?? {});
    expect(props).toEqual(expect.arrayContaining(["title", "files", "notes"]));
  });
});

describe("layout write tools", () => {
  // These go over the REAL transport like every other case in this file — the
  // parts that go wrong are the parts a helper test cannot see, and for these
  // tools that is the SHAPE of the operation object that reaches the client.

  it("registers all six", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    for (const name of [
      "design_create_group",
      "design_update_group",
      "design_reorder_group",
      "design_reorder_page",
      "design_delete_group",
      "design_arrange",
    ]) {
      expect(names, `${name} must be registered`).toContain(name);
    }
  });

  it("says the version is optional, because omitting it is the normal case", async () => {
    // An agent that never read must not be told it has to read first.
    const client = await connectedClient();
    const tools = await client.listTools();
    const tool = tools.tools.find((t) => t.name === "design_reorder_page");
    const description = tool?.description ?? "";
    expect(description).toMatch(/base_version/i);
    expect(description).toMatch(/optional|omit/i);
  });

  it("sends an operation and nothing else", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_create_group",
      arguments: { profile: "main", name: "Player" },
    });
    expect(result.isError).toBeFalsy();
    expect(harness.calls).toContain("writeLayoutOp:2");
    expect(JSON.parse(harness.layoutOps.at(-1) ?? "{}")).toEqual({
      op: { create_group: { name: "Player" } },
    });
  });

  it("forwards a supplied base_version untouched", async () => {
    const client = await connectedClient();
    await client.callTool({
      name: "design_reorder_group",
      arguments: { profile: "main", group_id: "g1", position: 2, base_version: 7 },
    });
    expect(JSON.parse(harness.layoutOps.at(-1) ?? "{}")).toEqual({
      base_version: 7,
      op: { reorder_group: { group_id: "g1", position: 2 } },
    });
  });

  it("names reorder_page's fields the way the route expects", async () => {
    // This is the one operation with optional fields INSIDE it, and the only
    // place a field name can go wrong silently: serde IGNORES a field it does
    // not know, so a `position` sent under any other name arrives as "no
    // position asked for" — the page is appended instead of placed, and the
    // write reports success for an edit nobody asked for.
    const client = await connectedClient();
    await client.callTool({
      name: "design_reorder_page",
      arguments: { profile: "main", route: "/settings", position: 2 },
    });
    expect(JSON.parse(harness.layoutOps.at(-1) ?? "{}")).toEqual({
      op: { reorder_page: { route: "/settings", position: 2 } },
    });
  });

  it("#501: design_delete_page trashes by route and carries the reason", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_delete_page",
      arguments: { profile: "main", route: "/draft", reason: "superseded by /settings" },
    });
    expect(result.isError).toBeFalsy();
    expect(harness.calls).toContain("trashDesignPage:2:/draft:superseded by /settings");
  });

  it("#501: design_delete_page refuses a missing reason before sending", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_delete_page",
      arguments: { profile: "main", route: "/draft", reason: "no" },
    });
    expect(result.isError).toBe(true);
    expect(harness.calls.some((c) => c.startsWith("trashDesignPage:") && c.endsWith(":no"))).toBe(false);
  });

  it("#501: design_delete_group sends a delete_group op", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_delete_group",
      arguments: { profile: "main", group_id: "g3" },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(harness.layoutOps.at(-1) ?? "{}")).toEqual({
      op: { delete_group: { group_id: "g3" } },
    });
  });

  it("#501: design_arrange sends the batch as `ops`, in order, and no `op`", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_arrange",
      arguments: {
        profile: "main",
        base_version: 4,
        ops: [
          { reorder_page: { route: "/a", group_id: "g1" } },
          { reorder_page: { route: "/b", group_id: "g1", position: 1 } },
          { delete_group: { group_id: "g2" } },
        ],
      },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(harness.layoutOps.at(-1) ?? "{}")).toEqual({
      base_version: 4,
      ops: [
        { reorder_page: { route: "/a", group_id: "g1" } },
        { reorder_page: { route: "/b", group_id: "g1", position: 1 } },
        { delete_group: { group_id: "g2" } },
      ],
    });
  });

  it("#501: design_arrange refuses an op the route would not know, before sending", async () => {
    const client = await connectedClient();
    const before = harness.layoutOps.length;
    const result = await client.callTool({
      name: "design_arrange",
      arguments: { profile: "main", ops: [{ reorder_page: { route: "/a" } }] },
    });
    expect(result.isError).toBe(true);
    const typo = await client.callTool({
      name: "design_arrange",
      arguments: { profile: "main", ops: [{ reorder_page: { route: "/a", postion: 2 } }] },
    });
    expect(typo.isError).toBe(true);
    expect(harness.layoutOps.length).toBe(before);
  });

  it("omits base_version entirely rather than sending null", async () => {
    // `null` would fail the route's `Option<i64>` deserialisation differently
    // from an absent key, so "not supplied" has to mean "key absent" — and the
    // KEYS are the only place that shows. `JSON.stringify` drops a key whose
    // value is `undefined`, so a tool that passed `base_version: undefined`
    // would serialise byte-for-byte like one that passed nothing, and an
    // assertion on the parsed JSON would pass either way and pin nothing.
    const client = await connectedClient();
    await client.callTool({
      name: "design_update_group",
      arguments: { profile: "main", group_id: "g1", name: "X" },
    });
    expect(harness.layoutOpKeys.at(-1)).toEqual(["op"]);
  });

  it("refuses a reorder_page that names neither a group nor a position", async () => {
    // The backend answers this with a 400, so a schema that let it through
    // would send every such call to a refusal it already knows the answer to.
    // The refusal is in the ARGUMENTS, which is where an agent can be told
    // early, and the message names what is missing.
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_reorder_page",
      arguments: { profile: "main", route: "/settings" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/group_id/);
    expect(JSON.stringify(result.content)).toMatch(/position/);
    // And nothing was written: the refusal came before the client was reached,
    // so there is no operation for the backend to reject.
    expect(harness.layoutOps).toHaveLength(0);
  });

  it("refuses a position below 1 on both reorder tools", async () => {
    // `position` is 1-based and the backend reads it as `usize`, so a negative
    // never reaches the range check that names the valid range: it fails
    // deserialisation at the extractor and the agent is told about a type
    // instead of about the slot. Refused in the ARGUMENTS, where the answer is
    // about the number it sent.
    const client = await connectedClient();
    for (const call of [
      {
        name: "design_reorder_group",
        arguments: { profile: "main", group_id: "g1", position: -1 },
      },
      {
        name: "design_reorder_page",
        arguments: { profile: "main", route: "/settings", position: -1 },
      },
    ]) {
      const result = await client.callTool(call);
      expect(result.isError, call.name).toBe(true);
    }
    // Neither write left: both were refused before the client was reached.
    expect(harness.layoutOps).toHaveLength(0);
  });
});

describe("#508 user-flow tools", () => {
  it("registers design_link_pages and design_unlink_pages, and explains the flow", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    expect(names).toContain("design_link_pages");
    expect(names).toContain("design_unlink_pages");
    const link = tools.tools.find((t) => t.name === "design_link_pages");
    expect(link?.description ?? "").toMatch(/Flow canvas/);
    expect(link?.description ?? "").toMatch(/new user/);
    const read = tools.tools.find((t) => t.name === "design_read_layout");
    expect(read?.description ?? "").toMatch(/edges/);
    expect(read?.description ?? "").toMatch(/positions/);
  });

  it("design_link_pages sends a link_pages op, omitting an absent label", async () => {
    const client = await connectedClient();
    const labelled = await client.callTool({
      name: "design_link_pages",
      arguments: { profile: "main", from: "/welcome", to: "/signup", label: "new user" },
    });
    expect(labelled.isError).toBeFalsy();
    expect(JSON.parse(harness.layoutOps.at(-1) ?? "{}")).toEqual({
      op: { link_pages: { from: "/welcome", to: "/signup", label: "new user" } },
    });
    await client.callTool({
      name: "design_link_pages",
      arguments: { profile: "main", from: "/welcome", to: "/login" },
    });
    expect(JSON.parse(harness.layoutOps.at(-1) ?? "{}")).toEqual({
      op: { link_pages: { from: "/welcome", to: "/login" } },
    });
  });

  it("design_unlink_pages sends by edge_id or by from+to, and refuses a mix", async () => {
    const client = await connectedClient();
    await client.callTool({ name: "design_unlink_pages", arguments: { profile: "main", edge_id: "e1" } });
    expect(JSON.parse(harness.layoutOps.at(-1) ?? "{}")).toEqual({ op: { unlink_pages: { edge_id: "e1" } } });
    await client.callTool({
      name: "design_unlink_pages",
      arguments: { profile: "main", from: "/a", to: "/b" },
    });
    expect(JSON.parse(harness.layoutOps.at(-1) ?? "{}")).toEqual({
      op: { unlink_pages: { from: "/a", to: "/b" } },
    });

    const before = harness.layoutOps.length;
    for (const args of [{}, { edge_id: "e1", from: "/a", to: "/b" }, { from: "/a" }]) {
      const result = await client.callTool({ name: "design_unlink_pages", arguments: { profile: "main", ...args } });
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    expect(harness.layoutOps.length).toBe(before);
  });

  it("design_arrange accepts the four flow ops in the route's wire shape", async () => {
    const client = await connectedClient();
    const ops = [
      { link_pages: { from: "/welcome", to: "/signup", label: "new user" } },
      { unlink_pages: { edge_id: "e1" } },
      { unlink_pages: { from: "/a", to: "/b" } },
      { update_link: { edge_id: "e2", label: "existing user" } },
      { update_link: { edge_id: "e2" } },
      { place_page: { route: "/welcome", x: 0, y: -120.5 } },
    ];
    const result = await client.callTool({ name: "design_arrange", arguments: { profile: "main", ops } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(harness.layoutOps.at(-1) ?? "{}")).toEqual({ ops });
  });

  it("design_arrange refuses malformed flow ops before sending (strict shapes)", async () => {
    const client = await connectedClient();
    const before = harness.layoutOps.length;
    for (const op of [
      { link_pages: { from: "/a" } },
      { link_pages: { from: "/a", to: "/b", lable: "typo" } },
      { unlink_pages: { edge_id: "e1", from: "/a", to: "/b" } },
      { place_page: { route: "/a", x: 1 } },
      { place_page: { route: "/a", x: "1", y: 2 } },
      { update_link: { label: "x" } },
    ]) {
      const result = await client.callTool({ name: "design_arrange", arguments: { profile: "main", ops: [op] } });
      expect(result.isError, JSON.stringify(op)).toBe(true);
    }
    expect(harness.layoutOps.length).toBe(before);
  });
});

describe("design_guide", () => {
  it("is registered with an optional topic, and page writes teach shadcn classes", async () => {
    const client = await connectedClient();
    const { tools } = await client.listTools();
    const guide = tools.find((t) => t.name === "design_guide");
    expect(guide).toBeDefined();
    expect((guide?.inputSchema.required ?? []) as string[]).not.toContain("topic");
    const page = tools.find((t) => t.name === "design_write_page");
    expect(page?.description).toContain("bg-primary");
    expect(page?.description).not.toContain("bg-[var(--accent)]");
  });
});

describe("whoami (end to end)", () => {
  it("passes both instruction blocks through and renders them readably", async () => {
    const instructions = { markdown: "## Reviewer\nReview only.", updated_at: "2026-10-06T10:00:00Z" };
    const project_instructions = { markdown: "Use pnpm.", updated_at: "2026-10-05T10:00:00Z" };
    harness.whoamiExtra = { instructions, project_instructions };
    const client = await connectedClient();
    const result = await client.callTool({ name: "whoami", arguments: { profile: "main" } });

    const parsed = body(result);
    expect(parsed.agent_id).toBe(1);
    expect(parsed.instructions).toEqual(instructions);
    expect(parsed.project_instructions).toEqual(project_instructions);
    const content = (result as { content: Array<{ text: string }> }).content;
    expect(content).toHaveLength(2);
    expect(content[1]!.text).toContain("## Reviewer\nReview only.");
    expect(content[1]!.text).toContain("Use pnpm.");
  });

  it("adds no second block when there are no instructions", async () => {
    harness.whoamiExtra = {
      instructions: { markdown: null, updated_at: null },
      project_instructions: { markdown: null, updated_at: null },
    };
    const client = await connectedClient();
    const result = await client.callTool({ name: "whoami", arguments: { profile: "main" } });
    expect((result as { content: unknown[] }).content).toHaveLength(1);
  });
});

describe("named themes (#619)", () => {
  it("design_write_tokens passes per-theme keys and the themes list through intact", async () => {
    const client = await connectedClient();
    const patch = {
      themes: [{ name: "dark" }, { name: "ocean", label: "Ocean" }, { name: "sea", rename_from: "bay" }],
      colors: { primary: { ocean: "#0af", dark: null } },
    };
    const result = await client.callTool({
      name: "design_write_tokens",
      arguments: { profile: "main", reason: "Try an ocean palette", patch },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(harness.payloads[0]!)).toEqual({ patch });
  });

  it("design_write_tokens passes a theme's appearance through, null included (#626)", async () => {
    const client = await connectedClient();
    const patch = { themes: [{ name: "dark", appearance: "dark" }, { name: "ocean", appearance: null }] };
    const result = await client.callTool({
      name: "design_write_tokens",
      arguments: { profile: "main", reason: "Mark ocean automatic again", patch },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(harness.payloads[0]!)).toEqual({ patch });
    const bad = await client.callTool({
      name: "design_write_tokens",
      arguments: { profile: "main", reason: "A bad appearance value", patch: { themes: [{ name: "ocean", appearance: "dim" }] } },
    });
    expect(bad.isError).toBe(true);
  });

  it("descriptions teach appearance and the reserved status bar (#626, #632)", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const desc = (name: string) => tools.tools.find((t) => t.name === name)?.description ?? "";
    expect(desc("design_write_tokens")).toMatch(/"appearance":"dark"/);
    expect(desc("design_write_tokens")).toMatch(/viewport starts below the status bar/);
    expect(desc("design_write_tokens")).not.toMatch(/--safe-top/);
    expect(desc("design_get_tokens")).toMatch(/appearance/);
  });

  it("design_screenshot takes any theme name and returns one image per theme for all", async () => {
    const client = await connectedClient();
    const one = await client.callTool({ name: "design_screenshot", arguments: { profile: "main", route: "/", theme: "ocean" } });
    expect(one.isError).toBeFalsy();
    expect(harness.calls).toContain("designScreenshot:2:/:ocean");
    const all = await client.callTool({ name: "design_screenshot", arguments: { profile: "main", route: "/", theme: "all" } });
    const content = all.content as Array<{ type: string; text?: string }>;
    expect(content.filter((c) => c.type === "image")).toHaveLength(3);
    expect(content.find((c) => c.type === "text")?.text ?? "").toMatch(/light, dark, ocean/);
    expect(content.find((c) => c.type === "text")?.text ?? "").toMatch(/ocean: font did not load/);
    const bad = await client.callTool({ name: "design_screenshot", arguments: { profile: "main", route: "/", theme: "Ocean" } });
    expect(bad.isError).toBe(true);
  });

  it("design_screenshot all with a partial reply shows images only for the themes that have one", async () => {
    const client = await connectedClient();
    const res = await client.callTool({ name: "design_screenshot", arguments: { profile: "main", route: "/partial", theme: "all" } });
    expect(res.isError).toBeFalsy();
    const content = res.content as Array<{ type: string; text?: string }>;
    expect(content.filter((c) => c.type === "image")).toHaveLength(1);
    const text = content.find((c) => c.type === "text")?.text ?? "";
    expect(text).toMatch(/one image per theme in order: light(?!,)/);
    expect(text).toMatch(/dark: Renderer timed out\./);
    expect(text).toMatch(/ocean: skipped: time budget/);
    const none = await client.callTool({ name: "design_screenshot", arguments: { profile: "main", route: "/none", theme: "all" } });
    expect(none.isError).toBe(true);
  });

  it("design_compare takes three themes with no cap of two", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "design_compare",
      arguments: { profile: "main", routes: ["/"], variants: [{ label: "Current" }], themes: ["light", "dark", "ocean"] },
    });
    expect(result.isError).toBeFalsy();
    expect(harness.calls).toContain("designCompare:2:light,dark,ocean");
  });

  it("descriptions teach themes", async () => {
    const client = await connectedClient();
    const tools = await client.listTools();
    const desc = (name: string) => tools.tools.find((t) => t.name === name)?.description ?? "";
    expect(desc("design_write_tokens")).toMatch(/Don't overwrite light/);
    expect(desc("design_write_tokens")).toMatch(/rename_from/);
    expect(desc("design_get_tokens")).toMatch(/`themes`/);
    expect(desc("design_screenshot")).toMatch(/'all'/);
    expect(desc("design_compare")).toMatch(/any theme the project declares/);
  });
});


// #720 / #1113: wake-ups ride the server's rules; the MCP passes them through.
describe("wake-up tools", () => {
  it("arms a timed wake-up with the server's field names", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: "create_wakeup",
      arguments: { profile: "main", trigger: "after_time", in_minutes: 5, note: "check deploy run 812" },
    });
    expect(result.isError).toBeFalsy();
    expect(harness.calls).toContain("createWakeup");
    expect(JSON.parse(harness.payloads.at(-1)!)).toEqual({ trigger: "after_time", in_minutes: 5, note: "check deploy run 812" });
  });

  it("refuses an after_time rule with no time, before calling the server", async () => {
    const client = await connectedClient();
    const result = await client.callTool({ name: "create_wakeup", arguments: { profile: "main", trigger: "after_time", note: "x" } });
    expect(result.isError).toBe(true);
    expect(harness.calls).not.toContain("createWakeup");
  });

  it("lists your own rules by default, everyone's with all=true", async () => {
    const client = await connectedClient();
    await client.callTool({ name: "list_wakeups", arguments: { profile: "main", status: "armed" } });
    await client.callTool({ name: "list_wakeups", arguments: { profile: "main", all: true } });
    expect(harness.calls).toContain("listWakeups:1:armed");
    expect(harness.calls).toContain("listWakeups:all:any");
  });

  it("cancels a rule", async () => {
    const client = await connectedClient();
    const result = await client.callTool({ name: "update_wakeup", arguments: { profile: "main", id: 9, action: "cancel" } });
    expect(body(result).status).toBe("cancelled");
    expect(harness.calls).toContain("actOnWakeup:9:cancel");
  });
});


// #1085: a fresh session lists only core; groups switch on by request.
describe("tool groups (#1085)", () => {
  const names = async (client: Client) => (await client.listTools()).tools.map((t) => t.name);

  it("lists only core tools by default, plus design_guide to learn from", async () => {
    const client = await connectedClient(twoProfileRepo(null));
    const listed = await names(client);
    expect(listed).toContain("whoami");
    expect(listed).toContain("create_wakeup");
    expect(listed).toContain("enable_tools");
    expect(listed).toContain("design_guide");
    expect(listed).not.toContain("design_write_page");
    expect(listed).not.toContain("toolbox_list");
    expect(listed).not.toContain("create_agent");
    expect(listed.some((n) => n.startsWith("db_"))).toBe(false);
  });

  it("enable_tools shows a group and notifies the client; disable_tools hides it again", async () => {
    const client = await connectedClient(twoProfileRepo(null));
    let notified = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      notified += 1;
    });
    await client.callTool({ name: "enable_tools", arguments: { groups: ["design"] } });
    expect(await names(client)).toContain("design_write_page");
    await client.callTool({ name: "disable_tools", arguments: { groups: ["design"] } });
    expect(await names(client)).not.toContain("design_write_page");
    await new Promise((r) => setTimeout(r, 0));
    expect(notified).toBe(2);
  });

  it("tells a stale client how to turn a hidden tool on", async () => {
    const client = await connectedClient(twoProfileRepo(null));
    const result = await client.callTool({ name: "design_write_page", arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain('enable_tools({"groups":["design"]})');
  });

  it("remembers the pick for the profile, so the next session starts with it", async () => {
    const configPath = twoProfileRepo(null);
    const first = await connectedClient(configPath);
    // Two profiles: the pick is remembered against the one this terminal chose.
    await first.callTool({ name: "select_profile", arguments: { profile: "main" } });
    await first.callTool({ name: "enable_tools", arguments: { groups: ["toolbox"] } });
    const second = await connectedClient(configPath);
    await second.callTool({ name: "select_profile", arguments: { profile: "main" } });
    expect(await names(second)).toContain("toolbox_list");
    // The other profile in the same repo keeps its own (core-only) start.
    const third = await connectedClient(configPath);
    await third.callTool({ name: "select_profile", arguments: { profile: "reviewer" } });
    expect(await names(third)).not.toContain("toolbox_list");
  });

  it("whoami reports the groups and what each would add", async () => {
    const client = await connectedClient(twoProfileRepo(null));
    const parsed = body(await client.callTool({ name: "whoami", arguments: { profile: "main" } }));
    const groups = parsed.tool_groups as Array<{ group: string; enabled: boolean; tools: number }>;
    expect(groups.find((g) => g.group === "core")!.enabled).toBe(true);
    const design = groups.find((g) => g.group === "design")!;
    expect(design.enabled).toBe(false);
    expect(design.tools).toBeGreaterThan(10);
  });
});

describe("dump_channel (end to end, #1211)", () => {
  const seedRows = () => {
    harness.dumpRows = [
      { id: 41, sender_label: "Alice", body_markdown: "hello", reply_to: null, thread_root: null, client_nonce: "n41", attachments: [] },
      {
        id: 42,
        sender_label: "Bob",
        body_markdown: "the spec",
        reply_to: 41,
        thread_root: 41,
        client_nonce: "n42",
        attachments: [{ name: "spec.pdf", url: "/media/k/spec.pdf" }],
      },
    ];
  };

  it("returns a plain-text dump inline, never touching the read cursor", async () => {
    seedRows();
    const client = await connectedClient();
    const result = await client.callTool({ name: "dump_channel", arguments: { channel: 7, profile: "main" } });
    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain("[41] Alice: hello");
    expect(text).toContain("[42] Bob (reply to #41): the spec");
    expect(text).toContain("[attachments: spec.pdf (/media/k/spec.pdf)]");
    expect(text).not.toContain("client_nonce");
    // unread:false on every page — a dump must not consume the inbox.
    expect(harness.calls.filter((c) => c.startsWith("listMessages"))).toEqual(["listMessages:7:0:false"]);
  });

  it("writes the dump to .taskflow/attachments in file mode and returns the path", async () => {
    seedRows();
    const configPath = twoProfileRepo(null);
    const client = await connectedClient(configPath);
    const parsed = body(
      await client.callTool({ name: "dump_channel", arguments: { channel: 7, deliver: "file", profile: "main" } }),
    );
    expect(parsed.name).toBe("channel-7.txt");
    expect(parsed.message_count).toBe(2);
    const written = readFileSync(parsed.path as string, "utf8");
    expect(written).toContain("[42] Bob (reply to #41): the spec");
  });

  it("posts the dump as a .txt attachment in message mode, to the given channel", async () => {
    seedRows();
    const client = await connectedClient();
    const parsed = body(
      await client.callTool({
        name: "dump_channel",
        arguments: { channel: 7, deliver: "message", deliver_channel: 3, profile: "main" },
      }),
    );
    expect(parsed.channel).toBe(3);
    expect(parsed.filename).toBe("channel-7.txt");
    expect(harness.sentMessages).toHaveLength(1);
    const sent = harness.sentMessages[0]!;
    expect(sent.channel).toBe(3);
    expect(sent.body_markdown).toContain("Channel 7 dump attached");
    const atts = sent.attachments as Array<{ filename: string; text: string }>;
    expect(atts).toHaveLength(1);
    expect(atts[0]!.filename).toBe("channel-7.txt");
    expect(atts[0]!.text).toContain("[41] Alice: hello");
  });

  it("forwards a from/until date range to the backend on every page", async () => {
    seedRows();
    const client = await connectedClient();
    const result = await client.callTool({
      name: "dump_channel",
      arguments: { channel: 7, from: "2026-01-02", until: "2026-01-05", profile: "main" },
    });
    expect(result.isError).toBeFalsy();
    expect(harness.calls.filter((c) => c.startsWith("listMessages"))).toEqual([
      "listMessages:7:0:false:from=2026-01-02until=2026-01-05",
    ]);
  });

  it("refuses deliver_channel/body outside message mode, without fetching", async () => {
    seedRows();
    const client = await connectedClient();
    const result = await client.callTool({
      name: "dump_channel",
      arguments: { channel: 7, deliver_channel: 3, profile: "main" },
    });
    expect(result.isError).toBe(true);
    expect(harness.calls.filter((c) => c.startsWith("listMessages"))).toEqual([]);
  });
});

describe("get_task (end to end, #1477)", () => {
  it("returns the task whole — row, attachments and comments ride along", async () => {
    harness.taskDetail = {
      id: 42,
      title: "Ship it",
      status: "not_started",
      attachments: [{ id: 1, name: "spec.pdf" }],
      comments: [
        { id: 7, actor_label: "dalmasonto", body_markdown: "first note" },
        { id: 9, actor_label: "Claude (main)", body_markdown: "second note" },
      ],
    };
    const client = await connectedClient();
    const parsed = body(await client.callTool({ name: "get_task", arguments: { task: 42, profile: "main" } }));
    expect(harness.calls).toContain("getTask:42");
    expect(parsed.title).toBe("Ship it");
    expect(parsed.comments).toHaveLength(2);
    expect((parsed.attachments as unknown[])).toHaveLength(1);
  });
});

describe("send_dm (end to end, #721)", () => {
  it("finds-or-creates the pair DM, then posts into it", async () => {
    const client = await connectedClient();
    const parsed = body(
      await client.callTool({
        name: "send_dm",
        arguments: { recipient: { kind: "user", id: 7 }, body: "privately, please", profile: "main" },
      }),
    );
    expect(harness.calls).toContain("openDirect:user:7");
    expect(parsed.channel).toBe(55);
    expect(harness.sentMessages).toHaveLength(1);
    expect(harness.sentMessages[0]).toMatchObject({ channel: 55, body_markdown: "privately, please" });
  });
});

describe("task dependencies (end to end, #1129)", () => {
  it("forwards ready=true on list_tasks", async () => {
    const client = await connectedClient();
    const result = await client.callTool({ name: "list_tasks", arguments: { ready: true, profile: "main" } });
    expect(result.isError).toBeFalsy();
    expect(harness.listTasksReady).toBe(true);
  });

  it("routes cursor/q/counts calls to the unified query endpoint, plain calls stay legacy (#1031)", async () => {
    const client = await connectedClient();
    const queried = body(
      await client.callTool({ name: "list_tasks", arguments: { q: "alpha", counts_by: "status", profile: "main" } }),
    );
    expect(harness.calls).toContain("taskQuery:cursor=:q=alpha:counts=status");
    expect(queried.has_more).toBe(false);
    expect(harness.calls).not.toContain("listTasks");
  });

  it("posts a relation through create_task_relation", async () => {
    const client = await connectedClient();
    const parsed = body(
      await client.callTool({
        name: "create_task_relation",
        arguments: { task: 7, source_task: 9, target_task: 7, kind: "blocks", profile: "main" },
      }),
    );
    expect(harness.calls).toContain("createRelation:7:9->7:blocks");
    expect(parsed).toMatchObject({ id: 9, source_task: 9, target_task: 7, kind: "blocks" });
  });

  it("forwards a multi-keyword search with its corpora", async () => {
    const client = await connectedClient();
    const parsed = body(
      await client.callTool({
        name: "search",
        arguments: { keywords: ["alpha", "beta"], in: ["tasks", "messages"], match: "all", profile: "main" },
      }),
    );
    expect(harness.calls).toContain("search:alpha,beta:tasks+messages:all");
    expect(parsed.keywords).toEqual(["alpha", "beta"]);
  });
});

describe("launch_agent registration (#932)", () => {
  it("is a core tool, visible without enable_tools", async () => {
    const client = await connectedClient();
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain("launch_agent");
  });
});

describe("claim_message (#1496, over the #1095 claims API)", () => {
  it("claims with a duration and releases explicitly", async () => {
    const client = await connectedClient();
    const claimed = body(
      await client.callTool({ name: "claim_message", arguments: { message: 42, minutes: 15, profile: "main" } }),
    );
    expect(harness.calls).toContain("claimMessage:42:15");
    expect(claimed.claimer_label).toBe("Claude (main)");

    const released = body(await client.callTool({ name: "release_message_claim", arguments: { message: 42, profile: "main" } }));
    expect(harness.calls).toContain("releaseMessageClaim:42");
    expect(released.released).toBe(true);
  });
});

describe("channel state + task handoff (#1498)", () => {
  it("sets and reads the pinned room state, and writes a task handoff", async () => {
    const client = await connectedClient();
    const state = body(
      await client.callTool({ name: "set_channel_state", arguments: { channel: 7, body: "Working on X; next: tests", profile: "main" } }),
    );
    expect(harness.calls).toContain("setChannelState:7");
    expect(state.current.body_markdown).toBe("Working on X; next: tests");

    const read = body(await client.callTool({ name: "get_channel_state", arguments: { channel: 7, profile: "main" } }));
    expect(harness.calls).toContain("getChannelState:7:false");
    expect(read.current.body_markdown).toBe("working on X");

    const handoff = body(
      await client.callTool({ name: "set_task_handoff", arguments: { task: 42, body: "State: done. Next: review.", profile: "main" } }),
    );
    expect(harness.calls).toContain("setTaskHandoff:42");
    expect(handoff.current.body_markdown).toBe("State: done. Next: review.");
  });

  it("lists own sessions and ends one by id", async () => {
    const client = await connectedClient();
    const listed = body(await client.callTool({ name: "list_sessions", arguments: { profile: "main" } }));
    expect(harness.calls).toContain("listSessions");
    expect((listed as unknown[]).length).toBe(1);
    const ended = body(await client.callTool({ name: "end_session", arguments: { session: 11, profile: "main" } }));
    expect(harness.calls).toContain("closeSession:11");
    expect(ended.status).toBe("disconnected");
  });
});

describe("workflows (#1475)", () => {
  it("creates, lists, assigns and advances through the client", async () => {
    const client = await connectedClient();
    const created = body(
      await client.callTool({
        name: "create_workflow",
        arguments: { name: "Feature build", steps: [{ key: "design", title: "Design" }], profile: "main" },
      }),
    );
    expect(harness.calls).toContain("createWorkflow:Feature build");
    expect(created.id).toBe(31);

    body(await client.callTool({ name: "list_workflows", arguments: { profile: "main" } }));
    expect(harness.calls).toContain("listWorkflows");

    const assigned = body(
      await client.callTool({ name: "assign_task_workflow", arguments: { task: 42, workflow_id: 31, profile: "main" } }),
    );
    expect(harness.calls).toContain("assignTaskWorkflow:42:31:");
    expect(assigned.workflow_step).toBe("design");

    const advanced = body(await client.callTool({ name: "advance_task_workflow", arguments: { task: 42, profile: "main" } }));
    expect(harness.calls).toContain("advanceTaskWorkflow:42:");
    expect(advanced.workflow_step).toBe("build");
  });
});
