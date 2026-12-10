import { describe, expect, it } from "vitest";
import {
  collectChannelDump,
  dumpMessageFromRow,
  formatChannelDump,
  type ChannelMessageLister,
} from "./channel-dump.js";

/** A backend-shaped message row, noise fields included on purpose: the dump
 *  must strip everything but id/sender/body/markers/attachments. */
const row = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  project: 2,
  channel: 7,
  sender_kind: "agent",
  sender_label: "Claude (main)",
  body_markdown: `message ${id}`,
  targets: [{ kind: "agent", id: 1 }],
  client_nonce: `nonce-${id}`,
  questions: null,
  priority: "normal",
  reply_to: null,
  thread_root: null,
  ...extra,
});

describe("dumpMessageFromRow", () => {
  it("keeps only what a dump shows", () => {
    const m = dumpMessageFromRow(
      row(42, {
        reply_to: 40,
        thread_root: 40,
        attachments: [{ id: 1, file: "k/spec.pdf", url: "/media/k/spec.pdf", name: "spec.pdf", content_type: "application/pdf", size_bytes: 10 }],
      }),
    );
    expect(m).toEqual({
      id: 42,
      sender: "Claude (main)",
      body: "message 42",
      replyTo: 40,
      threadRoot: 40,
      attachments: [{ name: "spec.pdf", url: "/media/k/spec.pdf" }],
    });
  });

  it("falls back to Unknown and drops rows without a numeric id", () => {
    expect(dumpMessageFromRow(row(1, { sender_label: "" }))?.sender).toBe("Unknown");
    expect(dumpMessageFromRow({ id: "pending:abc", body_markdown: "hi" })).toBeNull();
    expect(dumpMessageFromRow(null)).toBeNull();
    expect(dumpMessageFromRow("nope")).toBeNull();
  });
});

describe("formatChannelDump", () => {
  it("renders [id] Sender lines with reply/thread markers and attachments", () => {
    const text = formatChannelDump(7, [
      { id: 1, sender: "Alice", body: "first", replyTo: null, threadRoot: null, attachments: [] },
      { id: 2, sender: "Bob", body: "multi\nline", replyTo: 1, threadRoot: 1, attachments: [{ name: "a.txt", url: "/media/a.txt" }] },
      { id: 3, sender: "Carol", body: "in thread", replyTo: 2, threadRoot: 1, attachments: [] },
    ]);
    expect(text).toBe(
      [
        "Channel 7 dump — 3 messages (oldest first)",
        "[1] Alice: first",
        "[2] Bob (reply to #1): multi",
        "  line",
        "  [attachments: a.txt (/media/a.txt)]",
        "[3] Carol (reply to #2, thread #1): in thread",
      ].join("\n"),
    );
    expect(text).not.toContain("client_nonce");
    expect(text).not.toContain("targets");
  });

  it("notes truncation with the resume point", () => {
    const text = formatChannelDump(7, [{ id: 5, sender: "A", body: "x", replyTo: null, threadRoot: null, attachments: [] }], {
      truncated: true,
      nextSince: 5,
    });
    expect(text).toContain("since=5");
  });

  it("handles an empty channel", () => {
    expect(formatChannelDump(9, [])).toBe("Channel 9 dump — 0 messages (oldest first)");
  });
});

/** A lister over an in-memory row set, paging exactly like the backend. */
function fakeLister(rows: unknown[]): ChannelMessageLister & { calls: Array<{ since?: number; limit?: number; unread?: boolean; from?: string; until?: string }> } {
  const calls: Array<{ since?: number; limit?: number; unread?: boolean; from?: string; until?: string }> = [];
  return {
    calls,
    async listMessages({ since, limit, from, until }) {
      calls.push({ since, limit, unread: false, from, until });
      const after = rows.filter((r) => {
        const id = (r as { id?: unknown }).id;
        return typeof id === "number" && (since === undefined || id > since);
      });
      return { messages: after.slice(0, limit ?? 50) };
    },
  };
}

describe("collectChannelDump", () => {
  it("pages forward with unread:false until a short page", async () => {
    const rows = Array.from({ length: 450 }, (_, i) => row(i + 1));
    const lister = fakeLister(rows);
    const out = await collectChannelDump(lister, { channel: 7 });
    expect(out.messages).toHaveLength(450);
    expect(out.truncated).toBe(false);
    expect(out.nextSince).toBeNull();
    expect(lister.calls.map((c) => c.since)).toEqual([undefined, 200, 400]);
    expect(lister.calls.every((c) => c.unread === false)).toBe(true);
  });

  it("respects since (resume) and the max cap with an honest truncated flag", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i + 1));
    const lister = fakeLister(rows);
    const out = await collectChannelDump(lister, { channel: 7, since: 3, maxMessages: 4 });
    expect(out.messages.map((m) => m.id)).toEqual([4, 5, 6, 7]);
    expect(out.truncated).toBe(true);
    expect(out.nextSince).toBe(7);
  });

  it("does not claim truncation when the cap lands exactly on the last message", async () => {
    const rows = Array.from({ length: 4 }, (_, i) => row(i + 1));
    const out = await collectChannelDump(fakeLister(rows), { channel: 7, maxMessages: 4 });
    expect(out.messages).toHaveLength(4);
    expect(out.truncated).toBe(false);
  });

  it("propagates a mid-paging error (no partial dump)", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => row(i + 1));
    let n = 0;
    const lister: ChannelMessageLister = {
      async listMessages({ since, limit }) {
        n += 1;
        if (n === 2) throw new Error("backend went away");
        const after = rows.filter((r) => r.id > (since ?? 0));
        return { messages: after.slice(0, limit ?? 50) };
      },
    };
    await expect(collectChannelDump(lister, { channel: 7 })).rejects.toThrow("backend went away");
  });

  it("forwards from/until on every page, including the truncation probe", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i + 1));
    const lister = fakeLister(rows);
    const out = await collectChannelDump(lister, { channel: 7, from: "2026-01-02", until: "2026-01-05", maxMessages: 4 });
    expect(out.truncated).toBe(true);
    expect(lister.calls.length).toBeGreaterThan(0);
    expect(lister.calls.every((c) => c.from === "2026-01-02" && c.until === "2026-01-05")).toBe(true);
    // The probe carries the range too.
    expect(lister.calls[lister.calls.length - 1]).toMatchObject({ limit: 1, from: "2026-01-02" });
  });

  it("stops if the backend makes no progress (never loops)", async () => {
    const lister: ChannelMessageLister = {
      async listMessages() {
        return { messages: Array.from({ length: 200 }, (_, i) => row(i + 1)) };
      },
    };
    const out = await collectChannelDump(lister, { channel: 7 });
    // Two identical full pages: the first advances `since` to 200, the second
    // returns ids ≤ since and the collector stops instead of looping forever.
    expect(out.messages).toHaveLength(400);
  });
});
