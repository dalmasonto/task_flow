/**
 * #932: `launch_agent` — mint-or-reuse an agent and start it in tmux, all
 * server-side from the calling agent's side. The calling agent NEVER sees
 * the minted key: it is written straight into `.taskflow.json` (merged,
 * other profiles untouched, file mode kept, the file gitignored) and the
 * result carries only the identifier + display name. Requires the caller's
 * key to hold `agents:manage` (enforced at mint, server-side).
 *
 * Starting is detached (`tmux new -d -A`): the caller is not attaching to
 * the new agent's pane. When there is no tmux or no saved start command the
 * agent is still minted/configured and the result says `started: false`
 * with the reason — `taskflow start <profile>` finishes the job later.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { TaskflowClient, type CreateAgentInput, type MintedAgent, type Whoami } from "./client.js";
import { findConfigPath, loadConfigFile, resolveProfile, type TaskflowConfig } from "./config.js";
import { addProfile } from "./mint.js";
import { startTmuxArgs, tmuxSessionName } from "./start.js";

export interface LaunchResult {
  identifier: string;
  display_name: string;
  profile: string;
  started: boolean;
  detail?: string;
}

export interface LaunchDeps {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Mint seam (the caller's own client in production). */
  mintAgent?: (input: CreateAgentInput) => Promise<MintedAgent>;
  /** Per-profile whoami seam; default builds a client from the loaded config. */
  whoamiFor?: (profile: string) => Promise<Whoami>;
  tmuxInstalled?: () => boolean;
  /** Is this profile's tmux session already running? Default: `tmux has-session`. */
  sessionExists?: (sessionName: string) => boolean;
  spawnTmux?: (args: string[]) => number;
}

function defaultTmuxInstalled(): boolean {
  return spawnSync(process.platform === "win32" ? "where" : "which", ["tmux"], { encoding: "utf8" }).status === 0;
}

/** Keep the credential file out of git, as the dashboard snippet assumes. */
function ensureGitignored(dir: string): void {
  const gitignore = join(dir, ".gitignore");
  try {
    const current = readFileSync(gitignore, "utf8");
    if (!current.split("\n").some((l) => l.trim() === ".taskflow.json")) {
      writeFileSync(gitignore, `${current.endsWith("\n") || current === "" ? current : `${current}\n`}.taskflow.json\n`, "utf8");
    }
  } catch {
    writeFileSync(gitignore, ".taskflow.json\n", "utf8");
  }
}

/** Display-name prefix per runtime, for agents minted without an explicit name. */
const RUNTIME_LABEL: Record<string, string> = {
  claude: "Claude",
  "claude-code": "Claude",
  codex: "Codex",
  gemini: "Gemini",
  opencode: "OpenCode",
  cursor: "Cursor",
  copilot: "Copilot",
};

export function defaultDisplayName(provider: string | undefined, profile: string): string {
  const label = RUNTIME_LABEL[(provider ?? "").trim().toLowerCase()] ?? "Agent";
  return `${label} (${profile})`;
}

const PROFILE_RE = /^[a-z0-9][a-z0-9_-]*$/;

export async function launchAgent(
  args: {
    profile?: string;
    display_name?: string;
    provider?: string;
    instructions_markdown?: string;
    start_command?: string;
  },
  deps: LaunchDeps = {},
): Promise<LaunchResult> {
  if (!deps.mintAgent) throw new Error("launch_agent needs a minting client (internal wiring error).");
  let configPath: string;
  let config: TaskflowConfig;
  try {
    configPath = findConfigPath({ configPath: deps.configPath, env: deps.env });
    config = loadConfigFile(configPath);
  } catch (err) {
    throw new Error(
      `${(err as Error).message} Link an agent first (dashboard Connect agents page) so this repo has a .taskflow.json to launch from.`,
    );
  }
  const cwd = dirname(configPath);
  const tmuxInstalled = deps.tmuxInstalled ?? defaultTmuxInstalled;
  const spawnTmux =
    deps.spawnTmux ?? ((a: string[]) => spawnSync("tmux", a, { stdio: "ignore", env: deps.env }).status ?? 1);

  const name = args.profile?.trim();
  const existing = name ? config.profiles[name] : undefined;

  let identifier: string;
  let displayName: string;
  let startCommand: string | null;
  let projectId: number;

  if (existing && name) {
    const whoamiFor =
      deps.whoamiFor ??
      (async (profile: string) => {
        const resolved = resolveProfile(config, { profile, env: deps.env, configPath });
        return new TaskflowClient({ server: resolved.server, key: resolved.key }).whoami();
      });
    const who = await whoamiFor(name);
    identifier = who.identifier;
    displayName = who.display_name;
    startCommand = who.start_command?.trim() ? who.start_command.trim() : null;
    projectId = who.project;
  } else {
    const profileName = name ?? "";
    if (!PROFILE_RE.test(profileName)) {
      throw new Error("Pass `profile` (lowercase letters, digits, - or _), or an existing profile name to reuse.");
    }
    const display = args.display_name?.trim() || defaultDisplayName(args.provider, profileName);
    const minted = await deps.mintAgent({
      display_name: display,
      profile: profileName,
      ...(args.instructions_markdown !== undefined ? { instructions_markdown: args.instructions_markdown } : {}),
      ...(args.provider !== undefined ? { runtime: args.provider } : {}),
      ...(args.start_command !== undefined ? { start_command: args.start_command } : {}),
      project_root: cwd,
    });
    // The key exists only in `minted` — write it to the config file and
    // never return or log it anywhere.
    const next = addProfile(config, profileName, minted.taskflow_profile);
    const mode = existsSync(configPath) ? statSync(configPath).mode : 0o600;
    writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode });
    ensureGitignored(cwd);
    identifier = minted.identifier;
    displayName = minted.display_name;
    startCommand = args.start_command?.trim() ? args.start_command.trim() : null;
    projectId = minted.project;
  }

  if (!startCommand) {
    return {
      identifier,
      display_name: displayName,
      profile: name ?? "",
      started: false,
      detail: "No saved start command for this agent. Set one in its dashboard Run dialog (Start command section), then `taskflow start <profile>` runs it.",
    };
  }
  if (!tmuxInstalled()) {
    return {
      identifier,
      display_name: displayName,
      profile: name ?? "",
      started: false,
      detail: "tmux isn't installed on this machine. Install it, then `taskflow start <profile>` runs the saved command.",
    };
  }
  const profileName = name ?? "";
  const sessionExists =
    deps.sessionExists ??
    ((session: string) => spawnSync("tmux", ["has-session", "-t", session], { encoding: "utf8", env: deps.env }).status === 0);
  if (sessionExists(tmuxSessionName(profileName, projectId))) {
    return { identifier, display_name: displayName, profile: profileName, started: true, detail: "already running in tmux" };
  }
  const code = spawnTmux(startTmuxArgs({ profile: profileName, projectId, cwd, startCommand, detached: true }));
  if (code !== 0) {
    return {
      identifier,
      display_name: displayName,
      profile: profileName,
      started: false,
      detail: `tmux exited with status ${code}; the agent is configured — try \`taskflow start ${profileName}\` in a terminal to see why.`,
    };
  }
  return { identifier, display_name: displayName, profile: profileName, started: true };
}
