import { describe, it, expect, afterEach } from "vitest";
import { MirrorState, TranscriptTracker, historyFrames, scrolledOffRows, capturePaneArgs, normalizeSnapshot, sanitizeForPane, buildNotice, detectTmuxPane, choosePane, suffixPrefixOverlap } from "./tmux.js";

describe("normalizeSnapshot", () => {
  // A TUI pads the screen to its full height. Keeping that padding would make
  // every capture differ on cursor movement alone, defeating the change-detection
  // that keeps an idle agent from writing a frame every tick.
  it("drops trailing blank lines so an idle screen compares equal", () => {
    const a = normalizeSnapshot("$ ls\nfile.txt\n\n\n\n");
    const b = normalizeSnapshot("$ ls\nfile.txt\n\n");
    expect(a).toBe("$ ls\nfile.txt");
    expect(a).toBe(b);
  });

  it("keeps interior blank lines", () => {
    expect(normalizeSnapshot("a\n\nb\n")).toBe("a\n\nb");
  });

  it("keeps the TAIL when oversized — the bottom is the live part", () => {
    const out = normalizeSnapshot("old-content\n" + "x".repeat(50) + "NEWEST", 20);
    expect(out).toHaveLength(20);
    expect(out.endsWith("NEWEST")).toBe(true);
    expect(out).not.toContain("old-content");
  });

  it("leaves a normal screen untouched", () => {
    expect(normalizeSnapshot("bash-5.1$ echo hi\nhi", 1000)).toBe("bash-5.1$ echo hi\nhi");
  });

  // With `-e`, tmux pads lines with spaces before a trailing reset and emits
  // reset-only blank lines. If those survived, an idle coloured screen would
  // never compare equal to itself and would re-send every tick.
  it("is escape-aware: trims padding before trailing resets and drops reset-only tail lines", () => {
    const a = normalizeSnapshot("$ ls   \u001b[0m\nfile.txt\u001b[0m\n\u001b[0m  \n\n");
    const b = normalizeSnapshot("$ ls\u001b[0m\nfile.txt\u001b[0m\n\n\n");
    expect(a).toBe("$ ls\u001b[0m\nfile.txt\u001b[0m");
    expect(a).toBe(b);
  });

  it("keeps the escapes themselves — colours must survive to the web terminal", () => {
    const out = normalizeSnapshot("\u001b[32m$ ls\u001b[0m\nok");
    expect(out).toContain("\u001b[32m");
    expect(out).toContain("\u001b[0m");
  });

  it("does not start an oversized tail mid-escape", () => {
    const out = normalizeSnapshot("x".repeat(30) + "\u001b[32mNEWEST", 10);
    expect(out.endsWith("NEWEST")).toBe(true);
    expect(out.startsWith("\u001b")).toBe(false);
    expect(out.startsWith("[")).toBe(false);
  });
});

describe("suffixPrefixOverlap", () => {
  it("finds the scroll window shared by two captures", () => {
    expect(suffixPrefixOverlap(["a", "b", "c"], ["b", "c", "d"])).toBe(2);
    expect(suffixPrefixOverlap(["a", "b"], ["a", "b"])).toBe(2);
    expect(suffixPrefixOverlap(["a"], ["b"])).toBe(0);
    expect(suffixPrefixOverlap([], ["b"])).toBe(0);
  });
});

// #1493 append-only: a TUI's content region scrolls under a fixed footer.
const footer = ["", "────", "> ", "────", "  status line"];
const screen = (...content: string[]) => [...content, ...footer].join("\n");

describe("scrolledOffRows", () => {
  it("returns the rows that left the top when content scrolls up", () => {
    const prev = screen("one", "two", "three", "four", "five", "six").split("\n");
    const cur = screen("three", "four", "five", "six", "seven", "eight").split("\n");
    expect(scrolledOffRows(prev, cur)).toEqual(["one", "two"]);
  });

  it("returns nothing for an in-place redraw lower down (spinner, collapse)", () => {
    const prev = screen("one", "two", "three", "four", "⠋ working").split("\n");
    const cur = screen("one", "two", "three", "four", "⠙ working").split("\n");
    expect(scrolledOffRows(prev, cur)).toEqual([]);
    const collapsed = screen("one", "two", "three").split("\n");
    expect(scrolledOffRows(prev, collapsed)).toEqual([]);
  });

  it("keeps a fixed header out of history", () => {
    const prev = ["TITLE", "a1", "a2", "a3", "a4", "a5", "a6", ...footer];
    const cur = ["TITLE", "a3", "a4", "a5", "a6", "a7", "a8", ...footer];
    expect(scrolledOffRows(prev, cur)).toEqual(["a1", "a2"]);
  });

  it("compares text, but returns the rows with their colours", () => {
    const prev = ["\u001b[32mone\u001b[0m", "two", "three", "four", "five", "six"];
    const cur = ["two", "three", "four", "five", "six", "seven"];
    expect(scrolledOffRows(prev, cur)).toEqual(["\u001b[32mone\u001b[0m"]);
  });

  it("a screenful printed between captures: keeps the replaced content, not the chrome or spinner", () => {
    const chrome = ["────", "> ", "────", "  model · $1.00"];
    const prev = ["old 1", "old 2", "old 3", "old 4", "old 5", "", "✶ Thinking… (12s · ↓ 1k tokens)", "", ...chrome];
    const cur = ["new 1", "new 2", "new 3", "new 4", "new 5", "", "✶ Thinking… (13s · ↓ 1k tokens)", "", ...chrome.slice(0, 3), "  model · $1.01"];
    expect(scrolledOffRows(prev, cur)).toEqual(["old 1", "old 2", "old 3", "old 4", "old 5"]);
  });

  it("needs a solid run — blank rows alone never prove a scroll", () => {
    expect(scrolledOffRows(["x", "", "", "", "", ""], ["", "", "", "", "", "y"])).toEqual([]);
  });
});

describe("TranscriptTracker", () => {
  it("first capture only seeds — a restarted mirror re-sends nothing", () => {
    const t = new TranscriptTracker();
    expect(t.observe({ screen: screen("a", "b", "c", "d", "e"), alternate: true, history: [] })).toEqual([]);
    const t2 = new TranscriptTracker();
    expect(t2.observe({ screen: "$ ", alternate: false, history: ["old1", "old2"] })).toEqual([]);
  });

  it("alternate screen: appends each scrolled-off block once, in order", () => {
    const t = new TranscriptTracker();
    t.observe({ screen: screen("a", "b", "c", "d", "e", "f"), alternate: true, history: [] });
    expect(t.observe({ screen: screen("c", "d", "e", "f", "g", "h"), alternate: true, history: [] })).toEqual(["a", "b"]);
    expect(t.observe({ screen: screen("d", "e", "f", "g", "h", "i"), alternate: true, history: [] })).toEqual(["c"]);
  });

  it("alternate screen: scrolling the TUI back up and down does not duplicate history", () => {
    const t = new TranscriptTracker();
    t.observe({ screen: screen("a", "b", "c", "d", "e", "f"), alternate: true, history: [] });
    expect(t.observe({ screen: screen("c", "d", "e", "f", "g", "h"), alternate: true, history: [] })).toEqual(["a", "b"]);
    // The user scrolls the TUI back up (content moves DOWN) …
    expect(t.observe({ screen: screen("a", "b", "c", "d", "e", "f"), alternate: true, history: [] })).toEqual([]);
    // … and down again: "a","b" are already in the transcript.
    expect(t.observe({ screen: screen("c", "d", "e", "f", "g", "h"), alternate: true, history: [] })).toEqual([]);
  });

  it("normal pane: appends exactly the history rows that scrolled in", () => {
    const t = new TranscriptTracker();
    t.observe({ screen: "$ ", alternate: false, history: ["l1", "l2"] });
    expect(t.observe({ screen: "$ ", alternate: false, history: ["l1", "l2", "l3", "l4"] })).toEqual(["l3", "l4"]);
    // A sliding window (oldest rows fell out of the capture) still lines up.
    expect(t.observe({ screen: "$ ", alternate: false, history: ["l3", "l4", "l5"] })).toEqual(["l5"]);
    expect(t.observe({ screen: "$ ", alternate: false, history: ["l3", "l4", "l5"] })).toEqual([]);
  });

  it("normal pane: a cleared history starts over without re-sending", () => {
    const t = new TranscriptTracker();
    t.observe({ screen: "$ ", alternate: false, history: ["l1", "l2", "l3"] });
    expect(t.observe({ screen: "$ ", alternate: false, history: ["x"] })).toEqual([]);
    expect(t.observe({ screen: "$ ", alternate: false, history: ["x", "y"] })).toEqual(["y"]);
  });

  it("switching between normal and alternate screen re-seeds", () => {
    const t = new TranscriptTracker();
    t.observe({ screen: "$ ", alternate: false, history: ["l1"] });
    expect(t.observe({ screen: screen("a", "b", "c", "d", "e"), alternate: true, history: [] })).toEqual([]);
    expect(t.observe({ screen: "$ ", alternate: false, history: ["l1", "l2"] })).toEqual([]);
  });
});

describe("MirrorState", () => {
  it("sends history rows and the live screen together, then nothing until something changes", () => {
    const m = new MirrorState();
    const s1 = screen("a", "b", "c", "d", "e", "f");
    m.observe({ screen: s1, alternate: true, history: [] });
    const first = m.plan(s1);
    expect(first?.frames).toEqual([{ stream: "snapshot", content: s1 }]);
    first!.commit();
    expect(m.plan(s1)).toBeNull();

    const s2 = screen("c", "d", "e", "f", "g", "h");
    m.observe({ screen: s2, alternate: true, history: [] });
    const second = m.plan(s2);
    expect(second?.frames).toEqual([
      { stream: "stdout", content: "a\nb" },
      { stream: "snapshot", content: s2 },
    ]);
  });

  it("keeps history queued across captures until a send commits — nothing is lost to coalescing", () => {
    const m = new MirrorState();
    m.observe({ screen: screen("a", "b", "c", "d", "e", "f"), alternate: true, history: [] });
    m.observe({ screen: screen("c", "d", "e", "f", "g", "h"), alternate: true, history: [] });
    // Not sent (rate-limited); the next capture scrolls further.
    const s3 = screen("d", "e", "f", "g", "h", "i");
    m.observe({ screen: s3, alternate: true, history: [] });
    const plan = m.plan(s3)!;
    expect(plan.frames[0]).toEqual({ stream: "stdout", content: "a\nb\nc" });
    // A failed send (no commit) re-plans the same history.
    expect(m.plan(s3)!.frames[0]).toEqual({ stream: "stdout", content: "a\nb\nc" });
    plan.commit();
    expect(m.plan(s3)).toBeNull();
  });
});

describe("historyFrames", () => {
  it("chunks long history under the backend frame cap", () => {
    const rows = Array.from({ length: 3000 }, (_, i) => `row ${i} ${"x".repeat(20)}`);
    const frames = historyFrames(rows);
    expect(frames.length).toBeGreaterThan(1);
    for (const f of frames) expect(f.content.length).toBeLessThan(20_000);
    expect(frames.map((f) => f.content).join("\n").split("\n")).toEqual(rows);
  });
});

describe("capturePaneArgs", () => {
  // The mirror MUST capture with -e or terminal colours are lost at the
  // source; every pane renderer downstream depends on the escapes arriving.
  it("captures escapes (-e) so the web terminal keeps pane colours", () => {
    const args = capturePaneArgs();
    expect(args).toContain("capture-pane");
    expect(args).toContain("-p");
    expect(args).toContain("-e");
  });

  it("targets the pane when one is given", () => {
    expect(capturePaneArgs("work:0.0")).toEqual(["capture-pane", "-p", "-e", "-t", "work:0.0"]);
  });
});

describe("sanitizeForPane", () => {
  // The whole point: a newline would SUBMIT the agent's prompt early, turning a
  // notice into an unintended instruction. Nothing typed into a live pane may
  // carry control characters.
  it("strips newlines and carriage returns", () => {
    expect(sanitizeForPane("hello\nworld\r\nagain")).toBe("hello world again");
  });

  it("strips ESC so a notice cannot rewrite the pane", () => {
    expect(sanitizeForPane("safe\u001b[2Jwiped")).toBe("safe wiped");
  });

  it("strips C1 controls and DEL too", () => {
    expect(sanitizeForPane("a\u0000b\u007fc\u009dd")).toBe("a b c d");
  });

  it("truncates so a huge body cannot flood the prompt", () => {
    const out = sanitizeForPane("x".repeat(500), 50);
    expect(out).toHaveLength(50);
    expect(out.endsWith("\u2026")).toBe(true);
  });
});

describe("buildNotice", () => {
  // Composed locally from COUNTS. If message bodies ever leaked in here, a
  // channel post would become a way to type arbitrary text into a live agent.
  it("carries counts and the mark_read instruction, never message content", () => {
    const notice = buildNotice(3, 2);
    expect(notice).toContain("3 unread messages");
    expect(notice).toContain("2 channels");
    expect(notice).toContain("mark_read");
  });

  it("reads naturally for a single message in one channel", () => {
    expect(buildNotice(1, 1)).toContain("1 unread message in a channel");
  });

  it("is always a single line", () => {
    expect(buildNotice(9, 4)).not.toMatch(/[\r\n]/);
  });
});

describe("detectTmuxPane", () => {
  const original = process.env.TMUX_PANE;
  afterEach(() => {
    if (original === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = original;
  });

  it("ignores a blank $TMUX_PANE rather than returning empty string", async () => {
    process.env.TMUX_PANE = "   ";
    // Falls through to ancestry matching; outside tmux that yields null, and
    // inside a real pane it yields that pane — either way, never "".
    expect(await detectTmuxPane()).not.toBe("");
  });
});

describe("choosePane (#213: a pane is ours only if its process is our ancestor)", () => {
  const panes = [
    { id: "%1", pid: 100, tty: "/dev/pts/1" },
    { id: "%2", pid: 200, tty: "/dev/pts/2" },
  ];

  it("trusts $TMUX_PANE when that pane's pid is an ancestor", () => {
    expect(choosePane({ envPane: "%2", panes, ancestors: [555, 200, 1], ancestorTtys: [] })).toBe("%2");
  });

  it("REFUSES a $TMUX_PANE naming someone else's pane, and finds the real one by pid", () => {
    // The leak: env says %1, but this process descends from %2's shell.
    expect(choosePane({ envPane: "%1", panes, ancestors: [555, 200, 1], ancestorTtys: [] })).toBe("%2");
  });

  it("returns null rather than a stranger's pane when nothing matches", () => {
    expect(choosePane({ envPane: "%1", panes, ancestors: [555, 999], ancestorTtys: [] })).toBeNull();
  });

  it("prefers the NEAREST ancestor, so nested tmux resolves to the inner pane", () => {
    const nested = [
      { id: "%outer", pid: 10, tty: "/dev/pts/0" },
      { id: "%inner", pid: 50, tty: "/dev/pts/9" },
    ];
    expect(choosePane({ envPane: null, panes: nested, ancestors: [60, 50, 20, 10], ancestorTtys: [] })).toBe("%inner");
  });

  it("falls back to the tty match when no pane pid is an ancestor", () => {
    expect(choosePane({ envPane: null, panes, ancestors: [555], ancestorTtys: ["/dev/pts/1"] })).toBe("%1");
  });

  it("keeps $TMUX_PANE unverified only when tmux cannot be asked at all", () => {
    expect(choosePane({ envPane: "%7", panes: null, ancestors: [], ancestorTtys: [] })).toBe("%7");
    expect(choosePane({ envPane: null, panes: null, ancestors: [], ancestorTtys: [] })).toBeNull();
  });
});

import { sendKeySequence } from "./tmux.js";

describe("sendKeySequence", () => {
  // The multi-select bug: keys fired back to back sometimes dropped the middle
  // ones because the TUI was still re-rendering. A pause between keys lets it
  // settle. Observed non-deterministically: [1,2,3,4] recorded as {1,4} once and
  // {1,2,3,4} another time from identical input.
  it("sends every key, in order", async () => {
    const sent: string[] = [];
    await sendKeySequence(["1", "2", "3", "Right", "1", "Enter"], "%0", {
      sendKey: async (k) => void sent.push(k),
      sleep: async () => {},
    });
    expect(sent).toEqual(["1", "2", "3", "Right", "1", "Enter"]);
  });

  it("pauses BETWEEN keys, not after the last", async () => {
    const sleeps: number[] = [];
    await sendKeySequence(["1", "2", "3"], "%0", {
      sendKey: async () => {},
      sleep: async (ms) => void sleeps.push(ms),
    });
    // Three keys -> two gaps.
    expect(sleeps).toHaveLength(2);
    expect(sleeps.every((ms) => ms > 0)).toBe(true);
  });

  it("does not pause for a single key", async () => {
    const sleeps: number[] = [];
    await sendKeySequence(["Enter"], "%0", {
      sendKey: async () => {},
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(sleeps).toHaveLength(0);
  });

  it("sends nothing for an empty sequence", async () => {
    const sent: string[] = [];
    await sendKeySequence([], "%0", { sendKey: async (k) => void sent.push(k), sleep: async () => {} });
    expect(sent).toEqual([]);
  });
});

import { notifyPane, SUBMIT_ENTER_DELAY_MS, SUBMIT_ENTER_RETRIES_MS } from "./tmux.js";

describe("notifyPane submit pacing", () => {
  // #108: Codex's composer treats a CR arriving in the same input burst as the
  // typed text as a PASTED newline, not a submit — the notice sat in the
  // composer until a human pressed Enter. And for a LARGE notice the composer
  // collapses the burst into a paste chip that CONSUMES the first Enter no
  // matter how late it lands — only a REPEATED Enter after the paste settles
  // submits. So: type, pause, Enter, then re-press Enter on the retry
  // schedule. Extra Enters are no-ops once submitted (empty composer /
  // running turn), verified live on Codex 0.139 + 0.146 and Claude Code.
  it("types, pauses, presses Enter, then re-presses on the retry schedule", async () => {
    const log: string[] = [];
    await notifyPane("hello agent", "%7", true, {
      exec: async (args) => void log.push(args.join(" ")),
      sleep: async (ms) => void log.push(`sleep:${ms}`),
    });
    expect(log).toEqual([
      "send-keys -t %7 -l hello agent",
      `sleep:${SUBMIT_ENTER_DELAY_MS}`,
      "send-keys -t %7 Enter",
      ...SUBMIT_ENTER_RETRIES_MS.flatMap((ms) => [`sleep:${ms}`, "send-keys -t %7 Enter"]),
    ]);
    expect(SUBMIT_ENTER_DELAY_MS).toBeGreaterThanOrEqual(100);
    // The whole point of round two: at least one retry press exists, and it
    // waits long enough for the paste chip to settle.
    expect(SUBMIT_ENTER_RETRIES_MS.length).toBeGreaterThanOrEqual(1);
    expect(SUBMIT_ENTER_RETRIES_MS[0]).toBeGreaterThanOrEqual(500);
  });

  it("does not pause (or press Enter) for a status-line notice", async () => {
    const log: string[] = [];
    await notifyPane("fyi", "%7", false, {
      exec: async (args) => void log.push(args.join(" ")),
      sleep: async (ms) => void log.push(`sleep:${ms}`),
    });
    expect(log).toEqual(["display-message -t %7 fyi"]);
  });
});

import { typeLineToPane } from "./tmux.js";

describe("typeLineToPane (#180)", () => {
  // A `/model` command opens a picker: notifyPane's retry Enters would choose
  // an option nobody picked. Exactly ONE Enter, after the settle pause.
  it("types the line literally and presses Enter exactly once", async () => {
    const log: string[] = [];
    await typeLineToPane("/model", "%7", {
      exec: async (args) => void log.push(args.join(" ")),
      sleep: async (ms) => void log.push(`sleep:${ms}`),
    });
    expect(log).toEqual(["send-keys -t %7 -l /model", `sleep:${SUBMIT_ENTER_DELAY_MS}`, "send-keys -t %7 Enter"]);
  });

  it("strips control characters, and types nothing for a line that is only controls", async () => {
    const log: string[] = [];
    const deps = {
      exec: async (args: string[]) => void log.push(args.join(" ")),
      sleep: async () => {},
    };
    await typeLineToPane("\u001b[2J\n", "%7", deps);
    expect(log).toEqual([]);
    await typeLineToPane("/clear\nrm", "%7", deps);
    expect(log[0]).toBe("send-keys -t %7 -l /clear rm");
  });
});

import { sendKeySteps } from "./tmux.js";

describe("sendKeySteps", () => {
  it("presses keys and types text in order, paced", async () => {
    const log: string[] = [];
    await sendKeySteps(
      [{ key: "Enter" }, { text: "hello" }, { key: "1" }],
      "%0",
      { sendKey: async (k) => void log.push(`key:${k}`), typeText: async (t) => void log.push(`text:${t}`), sleep: async () => {} },
    );
    expect(log).toEqual(["key:Enter", "text:hello", "key:1"]);
  });

  // A text field must MOUNT and FOCUS when the caret lands on it, which a
  // checkbox never does — so a text step needs a longer settle than the plain
  // 90ms inter-key gap, both before (let the field focus) and after (let the
  // value register before the next key). Live test showed a 90ms-only gap
  // dropped the typed text entirely. The settle is interleaved as a sleep of
  // its own, so it shows up as an extra, longer pause bracketing the text.
  it("settles longer around a text step than between plain keys", async () => {
    const sleeps: number[] = [];
    await sendKeySteps(
      [{ key: "Down" }, { text: "hi" }, { key: "Enter" }],
      "%0",
      { sendKey: async () => {}, typeText: async () => {}, sleep: async (ms) => void sleeps.push(ms) },
    );
    // Every gap that brackets the text step must exceed the plain inter-key gap.
    const plain = 90;
    const longGaps = sleeps.filter((ms) => ms > plain);
    expect(longGaps.length).toBeGreaterThanOrEqual(2); // before AND after the text
  });
});
