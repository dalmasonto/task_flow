/**
 * `taskflow-mcp --tmux [target]` — mirror a tmux pane into TaskFlow so humans
 * can watch what an agent is doing.
 *
 * WHY A MIRROR AND NOT A LOG. The obvious design is to tail new output and append
 * it as frames. That does not work for the case this exists for: a full-screen
 * TUI agent (Claude Code itself) runs on tmux's ALTERNATE SCREEN buffer, which
 * has no scrollback — `history_size` stays flat no matter how much scrolls by,
 * so there is no stream of new lines to tail. The only observable state is the
 * current screen, redrawn in place. So the current screen is sent as a
 * `snapshot` frame that REPLACES the view, and — since #1493's append-only
 * rework — rows that scroll off the top between captures are recovered by
 * comparing consecutive screens and stored as `stdout` HISTORY that is never
 * replaced or deleted (see {@link TranscriptTracker}). History + the newest
 * screen is the whole session.
 *
 * Sends only when something changed, so an idle agent costs one cheap capture
 * per tick and no writes.
 *
 * By default the pane is only ever READ (`capture-pane`) — nothing is injected and
 * no tmux option is altered, so mirroring cannot disturb the session. `--notify`
 * opts in to WRITING: a one-line unread notice typed into the pane. See
 * {@link buildNotice} for why that text is composed locally and never by the
 * server.
 */

import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { promisify } from "node:util";

import { TaskflowClient } from "./client.js";
import { loadProfile, type ResolvedProfile } from "./config.js";

const run = promisify(execFile);

/**
 * How often the pane is CAPTURED. This is a local `tmux capture-pane` — a few
 * milliseconds, no network — so it can be frequent without costing anything.
 * What it costs to send is governed separately, below.
 */
export const DEFAULT_INTERVAL_MS = 1000;

/**
 * Minimum gap between two frames on the wire.
 *
 * A working agent repaints constantly — spinners, elapsed-time counters, a
 * cursor — so "the screen changed" is true almost every capture, and sending on
 * every change would ship a full screen per tick forever. Changes are coalesced
 * instead: at most one frame per second, and the LATEST capture wins, so the
 * viewer sees current state rather than a queue of stale ones.
 */
const MIN_SEND_INTERVAL_MS = 1000;

/**
 * How often to prove liveness when the screen is NOT changing.
 *
 * Appending a frame already bumps the session's `last_seen_at` server-side, so a
 * streaming agent never needs a heartbeat. Only a quiet one does, and the
 * liveness window is 90s — beating every couple of seconds was chatter for its
 * own sake.
 */
const HEARTBEAT_INTERVAL_MS = 30_000;
/** Backend cap is 20k chars; stay under it so a wide pane can't be rejected. */
const MAX_SNAPSHOT_CHARS = 18_000;

/**
 * How much of a message notice may be TYPED into the pane.
 *
 * Larger than the status-line cap because this text is the agent's only view of
 * an incoming message: it must carry the whole body plus the attachment
 * manifest, or the agent answers half a request without knowing. Still bounded —
 * it becomes literal keystrokes in a live session.
 */
const MAX_TYPED_NOTICE_CHARS = 1_200;

export interface TmuxOptions {
  /** Pane target, e.g. "0:0.0" or a session name. Defaults to tmux's active pane. */
  target?: string | undefined;
  intervalMs?: number;
  profile?: string | undefined;
  log?: (line: string) => void;
  /** Test seam: resolve the profile without touching the filesystem. */
  resolved?: ResolvedProfile;
  /** Type a one-line notice into the pane when unread messages arrive. */
  notify?: boolean;
  /** Press Enter after the notice, so the agent processes it immediately. */
  notifySubmit?: boolean;
}

/**
 * Build the notice typed into the agent's pane.
 *
 * The text is composed HERE, locally, from counts — never from anything the
 * server sends. That is the whole security posture of this feature: the backend
 * cannot dictate keystrokes into a live agent session, because it never supplies
 * the string. Message bodies are deliberately excluded; the agent fetches them
 * through `check_messages`, which is auditable, rather than having them typed
 * into its prompt by a poller.
 *
 * Control characters are stripped and the result is a single line: a stray
 * newline would submit the prompt early, and an escape sequence could rewrite
 * the pane.
 */
export function buildNotice(unread: number, channels: number): string {
  const where = channels > 1 ? `${channels} channels` : "a channel";
  return sanitizeForPane(
    `[taskflow] ${unread} unread message${unread === 1 ? "" : "s"} in ${where} — ` +
      `call check_messages, then mark_read when handled.`,
  );
}

/** One line, printable characters only — see {@link buildNotice}. */
export function sanitizeForPane(text: string, max = 240): string {
  // eslint-disable-next-line no-control-regex
  // Strip whole ANSI escape sequences first: dropping only the ESC byte
  // would leave its printable tail ("[2J") as visible noise. Then remove any
  // remaining C0/C1 controls — a newline would submit the prompt early, and a
  // bare ESC reads as the Escape KEY to a TUI, which can cancel its input.
  const flat = text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\[[0-?]*[ -\/]*[@-~]/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F-\x9F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** One tmux pane as `list-panes` reports it. */
export interface PaneInfo {
  id: string;
  /** `#{pane_pid}` — the process tmux started in the pane (usually its shell). */
  pid: number;
  tty: string;
}

/**
 * Decide which pane is ours, from facts gathered by {@link detectTmuxPane}.
 * Pure, so the rules are testable without a tmux server.
 *
 * #213: a pane is OURS when its `pane_pid` is one of this process's ancestors
 * — the agent runs in that pane's shell, and this MCP server is the agent's
 * child. That is proof; `$TMUX_PANE` is only a claim. It is inherited through
 * the environment, so an agent launched from ANOTHER pane's shell (or a
 * wrapper that carried a stale environment along) names the wrong pane, and
 * every answer and message was then typed into someone else's terminal.
 *
 *  1. `$TMUX_PANE`, when its pane's pid is an ancestor — the common case.
 *  2. Otherwise any pane whose pid is an ancestor.
 *  3. Otherwise an ancestor's controlling tty matched to a pane's tty (v1's
 *     method) — for a process tree tmux did not start, e.g. `tmux attach`
 *     from a terminal that later ran the agent.
 *  4. `$TMUX_PANE` unverified ONLY when tmux could not be asked at all
 *     (`panes` null): no evidence against it, and refusing would take
 *     delivery away from a setup that worked before.
 *
 * A `$TMUX_PANE` that tmux CAN check and that fails the check is refused:
 * writing nowhere beats writing into a stranger's pane.
 */
export function choosePane(facts: {
  envPane: string | null;
  panes: PaneInfo[] | null;
  ancestors: number[];
  ancestorTtys: string[];
}): string | null {
  const { envPane, panes, ancestors, ancestorTtys } = facts;
  if (panes === null) return envPane;
  const ours = new Set(ancestors);
  if (envPane) {
    const claimed = panes.find((p) => p.id === envPane);
    if (claimed && ours.has(claimed.pid)) return claimed.id;
  }
  // Nearest ancestor first: nested tmux (a pane running tmux) must resolve to
  // the innermost pane, which holds the nearer ancestor.
  for (const pid of ancestors) {
    const hit = panes.find((p) => p.pid === pid);
    if (hit) return hit.id;
  }
  for (const tty of ancestorTtys) {
    const hit = panes.find((p) => p.tty === tty);
    if (hit) return hit.id;
  }
  return null;
}

/**
 * Find the tmux pane this agent is running in, with NO configuration, and
 * VERIFIED by process ancestry (#213) — see {@link choosePane} for the rules.
 * Resolved once per process: pane ids are never reused within a tmux server,
 * so the answer cannot go stale while this process lives.
 *
 * Returns null when not under tmux, which is a normal state, not an error.
 */
export async function detectTmuxPane(): Promise<string | null> {
  const envPane = process.env.TMUX_PANE?.trim() || null;

  let panes: PaneInfo[] | null;
  try {
    const { stdout } = await run("tmux", ["list-panes", "-a", "-F", "#{pane_id} #{pane_pid} #{pane_tty}"]);
    panes = stdout
      .trim()
      .split("\n")
      .map((line) => {
        const [id, pid, tty] = line.split(" ");
        return { id: id ?? "", pid: Number(pid), tty: tty ?? "" };
      })
      .filter((p) => p.id && Number.isFinite(p.pid));
  } catch {
    panes = null; // no tmux server we can reach
  }
  if (panes === null) return envPane;
  if (!panes.length) return null;

  // This process's ancestry, nearest first. Eight generations covers the
  // shell → agent → (npx / node wrapper) → server chains seen in practice.
  const ancestors: number[] = [];
  const ancestorTtys: string[] = [];
  let pid: number | undefined = process.ppid;
  for (let depth = 0; depth < 8 && pid && pid > 1; depth += 1) {
    ancestors.push(pid);
    if (depth < 4) {
      try {
        const { stdout } = await run("readlink", [`/proc/${pid}/fd/0`]);
        ancestorTtys.push(stdout.trim());
      } catch {
        /* pid gone, or no /proc (non-Linux) — the pid match still works */
      }
    }
    pid = await parentPid(pid);
  }
  return choosePane({ envPane, panes, ancestors, ancestorTtys });
}

/** The parent pid of `pid`, or undefined when it cannot be read. */
async function parentPid(pid: number): Promise<number | undefined> {
  try {
    const { stdout } = await run("ps", ["-o", "ppid=", "-p", String(pid)]);
    const parsed = Number(stdout.trim());
    return Number.isFinite(parsed) && parsed > 1 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Is tmux installed and is a server running? */
export async function tmuxAvailable(): Promise<boolean> {
  try {
    await run("tmux", ["list-panes", "-a", "-F", "#{pane_id}"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Argv for a mirror capture. `-e` keeps the pane's SGR colour/attribute escapes
 * in the output so the web terminal renders the screen the way the real
 * terminal shows it (colours, bold, backgrounds) instead of flat text. The
 * frontend parses SGR only — every other escape (cursor moves, OSC, …) is
 * dropped there, so nothing executable or link-like reaches the page. The
 * prompt-detection capture in the send path stays plain text on purpose: it
 * matches against screen text, and escapes would only get in the way.
 */
export function capturePaneArgs(target?: string): string[] {
  const args = ["capture-pane", "-p", "-e"];
  if (target) args.push("-t", target);
  return args;
}

/**
 * Capture a pane's visible screen, escapes included (`-e` — see
 * {@link capturePaneArgs}).
 *
 * Trailing blank lines are dropped: a TUI pads the screen to its full height, and
 * keeping that padding would make every snapshot differ on cursor movement alone.
 */
export async function capturePane(target?: string): Promise<string> {
  const { stdout } = await run("tmux", capturePaneArgs(target), { maxBuffer: 4 * 1024 * 1024 });
  return normalizeSnapshot(stdout);
}

/** The visible text of a capture with every escape sequence removed. */
export function stripAnsi(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;:.]*[A-Za-z]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[()][0-9A-B]/g, "")
    .replace(/\x1b./g, "");
}

/**
 * Trim a raw capture into what gets stored: trailing blank lines dropped, and
 * the TAIL kept when oversized (the bottom of a screen is where current output
 * is; truncating the head loses scrolled-away context, truncating the tail would
 * lose the live part).
 *
 * Escape-aware: a line holding only resets/spaces counts as blank, and padding
 * spaces before a trailing reset are trimmed — otherwise `-e` output would make
 * an idle screen "change" on every capture and defeat change-detection.
 */
/** Trim padding spaces that precede trailing SGR resets on one captured line. */
function trimLinePadding(line: string): string {
  return line.replace(/[ \t]+((?:\x1b\[[0-9;]*m)*)$/u, "$1");
}

export function normalizeSnapshot(raw: string, max = MAX_SNAPSHOT_CHARS): string {
  const lines = raw.split("\n").map(trimLinePadding);
  while (lines.length > 0 && stripAnsi(lines[lines.length - 1]!).trim() === "") lines.pop();
  const joined = lines.join("\n");
  if (joined.length <= max) return joined;
  const tail = joined.slice(joined.length - max);
  // The cut can land mid-escape; drop a leading partial sequence so the stored
  // frame never starts with orphaned parameter bytes.
  return tail.replace(/^\[[0-9;]*[A-Za-z]/u, "");
}

/**
 * How many history lines one capture reads from a NORMAL pane. Only lines that
 * have scrolled ABOVE the visible screen are read (`-E -1`): tmux never redraws
 * those, so they are a stable, append-only transcript. More than this many
 * scrolling past between two captures (one second) is a burst we accept losing
 * the head of.
 */
export const HISTORY_WINDOW_LINES = 400;

/**
 * Capture the lines above the visible screen of a normal pane, escapes
 * included, newest last. `-J` unwraps wrapped lines. Empty when the pane has no
 * history yet — `-E -1` with no history would otherwise return the first
 * VISIBLE line, which is not history.
 */
export async function captureHistoryLines(target?: string): Promise<string[]> {
  const sizeArgs = ["display-message", "-p"];
  if (target) sizeArgs.push("-t", target);
  sizeArgs.push("#{history_size}");
  const { stdout: size } = await run("tmux", sizeArgs);
  const history = Number.parseInt(size.trim(), 10);
  if (!Number.isFinite(history) || history <= 0) return [];
  const args = ["capture-pane", "-p", "-e", "-J", "-S", `-${Math.min(history, HISTORY_WINDOW_LINES)}`, "-E", "-1"];
  if (target) args.push("-t", target);
  const { stdout } = await run("tmux", args, { maxBuffer: 4 * 1024 * 1024 });
  const lines = stdout.split("\n").map(trimLinePadding);
  // capture-pane ends with a newline; the empty string after it is not a line.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Is the pane showing the alternate screen (a full-screen TUI)? */
export async function paneAlternateOn(target?: string): Promise<boolean> {
  const args = ["display-message", "-p"];
  if (target) args.push("-t", target);
  args.push("#{alternate_on}");
  try {
    const { stdout } = await run("tmux", args);
    return stdout.trim() === "1";
  } catch {
    return false;
  }
}

/** A screen line as compared (escapes stripped, right-trimmed). */
const plain = (line: string): string => stripAnsi(line).trimEnd();

/**
 * Fixed rows a TUI may keep at the TOP of its screen (a title bar) while its
 * content scrolls underneath. A change that leaves more rows than this intact
 * at the top is an in-place redraw lower down (a spinner, a collapsing tool
 * call), not a scroll — so nothing has left the screen.
 */
const MAX_FIXED_HEADER = 3;
/** Matched rows (of which {@link MIN_SCROLL_TEXT_ROWS} non-blank) that prove a scroll. */
const MIN_SCROLL_RUN = 4;
const MIN_SCROLL_TEXT_ROWS = 2;
/** A TUI's live activity line: a spinner glyph, then text with an ellipsis. */
const SPINNER_LINE = /^\s*[✢✳✶✻✽✺✷✸*·•⠁-⣿◐◓◑◒]\s+\S.*…/u;
/** Bottom rows searched for the TUI's fixed chrome (input box, status lines). */
const FOOTER_PROBE_ROWS = 10;
/** How much appended history the duplicate guard remembers. */
const RECENT_HISTORY_LINES = 3000;

/**
 * Rows that scrolled off the top of a full-screen TUI between two captures.
 *
 * The alternate screen has no scrollback, so history is recovered by
 * comparing consecutive screens: when the content moved up by `k` rows, the
 * `k` rows that were at the top of `prev` (under any fixed header) have left
 * the screen for good. The shift is the smallest `k` for which `prev`, offset
 * by `k`, lines up with `cur` for a solid run of rows. Returns the RAW rows
 * (escapes kept) of `prev` that scrolled off — empty when nothing did.
 */
export function scrolledOffRows(prev: string[], cur: string[]): string[] {
  const p = prev.map(plain);
  const c = cur.map(plain);
  // The fixed footer (input box, status lines) is whatever both screens end
  // with; only the content region above it can scroll.
  let footer = 0;
  while (footer < p.length && footer < c.length && p[p.length - 1 - footer] === c[c.length - 1 - footer]) footer += 1;
  const pEnd = p.length - footer;
  const cEnd = c.length - footer;
  let header = 0;
  while (header < pEnd && header < cEnd && p[header] === c[header]) header += 1;
  if (header > MAX_FIXED_HEADER) return [];
  for (let k = 1; header + k < pEnd; k += 1) {
    let run = 0;
    let text = 0;
    while (header + k + run < p.length && header + run < c.length && p[header + k + run] === c[header + run]) {
      // Only rows from prev's CONTENT region prove a scroll. A run made of
      // the shared footer alone is the footer moving up because content
      // above it collapsed — nothing left the screen.
      if (header + k + run < pEnd && p[header + k + run] !== "") text += 1;
      run += 1;
    }
    if (run >= MIN_SCROLL_RUN && text >= MIN_SCROLL_TEXT_ROWS) return prev.slice(header, header + k);
  }
  // No shift lines up. If the content region was REPLACED outright (more
  // than a screenful printed between two captures — a big diff, a long tool
  // result), everything that was there has scrolled away: keep it. The fixed
  // chrome at the bottom is found by matching rows near the bottom of both
  // screens, since status lines with timers change every second and break a
  // plain common-suffix match. (A view toggle — a help screen and back — is
  // caught by the caller's duplicate guard.)
  const cTail = new Set(c.slice(-FOOTER_PROBE_ROWS).filter((l) => l !== ""));
  let end = pEnd;
  for (let i = Math.max(header, p.length - FOOTER_PROBE_ROWS); i < pEnd; i += 1) {
    if (p[i] !== "" && cTail.has(p[i]!)) {
      end = i;
      break;
    }
  }
  const cSet = new Set(c.filter((l) => l !== ""));
  const content = p.slice(header, end);
  const kept = content.filter((l) => l !== "" && cSet.has(l)).length;
  const text = content.filter((l) => l !== "").length;
  if (text < MIN_SCROLL_RUN || kept > text * 0.1) return [];
  // Drop trailing blank rows and the transient status line just above the
  // chrome (a spinner with a running timer: "✶ Thinking… (12s · …)").
  let stop = end;
  while (stop > header && (p[stop - 1] === "" || SPINNER_LINE.test(p[stop - 1]!))) stop -= 1;
  return prev.slice(header, stop);
}

/** Does `block` (≥2 non-blank rows) already sit contiguously inside `recent`? */
function alreadyRecorded(recent: string[], block: string[]): boolean {
  if (block.filter((l) => l !== "").length < 2 || block.length > recent.length) return false;
  outer: for (let start = recent.length - block.length; start >= 0; start -= 1) {
    for (let i = 0; i < block.length; i += 1) if (recent[start + i] !== block[i]) continue outer;
    return true;
  }
  return false;
}

/**
 * #1493 (append-only rework): turns a stream of captures into an APPEND-ONLY
 * transcript. Each `observe()` returns the rows that became history since the
 * previous capture; the caller stores them as `stdout` frames (never deleted)
 * and sends the current screen separately as a `snapshot` (the live view,
 * which does get replaced). History + the newest screen is the whole session,
 * with nothing sent twice.
 *
 * - Normal panes: history is what tmux itself holds above the visible screen
 *   — immutable, so new rows are found by suffix/prefix overlap with the
 *   previous window.
 * - Full-screen TUIs (alternate screen, no tmux history): rows that scrolled
 *   off the top between two captures ({@link scrolledOffRows}). A block the
 *   transcript already holds (the user scrolled the TUI up and back down) is
 *   not appended again.
 *
 * Must see EVERY capture, not just the ones that get sent: a scroll is only
 * visible between consecutive screens. The first capture (and a switch
 * between normal and alternate screen) only seeds state — whatever was there
 * before the mirror started is not re-sent, so a restarted mirror does not
 * duplicate history.
 */
export class TranscriptTracker {
  private mode: "normal" | "alternate" | null = null;
  private prevHistory: string[] = [];
  private prevScreen: string[] = [];
  private recent: string[] = [];

  observe(input: { screen: string; alternate: boolean; history: string[] }): string[] {
    const mode = input.alternate ? "alternate" : "normal";
    const screenRows = input.screen === "" ? [] : input.screen.split("\n");
    if (this.mode !== mode) {
      this.mode = mode;
      this.prevHistory = input.history.map(plain);
      this.prevScreen = screenRows;
      return [];
    }
    let rows: string[];
    if (mode === "normal") {
      const cur = input.history.map(plain);
      const overlap = suffixPrefixOverlap(this.prevHistory, cur);
      if (overlap === 0 && this.prevHistory.length > 0 && cur.length < this.prevHistory.length) {
        // History shrank with nothing in common: it was cleared. Start over.
        rows = [];
      } else {
        rows = input.history.slice(overlap);
      }
      this.prevHistory = cur;
    } else {
      rows = scrolledOffRows(this.prevScreen, screenRows);
      this.prevScreen = screenRows;
      if (rows.length && alreadyRecorded(this.recent, rows.map(plain))) rows = [];
    }
    if (rows.length) {
      this.recent.push(...rows.map(plain));
      if (this.recent.length > RECENT_HISTORY_LINES) this.recent.splice(0, this.recent.length - RECENT_HISTORY_LINES);
    }
    return rows;
  }
}

/** Backend frame cap is 20k chars; history chunks stay under it. */
const MAX_HISTORY_FRAME_CHARS = 16_000;
/** Pending history kept while the backend is unreachable (oldest dropped past this). */
const MAX_PENDING_HISTORY_LINES = 20_000;

/** Split history rows into `stdout` frames under the backend's size cap. */
export function historyFrames(rows: string[]): { stream: "stdout"; content: string }[] {
  const frames: { stream: "stdout"; content: string }[] = [];
  let chunk: string[] = [];
  let size = 0;
  for (const raw of rows) {
    const row = raw.length > MAX_HISTORY_FRAME_CHARS ? raw.slice(0, MAX_HISTORY_FRAME_CHARS) : raw;
    if (chunk.length && size + row.length + 1 > MAX_HISTORY_FRAME_CHARS) {
      frames.push({ stream: "stdout", content: chunk.join("\n") });
      chunk = [];
      size = 0;
    }
    chunk.push(row);
    size += row.length + 1;
  }
  if (chunk.length) frames.push({ stream: "stdout", content: chunk.join("\n") });
  return frames;
}

/**
 * One mirror tick's bookkeeping, shared by the in-process loop and the CLI:
 * feeds every capture to the tracker, queues history until a send lands, and
 * says what to send now. `commit()` only after the send succeeds, so a failed
 * or rate-limited send keeps everything for the next tick.
 */
export class MirrorState {
  private readonly tracker = new TranscriptTracker();
  private pending: string[] = [];
  private lastSentScreen: string | null = null;

  /** Record one capture. Call on EVERY capture. */
  observe(input: { screen: string; alternate: boolean; history: string[] }): void {
    const rows = this.tracker.observe(input);
    if (!rows.length) return;
    this.pending.push(...rows);
    if (this.pending.length > MAX_PENDING_HISTORY_LINES) this.pending.splice(0, this.pending.length - MAX_PENDING_HISTORY_LINES);
  }

  /** Frames to send for the newest screen, or null when nothing is new. */
  plan(screen: string): { frames: { stream: "stdout" | "snapshot"; content: string }[]; commit: () => void } | null {
    const screenChanged = screen !== this.lastSentScreen;
    if (!this.pending.length && !screenChanged) return null;
    const sending = this.pending.length;
    const frames: { stream: "stdout" | "snapshot"; content: string }[] = historyFrames(this.pending);
    if (screenChanged) frames.push({ stream: "snapshot", content: screen });
    return {
      frames,
      commit: () => {
        this.pending.splice(0, sending);
        this.lastSentScreen = screen;
      },
    };
  }
}

/** Largest k with `prev`'s last k lines equal to `next`'s first k lines. */
export function suffixPrefixOverlap(prev: string[], next: string[]): number {
  const max = Math.min(prev.length, next.length);
  for (let k = max; k > 0; k -= 1) {
    let match = true;
    for (let i = 0; i < k; i += 1) {
      if (prev[prev.length - k + i] !== next[i]) {
        match = false;
        break;
      }
    }
    if (match) return k;
  }
  return 0;
}

/**
 * Deliver a notice to a pane. The two modes are deliberately different
 * MECHANISMS, not the same one with a flag:
 *
 * - `submit: false` → `display-message`, which paints the status line and never
 *   touches the input buffer. Typing an unsubmitted notice instead (the obvious
 *   first attempt) corrupts whatever the human or agent was mid-way through
 *   typing, and successive notices concatenate into one unreadable line.
 * - `submit: true` → `send-keys -l` + `Enter`, delivering the notice as input so
 *   the agent actually processes it. `-l` sends the text LITERALLY; without it
 *   tmux reads words like "Enter" as key names.
 *
 * Non-submit is for a human watching the pane; submit is for waking the agent.
 */

/**
 * Pause between typing a submitted notice and pressing Enter.
 *
 * #108: Codex's composer treats a CR that arrives in the same input burst as
 * the preceding text as a PASTED newline, not a submit — so back-to-back
 * `send-keys -l` + `send-keys Enter` left the notice sitting in the composer.
 * Measured live against Codex 0.139: the immediate Enter is swallowed; the
 * same Enter ≥50ms later submits every time. 150ms buys a 3× margin and is
 * imperceptible next to the 1s mirror cadence. Claude Code tolerates the
 * pause too, so it is unconditional rather than per-TUI.
 */
export const SUBMIT_ENTER_DELAY_MS = 150;

/**
 * #108 round two: for a LARGE notice (~1KB — a full message with attachment
 * manifest), Codex collapses the burst into a "[Pasted Content N chars]" chip
 * and CONSUMES the first Enter outright — no delay fixes it (measured on
 * Codex 0.139: a single Enter still failed 2s after the text). What does work
 * is pressing Enter AGAIN once the paste has settled. So after the first
 * Enter, press it twice more on this schedule. The retries are no-ops when
 * the first press already submitted: an empty composer ignores Enter, and a
 * running turn does too (verified live with small and large payloads on
 * Codex 0.139 and 0.146, and Claude Code behaves the same). Cost: ~2.7s per
 * delivery inside the serial pane queue — chat cadence, not a hot path.
 */
export const SUBMIT_ENTER_RETRIES_MS: readonly number[] = [1000, 1500];

/** Injected in tests so the type/pause/Enter ordering is checkable without tmux. */
export interface NotifyPaneDeps {
  exec?: (args: string[]) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
}

export async function notifyPane(
  text: string,
  target?: string,
  submit = false,
  deps: NotifyPaneDeps = {},
): Promise<void> {
  const exec = deps.exec ?? ((args: string[]) => run("tmux", args));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = target ? ["-t", target] : [];
  // The two modes have different limits because they are different surfaces.
  // `display-message` paints tmux's status line — one row, so a long notice is
  // unreadable there. `send-keys` TYPES into the pane, where the agent reads it
  // as input, and cutting at 240 silently lost the tail of real messages: a
  // request arrived half-written and was answered as if complete.
  const line = sanitizeForPane(text, submit ? MAX_TYPED_NOTICE_CHARS : 240);
  if (!submit) {
    await exec(["display-message", ...base, line]);
    return;
  }
  await exec(["send-keys", ...base, "-l", line]);
  await sleep(SUBMIT_ENTER_DELAY_MS);
  await exec(["send-keys", ...base, "Enter"]);
  // Re-press Enter after the paste settles — see SUBMIT_ENTER_RETRIES_MS.
  for (const delay of SUBMIT_ENTER_RETRIES_MS) {
    await sleep(delay);
    await exec(["send-keys", ...base, "Enter"]);
  }
}

/**
 * #180: type a line the human wrote in the dashboard — a `/command` or a
 * prompt — and submit it with ONE Enter.
 *
 * Not {@link notifyPane}: that re-presses Enter twice to beat Codex's paste
 * chip on ~1KB notices, which is harmless on a chat notice but not here. A
 * command like `/model` opens a picker, and a second Enter would choose an
 * option the human never picked. The line is short (the backend caps it at
 * 1000 characters), so the single, delayed Enter is enough.
 *
 * The backend already refuses control characters; `sanitizeForPane` is the
 * second line of defence, so nothing can submit early or press Escape.
 */
export async function typeLineToPane(
  text: string,
  target?: string,
  deps: NotifyPaneDeps = {},
): Promise<void> {
  const exec = deps.exec ?? ((args: string[]) => run("tmux", args));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = target ? ["-t", target] : [];
  const line = sanitizeForPane(text, 1000);
  if (!line) return;
  await exec(["send-keys", ...base, "-l", line]);
  await sleep(SUBMIT_ENTER_DELAY_MS);
  await exec(["send-keys", ...base, "Enter"]);
}

/**
 * Send ONE key to a pane, by tmux key NAME (not literally).
 *
 * Answering a prompt means pressing keys, not typing text: "Right" must arrive
 * as the arrow key that opens the review pane, and "1" as the digit that toggles
 * an option. `send-keys -l` (used for message delivery) would type the literal
 * word "Right", so this deliberately omits it.
 */
export async function sendKeyToPane(key: string, target?: string): Promise<void> {
  const base = target ? ["-t", target] : [];
  // Whitelist: only ever send a bare digit or a named navigation key. Without
  // this, an answer travelling from the server could name any tmux key —
  // "C-c" would kill the agent.
  if (!/^(?:[0-9]|Right|Left|Up|Down|Enter|Space|Tab|Escape|BSpace)$/.test(key)) {
    throw new Error(`refusing to send unrecognised key "${key}"`);
  }
  await run("tmux", ["send-keys", ...base, key]);
}

/**
 * How long to wait between keystrokes in a replayed answer.
 *
 * Keys fired back to back sometimes dropped the middle ones: Claude Code's
 * multi-select re-renders on each toggle, and a keystroke arriving mid-render
 * was lost. Observed non-deterministically — [1,2,3,4] recorded once as {1,4}
 * and once as {1,2,3,4} from identical input. A short pause lets the TUI settle
 * between keys. Human-in-the-loop, so ~700ms for a four-option answer is fine.
 */
const KEY_SEQUENCE_DELAY_MS = 90;

/** Injected in tests so the ordering and pacing can be checked without tmux. */
export interface KeySequenceDeps {
  sendKey?: (key: string, target?: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  delayMs?: number;
}

/**
 * Send a sequence of keys to a pane with a pause BETWEEN each (never after the
 * last), so a re-rendering TUI does not drop the ones in the middle.
 */
export async function sendKeySequence(
  keys: string[],
  target: string | undefined,
  deps: KeySequenceDeps = {},
): Promise<void> {
  const sendKey = deps.sendKey ?? sendKeyToPane;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const delayMs = deps.delayMs ?? KEY_SEQUENCE_DELAY_MS;
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) await sleep(delayMs);
    await sendKey(keys[i]!, target);
  }
}

/** Type literal text into a pane (message-delivery style), newlines stripped. */
export async function typeTextToPane(text: string, target?: string): Promise<void> {
  const base = target ? ["-t", target] : [];
  const clean = sanitizeForPane(text, 2000);
  if (clean.length) await run("tmux", ["send-keys", ...base, "-l", clean]);
}

/**
 * How long to let a text field settle around a `{text}` step.
 *
 * A text input MOUNTS and FOCUSES when the caret navigates onto it — unlike a
 * checkbox, which toggles instantly. A live test showed the plain 90ms inter-key
 * gap fired the typed text before the field was focused, and the whole value was
 * dropped. So a text step waits longer BEFORE (let the field focus) and AFTER
 * (let the value register before the next key) than an ordinary key press.
 */
const TEXT_SETTLE_MS = 400;

/** Send a mixed sequence of key presses and literal-text injections, paced. */
export async function sendKeySteps(
  steps: import("./prompts.js").KeyStep[],
  target: string | undefined,
  deps: KeySequenceDeps & { typeText?: (t: string, target?: string) => Promise<void> } = {},
): Promise<void> {
  const sendKey = deps.sendKey ?? sendKeyToPane;
  const typeText = deps.typeText ?? typeTextToPane;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const delayMs = deps.delayMs ?? KEY_SEQUENCE_DELAY_MS;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const prev = steps[i - 1];
    // A text step needs the field focused first; the step AFTER a text step
    // needs the typed value to have registered. Both gaps are longer than the
    // ordinary inter-key pause.
    if (i > 0) {
      const brackets = "text" in step || (prev && "text" in prev);
      await sleep(brackets ? TEXT_SETTLE_MS : delayMs);
    }
    if ("text" in step) await typeText(step.text, target);
    else await sendKey(step.key, target);
  }
}

/** #1034: what `sendPlannedSteps` did. `stoppedAt` is the segment whose screen
 *  never showed (nothing from it onward was typed); null when all were sent. */
export interface PlanResult {
  sent: number;
  stoppedAt: number | null;
  expected?: string;
}

/**
 * #1034: replay a plan screen by screen. Before each segment, poll the pane
 * (joined, so wrapped lines read as one) until the segment's text is showing,
 * then send its steps. If a screen doesn't appear within `timeoutMs`, STOP:
 * no later key is sent, so a stalled or diverged TUI is left waiting rather
 * than fed digits meant for another screen.
 */
export async function sendPlannedSteps(
  plan: import("./prompts.js").PlanSegment[],
  target: string | undefined,
  deps: KeySequenceDeps & {
    typeText?: (t: string, target?: string) => Promise<void>;
    capture?: (target?: string) => Promise<string>;
    now?: () => number;
    timeoutMs?: number;
    pollMs?: number;
  } = {},
): Promise<PlanResult> {
  const { screenShows } = await import("./prompts.js");
  const capture = deps.capture ?? ((t?: string) => run("tmux", ["capture-pane", "-p", "-J", ...(t ? ["-t", t] : [])]).then((r) => r.stdout));
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? 8000;
  const pollMs = deps.pollMs ?? 200;
  for (let i = 0; i < plan.length; i++) {
    const segment = plan[i]!;
    const deadline = now() + timeoutMs;
    let shown = false;
    for (;;) {
      let screen = "";
      try {
        screen = await capture(target);
      } catch {
        screen = "";
      }
      if (screenShows(screen, segment.expect)) {
        shown = true;
        break;
      }
      if (now() >= deadline) break;
      await sleep(pollMs);
    }
    if (!shown) return { sent: i, stoppedAt: i, expected: segment.expect };
    await sendKeySteps(segment.steps, target, deps);
  }
  return { sent: plan.length, stoppedAt: null };
}

/** Describe a pane for the session label, e.g. "0:0.0 (claude)". */
export async function describePane(target?: string): Promise<string> {
  const args = ["display-message", "-p"];
  if (target) args.push("-t", target);
  args.push("#{session_name}:#{window_index}.#{pane_index} (#{pane_current_command})");
  try {
    const { stdout } = await run("tmux", args);
    return stdout.trim();
  } catch {
    return target ?? "tmux";
  }
}


export interface MirrorLoopOptions {
  client: TaskflowClient;
  session: number;
  target?: string | undefined;
  intervalMs?: number;
  notify?: boolean;
  notifySubmit?: boolean;
  log?: (line: string) => void;
  /** Called when a tick fails, so callers can react to the backend going away. */
  onError?: (error: Error) => void;
}

/**
 * Stream a pane into an EXISTING session until stopped. Returns a stop function.
 *
 * Split out of the CLI path so the MCP server can run the same loop in-process:
 * the mirror should not be a second thing a human remembers to launch.
 */
export function startMirrorLoop(options: MirrorLoopOptions): () => void {
  const { client, session, target } = options;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const log = options.log ?? (() => {});
  let lastNotifiedMessageId = 0;
  let stopped = false;

  const notifyIfUnread = async () => {
    const channels = await client.listChannels();
    let unread = 0;
    let channelsWithUnread = 0;
    let highest = 0;
    for (const channel of channels) {
      const page = await client.listMessages({ channel: channel.id, unread: true });
      const rows = page.messages as Array<{ id?: number }>;
      if (!rows.length) continue;
      unread += rows.length;
      channelsWithUnread += 1;
      for (const row of rows) if (typeof row.id === "number" && row.id > highest) highest = row.id;
    }
    if (!unread || highest <= lastNotifiedMessageId) return;
    lastNotifiedMessageId = highest;
    await notifyPane(buildNotice(unread, channelsWithUnread), target, options.notifySubmit);
    log(`  notified: ${unread} unread in ${channelsWithUnread} channel(s)`);
  };

  let lastSentAt = 0;
  let lastContactAt = Date.now();
  let inFlight = false;
  // #1493: an append-only transcript (history rows, never re-sent) plus the
  // live screen as a replaceable snapshot. Every capture is observed, even
  // ones that are not sent — a scroll only shows between consecutive screens.
  const mirror = new MirrorState();

  const tick = async () => {
    if (stopped || inFlight) return;
    try {
      const alternate = await paneAlternateOn(target);
      const current = await capturePane(target);
      const history = alternate ? [] : await captureHistoryLines(target);
      mirror.observe({ screen: current, alternate, history });
      const now = Date.now();
      const plan = mirror.plan(current);

      if (plan && now - lastSentAt >= MIN_SEND_INTERVAL_MS) {
        inFlight = true;
        try {
          await client.appendFrames(session, plan.frames);
        } finally {
          inFlight = false;
        }
        // Only mark it sent AFTER the write lands: a failed send must stay
        // pending so the next tick retries rather than silently dropping it.
        plan.commit();
        lastSentAt = now;
        lastContactAt = now;
      } else if (!plan && now - lastContactAt >= HEARTBEAT_INTERVAL_MS) {
        // Quiet screen: the only reason to touch the network is liveness.
        await client.heartbeat(session, "busy");
        lastContactAt = now;
      }
      // A change seen too soon after the last send is NOT dropped — the plan
      // is not committed, so the next eligible tick re-plans from the newest
      // capture. That trailing send is what stops the view freezing on a
      // stale screen when activity stops abruptly.

      if (options.notify) await notifyIfUnread();
    } catch (err) {
      // Transient backend/tmux errors must not kill a long-running mirror.
      inFlight = false;
      log(`  warn: ${(err as Error).message.split("\n")[0]}`);
      options.onError?.(err as Error);
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  // Don't hold the process open on our account — the MCP transport decides
  // lifetime, not this poller.
  timer.unref?.();
  void tick();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/**
 * Auto-start mirroring for an agent that is running inside tmux. Silently does
 * nothing when there is no pane to find — being outside tmux is normal.
 */
export async function startAutoMirror(options: {
  client: TaskflowClient;
  session: number;
  intervalMs?: number;
  notify?: boolean;
  notifySubmit?: boolean;
  log?: (line: string) => void;
}): Promise<(() => void) | null> {
  const pane = await detectTmuxPane();
  if (!pane) return null;
  const log = options.log ?? (() => {});
  log(`mirroring tmux pane ${pane} into the dashboard terminal`);
  return startMirrorLoop({ ...options, target: pane });
}

/**
 * Mirror the pane until interrupted. Resolves with an exit code.
 */
export async function runTmuxMirror(options: TmuxOptions = {}): Promise<number> {
  const log = options.log ?? ((l: string) => process.stdout.write(`${l}\n`));
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;

  if (!(await tmuxAvailable())) {
    log("FAIL  tmux is not available (is a tmux server running?)");
    return 1;
  }

  let resolved: ResolvedProfile;
  try {
    resolved = options.resolved ?? loadProfile({ profile: options.profile });
  } catch (err) {
    log(`FAIL  ${(err as Error).message}`);
    return 1;
  }

  // Fail fast on an unreachable pane rather than looping on errors.
  let screen: string;
  try {
    screen = await capturePane(options.target);
  } catch (err) {
    log(`FAIL  could not capture pane${options.target ? ` "${options.target}"` : ""}.`);
    log(`      ${(err as Error).message.split("\n")[0]}`);
    log("      List panes with: tmux list-panes -a");
    return 1;
  }

  const label = await describePane(options.target);
  const client = new TaskflowClient({ server: resolved.server, key: resolved.key });

  let session: number;
  try {
    const row = await client.registerSession({
      // Stable per pane, so re-running reconnects the same session instead of
      // piling up rows the human has to pick between.
      session_identifier: `tmux:${hostname()}:${label.split(" ")[0]}`,
      host: hostname(),
      pid: process.pid,
      cwd: process.cwd(),
      transport: "tmux",
    });
    session = row.id;
  } catch (err) {
    log(`FAIL  could not register a session: ${(err as Error).message}`);
    return 1;
  }

  log(`Mirroring ${label} → ${resolved.server} as "${resolved.displayName}" (session ${session}).`);
  log(`Mirroring the pane every ${intervalMs}ms — an append-only transcript plus the live screen. Ctrl-C to stop.`);
  if (options.notify) {
    log(
      options.notifySubmit
        ? "Notify: ON (submit) — unread notices are typed into the pane AND submitted, so the agent acts on them unprompted."
        : "Notify: ON — unread notices show on the tmux status line, leaving the input untouched. Use --notify-submit to hand them to the agent instead.",
    );
  }

  let sent = 0;
  let stopping = false;
  const mirror = new MirrorState();

  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`\n${signal} — closing session ${session} (${sent} frame${sent === 1 ? "" : "s"} sent).`);
    try {
      await client.closeSession(session);
    } catch {
      /* best effort: the session goes stale on its own within the heartbeat window */
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  // Notices are rate-limited to one per unread BURST: re-typing the same notice
  // every tick would bury the pane and, with submit on, re-prompt the agent in a
  // loop. A new notice only goes out when the highest unread id has moved, i.e.
  // when something genuinely new arrived.
  let lastNotifiedMessageId = 0;

  /** Poll unread across channels; type one notice if there is anything new. */
  const notifyIfUnread = async () => {
    const channels = await client.listChannels();
    let unread = 0;
    let channelsWithUnread = 0;
    let highest = 0;
    for (const channel of channels) {
      const page = await client.listMessages({ channel: channel.id, unread: true });
      const rows = page.messages as Array<{ id?: number }>;
      if (!rows.length) continue;
      unread += rows.length;
      channelsWithUnread += 1;
      for (const row of rows) if (typeof row.id === "number" && row.id > highest) highest = row.id;
    }
    if (!unread || highest <= lastNotifiedMessageId) return;
    lastNotifiedMessageId = highest;
    await notifyPane(buildNotice(unread, channelsWithUnread), options.target, options.notifySubmit);
    log(`  notified: ${unread} unread in ${channelsWithUnread} channel(s)`);
  };

  // Heartbeat every tick so the agent reads as online for as long as we mirror;
  // liveness is heartbeat-recency based, so a silent screen must still beat.
  for (;;) {
    if (stopping) return 0;
    try {
      const alternate = await paneAlternateOn(options.target);
      const current = await capturePane(options.target);
      const history = alternate ? [] : await captureHistoryLines(options.target);
      mirror.observe({ screen: current, alternate, history });
      const plan = mirror.plan(current);
      if (plan) {
        await client.appendFrames(session, plan.frames);
        plan.commit();
        sent += plan.frames.length;
      } else {
        await client.heartbeat(session, "busy");
      }
      if (options.notify) await notifyIfUnread();
    } catch (err) {
      // Transient backend/tmux errors must not kill a long-running mirror.
      log(`  warn: ${(err as Error).message.split("\n")[0]}`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
