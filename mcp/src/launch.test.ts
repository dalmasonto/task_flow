import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { defaultDisplayName, launchAgent } from "./launch.js";
import type { CreateAgentInput, MintedAgent, Whoami } from "./client.js";

const SECRET = "SECRET-KEY-DO-NOT-LEAK";

function repoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tf-launch-"));
  writeFileSync(
    join(dir, ".taskflow.json"),
    JSON.stringify({
      server: "http://localhost:8000",
      project: 2,
      default_profile: "main",
      profiles: { main: { agent_id: 1, key: "main-key", display_name: "Main" } },
    }),
  );
  return dir;
}

function fakeMint(calls: CreateAgentInput[]): (i: CreateAgentInput) => Promise<MintedAgent> {
  return async (input) => {
    calls.push(input);
    return {
      agent_id: 9,
      identifier: `agent:2:x:${input.profile}`,
      display_name: input.display_name,
      project: 2,
      profile: input.profile,
      instructions_applied: false,
      scopes: [],
      key: SECRET,
      taskflow_profile: { agent_id: 9, key: SECRET, display_name: input.display_name },
    };
  };
}

const who = (over: Partial<Whoami>): Whoami => ({
  agent_id: 1,
  display_name: "Main",
  identifier: "agent:2:x:main",
  project: 2,
  status: "busy",
  ...over,
});

describe("launchAgent (#932)", () => {
  it("derives the default display name from the runtime, not always Claude (#51)", async () => {
    expect(defaultDisplayName("codex", "bot1")).toBe("Codex (bot1)");
    expect(defaultDisplayName(undefined, "bot2")).toBe("Agent (bot2)");

    const dir = repoDir();
    const mintCalls: CreateAgentInput[] = [];
    await launchAgent(
      { profile: "bot1", provider: "codex" },
      {
        configPath: join(dir, ".taskflow.json"),
        mintAgent: fakeMint(mintCalls),
        tmuxInstalled: () => false,
      },
    );
    expect(mintCalls[0]?.display_name).toBe("Codex (bot1)");
    expect(mintCalls[0]?.runtime).toBe("codex");
  });

  it("mints a new agent, writes only its profile to .taskflow.json, starts it detached — and never surfaces the key", async () => {
    const dir = repoDir();
    const mintCalls: CreateAgentInput[] = [];
    const spawned: string[][] = [];
    const result = await launchAgent(
      { profile: "worker", display_name: "Worker", provider: "claude-code", start_command: "claude --go" },
      {
        configPath: join(dir, ".taskflow.json"),
        mintAgent: fakeMint(mintCalls),
        tmuxInstalled: () => true,
        sessionExists: () => false,
        spawnTmux: (args) => {
          spawned.push(args);
          return 0;
        },
      },
    );
    expect(result).toEqual({ identifier: "agent:2:x:worker", display_name: "Worker", profile: "worker", started: true });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(mintCalls).toEqual([
      expect.objectContaining({ display_name: "Worker", profile: "worker", runtime: "claude-code", start_command: "claude --go" }),
    ]);

    const written = JSON.parse(readFileSync(join(dir, ".taskflow.json"), "utf8")) as {
      default_profile?: string;
      profiles: Record<string, { key: string }>;
    };
    // Merged, never destructive: main is untouched, default_profile unmoved.
    expect(written.profiles.main?.key).toBe("main-key");
    expect(written.profiles.worker?.key).toBe(SECRET);
    expect(written.default_profile).toBe("main");
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".taskflow.json");

    expect(spawned).toEqual([
      ["new", "-d", "-s", "worker__proj2", "-e", "TASKFLOW_PROFILE=worker", "-c", dir, "claude --go; exec $SHELL"],
    ]);
  });

  it("does not spawn a second session when the agent is already running", async () => {
    const dir = repoDir();
    const spawn = vi.fn(() => 0);
    const result = await launchAgent(
      { profile: "main" },
      {
        configPath: join(dir, ".taskflow.json"),
        mintAgent: fakeMint([]),
        whoamiFor: async () => who({ start_command: "claude --saved" }),
        tmuxInstalled: () => true,
        sessionExists: () => true,
        spawnTmux: spawn,
      },
    );
    expect(result).toMatchObject({ started: true, detail: "already running in tmux" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reuses an existing profile without minting, using its saved start command", async () => {
    const dir = repoDir();
    const spawned: string[][] = [];
    const result = await launchAgent(
      { profile: "main" },
      {
        configPath: join(dir, ".taskflow.json"),
        mintAgent: async () => {
          throw new Error("must not mint");
        },
        whoamiFor: async () => who({ start_command: "claude --saved" }),
        tmuxInstalled: () => true,
        sessionExists: () => false,
        spawnTmux: (args) => {
          spawned.push(args);
          return 0;
        },
      },
    );
    expect(result.started).toBe(true);
    expect(result.identifier).toBe("agent:2:x:main");
    expect(spawned[0]?.[spawned[0].length - 1]).toBe("claude --saved; exec $SHELL");
  });

  it("reports started:false (no spawn) when no start command is saved", async () => {
    const dir = repoDir();
    const spawn = vi.fn(() => 0);
    const result = await launchAgent(
      { profile: "main" },
      {
        configPath: join(dir, ".taskflow.json"),
        mintAgent: fakeMint([]),
        whoamiFor: async () => who({ start_command: null }),
        tmuxInstalled: () => true,
        spawnTmux: spawn,
      },
    );
    expect(result.started).toBe(false);
    expect(result.detail).toContain("No saved start command");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("mints and configures a new agent even with no start command, started:false", async () => {
    const dir = repoDir();
    const spawn = vi.fn(() => 0);
    const result = await launchAgent(
      { profile: "bare" },
      {
        configPath: join(dir, ".taskflow.json"),
        mintAgent: fakeMint([]),
        tmuxInstalled: () => true,
        spawnTmux: spawn,
      },
    );
    expect(result.started).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    const written = JSON.parse(readFileSync(join(dir, ".taskflow.json"), "utf8")) as { profiles: Record<string, unknown> };
    expect(written.profiles.bare).toBeDefined();
    expect(existsSync(join(dir, ".gitignore"))).toBe(true);
  });
});
