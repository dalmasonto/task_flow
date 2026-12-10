import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { runStart, shellQuote, startTmuxArgs, startTmuxLine, tmuxSessionName, type InstallCommand } from "./start.js";
import type { Whoami } from "./client.js";

/** Parity with v2_fe/src/lib/launch-command.test.ts: the same fixture strings
 *  the dashboard's Run dialog produces, with the saved command in place of
 *  the composed CLI part. Drift on either side fails a test. */
describe("startTmuxLine (parity with launch-command.ts)", () => {
  it("starts claude in a named session pinned to the profile", () => {
    expect(startTmuxLine({ profile: "main", projectId: 2, startCommand: "claude" })).toBe(
      "tmux new -A -s main__proj2 -e TASKFLOW_PROFILE=main 'claude; exec $SHELL'",
    );
  });

  it("adds the repo, quoting an apostrophe the POSIX way", () => {
    expect(
      startTmuxLine({ profile: "main", projectId: 2, cwd: "/home/me/it's repo", startCommand: "codex --dangerously-bypass-approvals-and-sandbox -m gpt-5" }),
    ).toBe(
      `tmux new -A -s main__proj2 -e TASKFLOW_PROFILE=main -c '/home/me/it'\\''s repo' 'codex --dangerously-bypass-approvals-and-sandbox -m gpt-5; exec $SHELL'`,
    );
  });

  it("quotes and names like the frontend helpers", () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
    expect(tmuxSessionName("re:viewer", 10)).toBe("re-viewer__proj10");
  });

  it("builds the spawn argv (no shell quoting on the payload)", () => {
    expect(startTmuxArgs({ profile: "main", projectId: 2, cwd: "/repo", startCommand: "claude --go" })).toEqual([
      "new",
      "-A",
      "-s",
      "main__proj2",
      "-e",
      "TASKFLOW_PROFILE=main",
      "-c",
      "/repo",
      "claude --go; exec $SHELL",
    ]);
  });
});

function configDir(profiles: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "tf-start-"));
  writeFileSync(
    join(dir, ".taskflow.json"),
    JSON.stringify({
      server: "http://localhost:8000",
      project: 2,
      profiles: Object.fromEntries(profiles.map((p) => [p, { agent_id: 1, key: "k" }])),
    }),
  );
  return dir;
}

function capture() {
  const lines: string[] = [];
  return { lines, log: (l: string) => lines.push(l) };
}

const who = (over: Partial<Whoami>): Whoami => ({
  agent_id: 1,
  display_name: "A",
  identifier: "agent:2:x:main",
  project: 2,
  status: "busy",
  ...over,
});

describe("runStart", () => {
  it("runs the picked profile's saved command with an explicit profile (no picker)", async () => {
    const dir = configDir(["main", "reviewer"]);
    const spawned: string[][] = [];
    const { lines, log } = capture();
    const code = await runStart(["reviewer"], {
      configPath: join(dir, ".taskflow.json"),
      log,
      interactive: false,
      prompt: async () => {
        throw new Error("picker must not run");
      },
      whoamiFor: async (name) =>
        who({ display_name: name, provider: "anthropic", start_command: name === "reviewer" ? "codex --go" : "claude --go" }),
      tmuxInstalled: () => true,
      spawnTmux: (args) => {
        spawned.push(args);
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(spawned).toEqual([
      ["new", "-A", "-s", "reviewer__proj2", "-e", "TASKFLOW_PROFILE=reviewer", "-c", dir, "codex --go; exec $SHELL"],
    ]);
    expect(lines.join("\n")).toContain("Starting reviewer");
  });

  it("lists profiles (name, provider, online) and picks by number", async () => {
    const dir = configDir(["main", "reviewer", "third"]);
    const spawned: string[][] = [];
    const { lines, log } = capture();
    const whoamiFor = async (name: string) =>
      who({
        display_name: name,
        provider: name === "main" ? "anthropic" : name === "reviewer" ? "openai" : null,
        status: name === "third" ? "offline" : "busy",
        start_command: name === "third" ? null : `${name}-cmd`,
      });
    const code = await runStart([], {
      configPath: join(dir, ".taskflow.json"),
      log,
      interactive: true,
      prompt: async () => "2",
      whoamiFor,
      tmuxInstalled: () => true,
      spawnTmux: (args) => {
        spawned.push(args);
        return 0;
      },
    });
    expect(code).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("main — anthropic · online");
    expect(text).toContain("reviewer — openai · online");
    expect(text).toContain("third — unknown provider · offline · no start command saved");
    expect(spawned[0]).toContain("reviewer__proj2");
    expect(spawned[0]?.[spawned[0].length - 1]).toBe("reviewer-cmd; exec $SHELL");
  });

  it("refuses without a saved start command and never spawns", async () => {
    const dir = configDir(["main"]);
    const spawn = vi.fn(() => 0);
    const code = await runStart(["main"], {
      configPath: join(dir, ".taskflow.json"),
      log: () => {},
      interactive: false,
      whoamiFor: async () => who({ start_command: null }),
      tmuxInstalled: () => true,
      spawnTmux: spawn,
    });
    expect(code).toBe(1);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("without a TTY and without a profile argument, lists and refuses to guess", async () => {
    const dir = configDir(["main", "reviewer"]);
    const { lines, log } = capture();
    const code = await runStart([], {
      configPath: join(dir, ".taskflow.json"),
      log,
      interactive: false,
      whoamiFor: async (name) => who({ display_name: name, provider: "anthropic", start_command: "claude" }),
      tmuxInstalled: () => true,
      spawnTmux: () => 0,
    });
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("taskflow start <profile>");
  });

  it("installs tmux only after an explicit yes, never silently", async () => {
    const dir = configDir(["main"]);
    const install: InstallCommand = { command: "sudo", args: ["apt-get", "install", "-y", "tmux"], display: "sudo apt-get install -y tmux" };
    const runInstall = vi.fn(() => 0);
    let installed = false;

    const declined = await runStart(["main"], {
      configPath: join(dir, ".taskflow.json"),
      log: () => {},
      interactive: true,
      prompt: async () => "n",
      whoamiFor: async () => who({ start_command: "claude" }),
      tmuxInstalled: () => installed,
      installCommand: () => install,
      runInstall,
      spawnTmux: () => 0,
    });
    expect(declined).toBe(1);
    expect(runInstall).not.toHaveBeenCalled();

    const accepted = await runStart(["main"], {
      configPath: join(dir, ".taskflow.json"),
      log: () => {},
      interactive: true,
      prompt: async () => "y",
      whoamiFor: async () => who({ start_command: "claude" }),
      tmuxInstalled: () => installed,
      installCommand: () => install,
      runInstall: (cmd) => {
        installed = true;
        return runInstall(cmd);
      },
      spawnTmux: () => 0,
    });
    expect(accepted).toBe(0);
    expect(runInstall).toHaveBeenCalledWith(install);
  });
});
