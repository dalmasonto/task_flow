/**
 * #1088: `taskflow start [profile]` — list the profiles in `.taskflow.json`,
 * pick one, and run its SAVED start command inside its tmux session:
 *
 *   tmux new -A -s <profile>__proj<id> -e TASKFLOW_PROFILE=<profile> -c <repo> '<start_command>; exec $SHELL'
 *
 * The builder below mirrors `v2_fe/src/lib/launch-command.ts` exactly (the
 * two packages can't share an import); `start.test.ts` pins the same fixture
 * strings as the frontend's `launch-command.test.ts`, so drift fails a test
 * on one side or the other. `-A` attaches when the session already exists.
 *
 * tmux missing: show the platform install command and run it ONLY after an
 * explicit yes at a TTY prompt. Never silently.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname } from "node:path";

import { TaskflowClient, type Whoami } from "./client.js";
import { findConfigPath, loadConfigFile, resolveProfile, type TaskflowConfig } from "./config.js";

/** POSIX single-quote a string for a shell (mirrors launch-command.ts). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `<profile>__proj<projectId>`, sanitized (mirrors launch-command.ts). */
export function tmuxSessionName(profile: string, projectId: number): string {
  return `${profile.replace(/[^a-zA-Z0-9_-]/g, "-")}__proj${projectId}`;
}

/** The full one-liner as the dashboard's Run dialog builds it, with the
 *  agent's saved command in place of the composed CLI part. */
export function startTmuxLine(opts: { profile: string; projectId: number; cwd?: string | null; startCommand: string; detached?: boolean }): string {
  const parts = ["tmux", "new", opts.detached ? "-d" : "-A", "-s", tmuxSessionName(opts.profile, opts.projectId), "-e", `TASKFLOW_PROFILE=${opts.profile}`];
  if (opts.cwd?.trim()) parts.push("-c", shellQuote(opts.cwd.trim()));
  parts.push(shellQuote(`${opts.startCommand}; exec $SHELL`));
  return parts.join(" ");
}

/** The argv form `spawn` actually runs (no shell quoting needed). */
export function startTmuxArgs(opts: { profile: string; projectId: number; cwd: string; startCommand: string; detached?: boolean }): string[] {
  return [
    "new",
    opts.detached ? "-d" : "-A",
    "-s",
    tmuxSessionName(opts.profile, opts.projectId),
    "-e",
    `TASKFLOW_PROFILE=${opts.profile}`,
    "-c",
    opts.cwd,
    `${opts.startCommand}; exec $SHELL`,
  ];
}

export interface InstallCommand {
  command: string;
  args: string[];
  /** Human rendering for the prompt (`sudo apt-get install -y tmux`). */
  display: string;
}

/** How to install tmux on this machine, or null when we don't know. */
export function tmuxInstallCommand(platform: string = process.platform): InstallCommand | null {
  if (platform === "darwin") {
    return { command: "brew", args: ["install", "tmux"], display: "brew install tmux" };
  }
  if (platform === "linux") {
    if (existsSync("/usr/bin/apt-get")) {
      return { command: "sudo", args: ["apt-get", "install", "-y", "tmux"], display: "sudo apt-get install -y tmux" };
    }
    if (existsSync("/usr/bin/dnf")) {
      return { command: "sudo", args: ["dnf", "install", "-y", "tmux"], display: "sudo dnf install -y tmux" };
    }
    if (existsSync("/usr/bin/pacman")) {
      return { command: "sudo", args: ["pacman", "-S", "--noconfirm", "tmux"], display: "sudo pacman -S tmux" };
    }
  }
  return null;
}

/** Is `tmux` on PATH? (Distinct from "no tmux server running".) */
function defaultTmuxInstalled(): boolean {
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["tmux"], { encoding: "utf8" });
  return probe.status === 0;
}

export interface StartDeps {
  configPath?: string;
  startDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Injected in tests; defaults to stdout lines. */
  log?: (line: string) => void;
  /** Force interactive or non-interactive; default: TTY stdin+stdout. */
  interactive?: boolean;
  /** Prompt seam for tests; default: readline on the TTY. */
  prompt?: (question: string) => Promise<string>;
  /** Per-profile whoami seam for tests; default: resolve + client.whoami(). */
  whoamiFor?: (profile: string) => Promise<Whoami>;
  tmuxInstalled?: () => boolean;
  installCommand?: () => InstallCommand | null;
  /** Run the install command (only ever called after an explicit yes). */
  runInstall?: (cmd: InstallCommand) => number;
  /** Spawn tmux attached; returns its exit status. */
  spawnTmux?: (args: string[]) => number;
  platform?: string;
}

interface ProfileEntry {
  name: string;
  displayName: string;
  provider: string | null;
  online: boolean;
  startCommand: string | null;
  project: number | null;
  error: string | null;
}

export async function runStart(argv: string[] = [], deps: StartDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const interactive = deps.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);

  let configPath: string;
  let config: TaskflowConfig;
  try {
    configPath = findConfigPath({ configPath: deps.configPath, startDir: deps.startDir, env: deps.env });
    config = loadConfigFile(configPath);
  } catch (err) {
    log(`taskflow start: ${(err as Error).message}`);
    log(`Fix: link an agent on the dashboard's Connect agents page, then save the snippet as .taskflow.json in your repo root.`);
    return 1;
  }
  const cwd = dirname(configPath);
  const names = Object.keys(config.profiles);
  const explicit = argv[0];
  if (argv.length > 1 || (explicit && !names.includes(explicit))) {
    log(`taskflow start: unknown profile${explicit ? ` "${explicit}"` : ""}. Available: ${names.join(", ")}`);
    return 1;
  }

  const whoamiFor =
    deps.whoamiFor ??
    (async (name: string) => {
      const resolved = resolveProfile(config, { profile: name, env: deps.env, configPath });
      return new TaskflowClient({ server: resolved.server, key: resolved.key }).whoami();
    });

  const entries: ProfileEntry[] = [];
  for (const name of names) {
    try {
      const who = await whoamiFor(name);
      entries.push({
        name,
        displayName: who.display_name || config.profiles[name]?.display_name || name,
        provider: who.provider ?? null,
        online: who.status !== "offline",
        startCommand: who.start_command?.trim() ? who.start_command.trim() : null,
        project: who.project,
        error: null,
      });
    } catch (err) {
      entries.push({
        name,
        displayName: config.profiles[name]?.display_name || name,
        provider: null,
        online: false,
        startCommand: null,
        project: null,
        error: (err as Error).message,
      });
    }
  }

  const describe = (e: ProfileEntry) =>
    `${e.name}${e.displayName !== e.name ? ` (${e.displayName})` : ""} — ${e.provider ?? "unknown provider"} · ${e.online ? "online" : "offline"}${
      e.startCommand ? "" : " · no start command saved"
    }${e.error ? ` · error: ${e.error}` : ""}`;

  let picked: ProfileEntry | undefined;
  if (explicit) {
    picked = entries.find((e) => e.name === explicit);
  } else if (entries.length === 1) {
    picked = entries[0];
  } else if (interactive) {
    log("Profiles in this repo:");
    entries.forEach((e, i) => log(`  ${i + 1}. ${describe(e)}`));
    const prompt =
      deps.prompt ??
      (async (q: string) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await rl.question(q);
        } finally {
          rl.close();
        }
      });
    const answer = (await prompt("Pick a profile (number or name): ")).trim();
    const byIndex = Number.parseInt(answer, 10);
    picked =
      (Number.isInteger(byIndex) && byIndex >= 1 && byIndex <= entries.length ? entries[byIndex - 1] : undefined) ??
      entries.find((e) => e.name === answer);
    if (!picked) {
      log(`taskflow start: "${answer}" is not one of: ${names.join(", ")}`);
      return 1;
    }
  } else {
    log("Profiles in this repo:");
    entries.forEach((e) => log(`  ${describe(e)}`));
    log("Pass the profile to start: taskflow start <profile>");
    return 1;
  }
  if (!picked) return 1;

  if (picked.error) {
    log(`taskflow start: profile "${picked.name}" could not authenticate — ${picked.error}`);
    return 1;
  }
  if (!picked.startCommand) {
    log(`taskflow start: no start command saved for "${picked.name}".`);
    log(`Set one from the dashboard (the agent's Run dialog saves its options to the agent), then run this again.`);
    return 1;
  }

  const tmuxInstalled = deps.tmuxInstalled ?? defaultTmuxInstalled;
  if (!tmuxInstalled()) {
    const install = deps.installCommand ? deps.installCommand() : tmuxInstallCommand(deps.platform);
    if (!install) {
      log(`taskflow start: tmux isn't installed and I don't know your platform's install command. Install tmux, then run this again.`);
      return 1;
    }
    log(`tmux isn't installed. Install it with:`);
    log(`  ${install.display}`);
    const prompt =
      deps.prompt ??
      (interactive
        ? async (q: string) => {
            const rl = createInterface({ input: process.stdin, output: process.stdout });
            try {
              return await rl.question(q);
            } finally {
              rl.close();
            }
          }
        : undefined);
    if (!prompt) {
      log(`Re-run in a terminal to install it, or install tmux yourself and try again.`);
      return 1;
    }
    const answer = (await prompt("Install tmux now? [y/N] ")).trim();
    if (!/^y(es)?$/i.test(answer)) {
      log(`Not installing. Install tmux (\`${install.display}\`) and run this again.`);
      return 1;
    }
    const runInstall =
      deps.runInstall ??
      ((cmd: InstallCommand) => spawnSync(cmd.command, cmd.args, { stdio: "inherit", env: deps.env }).status ?? 1);
    if (runInstall(install) !== 0) {
      log(`taskflow start: installing tmux failed — install it manually (\`${install.display}\`) and try again.`);
      return 1;
    }
    if (!tmuxInstalled()) {
      log(`taskflow start: tmux still isn't on PATH after installing.`);
      return 1;
    }
  }

  const projectId = picked.project ?? config.project;
  const args = startTmuxArgs({ profile: picked.name, projectId, cwd, startCommand: picked.startCommand });
  log(`Starting ${picked.name}: ${startTmuxLine({ profile: picked.name, projectId, cwd, startCommand: picked.startCommand })}`);
  const spawnTmux =
    deps.spawnTmux ?? ((a: string[]) => spawnSync("tmux", a, { stdio: "inherit", env: deps.env }).status ?? 1);
  const code = spawnTmux(args);
  return code === 0 ? 0 : code;
}
