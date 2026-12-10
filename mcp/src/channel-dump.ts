/**
 * #1211: render a channel's messages as one plain-text dump.
 *
 * Reading a whole channel for context used to take a loop of `check_messages`
 * pages whose verbose JSON (project, targets, nonces, questions…) polluted the
 * agent's context on every page, then a manual reformat. A dump is the same
 * read with everything unnecessary stripped: `[id] Sender: body`, reply/thread
 * markers, attachment names — nothing else.
 *
 * A dump is a READ FOR CONTEXT, not consumption: it always pages with
 * `unread: false` and never touches the read cursor. (Checking your inbox is
 * still `check_messages` + `mark_read`.)
 */

import { access, mkdir, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { downloadDirFor } from "./attachment-download.js";
import type { Attachment } from "./attachments.js";

/** One message, narrowed to what a dump shows. Backend rows are `unknown[]`
 *  on the client (`MessagesPage.messages`), so rows are narrowed defensively
 *  and anything without a numeric server id is skipped. */
export interface ChannelDumpMessage {
  id: number;
  sender: string;
  body: string;
  replyTo: number | null;
  threadRoot: number | null;
  attachments: Array<{ name: string; url?: string }>;
}

/** The structural slice of `TaskflowClient.listMessages` the collector needs
 *  (precedent: `resolve.ts` structural collaborators). */
export interface ChannelMessageLister {
  listMessages(params: {
    channel: number;
    since?: number;
    limit?: number;
    unread?: boolean;
    from?: string;
    until?: string;
  }): Promise<{ messages: unknown[] }>;
}

/** Backend page size for messages (the endpoint clamps `limit` to 1–200). */
export const DUMP_PAGE_SIZE = 200;
/** Safety cap on one dump. Hitting it reports `truncated` + `nextSince` so
 *  the caller resumes with `since=<nextSince>` instead of silently losing the
 *  tail of a long channel. */
export const DUMP_DEFAULT_MAX = 1000;
export const DUMP_HARD_MAX = 5000;

const asRecord = (row: unknown): Record<string, unknown> | null =>
  typeof row === "object" && row !== null ? (row as Record<string, unknown>) : null;

const intOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) ? value : null;

/** Narrow one backend message row to a dump message, or null when the row
 *  carries no usable server id (pending bubbles never appear in a dump). */
export function dumpMessageFromRow(row: unknown): ChannelDumpMessage | null {
  const rec = asRecord(row);
  if (!rec) return null;
  const id = intOrNull(rec.id);
  if (id === null) return null;
  const sender =
    typeof rec.sender_label === "string" && rec.sender_label.trim() ? rec.sender_label : "Unknown";
  const body = typeof rec.body_markdown === "string" ? rec.body_markdown : "";
  const rawAttachments = Array.isArray(rec.attachments) ? rec.attachments : [];
  const attachments = rawAttachments.flatMap((a) => {
    const att = asRecord(a);
    if (!att || typeof att.name !== "string" || !att.name) return [];
    return [{ name: att.name, ...(typeof att.url === "string" ? { url: att.url } : {}) }];
  });
  return {
    id,
    sender,
    body,
    replyTo: intOrNull(rec.reply_to),
    threadRoot: intOrNull(rec.thread_root),
    attachments,
  };
}

/**
 * Page a channel oldest-first until a short page, collecting at most
 * `maxMessages` usable messages. Errors propagate untouched — the caller
 * delivers nothing on failure, so a half-dumped channel never lands in a
 * file or a chat message looking complete.
 */
export async function collectChannelDump(
  lister: ChannelMessageLister,
  opts: { channel: number; since?: number; maxMessages?: number; from?: string; until?: string },
): Promise<{ messages: ChannelDumpMessage[]; truncated: boolean; nextSince: number | null }> {
  const max = Math.min(DUMP_HARD_MAX, Math.max(1, Math.floor(opts.maxMessages ?? DUMP_DEFAULT_MAX)));
  const messages: ChannelDumpMessage[] = [];
  let since = opts.since;
  let truncated = false;
  // The date range rides on EVERY page: the backend filters in SQL, so
  // `since` paging advances within the range ("from Monday, resume at id N").
  const range = { from: opts.from, until: opts.until };

  for (;;) {
    const remaining = max - messages.length;
    if (remaining <= 0) break;
    const pageSize = Math.min(DUMP_PAGE_SIZE, remaining);
    const page = await lister.listMessages({ channel: opts.channel, since, limit: pageSize, unread: false, ...range });
    const rows = Array.isArray(page.messages) ? page.messages : [];
    let lastId: number | null = null;
    for (const row of rows) {
      const m = dumpMessageFromRow(row);
      if (m) {
        messages.push(m);
        lastId = m.id;
      }
    }
    if (rows.length < pageSize) break; // short page: the channel is drained
    if (lastId === null || (since !== undefined && lastId <= since)) break; // no progress: never loop
    since = lastId;
    if (messages.length >= max) {
      // Exactly at the cap: one 1-row probe says whether more exists, so
      // `truncated` never claims a tail that actually ended at the cap.
      const probe = await lister.listMessages({ channel: opts.channel, since, limit: 1, unread: false, ...range });
      truncated = Array.isArray(probe.messages) && probe.messages.length > 0;
      break;
    }
  }

  return { messages, truncated, nextSince: truncated ? (messages[messages.length - 1]?.id ?? null) : null };
}

/** `[id] Sender (reply to #N): body`, continuation lines indented, attachments
 *  as one trailing line per message. */
export function formatChannelDump(
  channel: number,
  messages: readonly ChannelDumpMessage[],
  opts: { truncated?: boolean; nextSince?: number | null } = {},
): string {
  const lines = [`Channel ${channel} dump — ${messages.length} message${messages.length === 1 ? "" : "s"} (oldest first)`];
  for (const m of messages) {
    const marks: string[] = [];
    if (m.replyTo !== null) marks.push(`reply to #${m.replyTo}`);
    if (m.threadRoot !== null && m.threadRoot !== m.replyTo) marks.push(`thread #${m.threadRoot}`);
    const head = `[${m.id}] ${m.sender}${marks.length ? ` (${marks.join(", ")})` : ""}:`;
    const bodyLines = m.body.split("\n");
    lines.push(`${head} ${bodyLines[0]}`);
    for (const extra of bodyLines.slice(1)) lines.push(`  ${extra}`);
    if (m.attachments.length) {
      const list = m.attachments.map((a) => (a.url ? `${a.name} (${a.url})` : a.name)).join(", ");
      lines.push(`  [attachments: ${list}]`);
    }
  }
  if (opts.truncated) {
    lines.push(
      ``,
      `[truncated at ${messages.length} messages — call dump_channel again with since=${opts.nextSince ?? "?"} to continue]`,
    );
  }
  return lines.join("\n");
}

/** The dump's attachment/file name. A `since` suffix keeps a resumed dump
 *  from overwriting the first part's file. */
export function dumpFilename(channel: number, since?: number): string {
  return since === undefined ? `channel-${channel}.txt` : `channel-${channel}-since-${since}.txt`;
}

/**
 * Write a dump under the project's `.taskflow/attachments/` (the same scratch
 * dir `download_attachment` uses) and return its path — the caller's contract
 * is "return a PATH, not the contents", exactly like a downloaded attachment.
 */
export async function writeChannelDump(
  root: string,
  filename: string,
  text: string,
): Promise<{ path: string; name: string; size_bytes: number }> {
  const dir = downloadDirFor(root);
  const target = resolve(dir, filename);
  const rel = target.slice(dir.length);
  if (rel === "" || rel.startsWith(`..${sep}`) || rel === "..") {
    throw new Error(`Refusing to write outside the attachments directory: ${filename}`);
  }
  await mkdir(dir, { recursive: true });
  // Downloads are scratch, never committed (same guard as attachment-download).
  const gitignore = join(root, ".taskflow", ".gitignore");
  try {
    await access(gitignore);
  } catch {
    await writeFile(gitignore, "*\n");
  }
  await writeFile(target, text);
  return { path: target, name: filename, size_bytes: Buffer.byteLength(text, "utf8") };
}

/** The attachment `send_message` would carry for a `message`-mode dump. */
export function dumpAttachment(filename: string, text: string): Attachment {
  return { filename, bytes: Buffer.from(text, "utf8") };
}
