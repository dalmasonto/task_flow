/// #1503: who has read a message, who it reached, and who neither. Built from
/// what the room already holds: read cursors (one per member, live) and the
/// delivery receipts agents report when a message is typed into their pane.
export type ReceiptState = "read" | "delivered" | "none"
export type ReceiptRow = { key: string; name: string; agent: boolean; state: ReceiptState; at: string | null }

type Member = { member_kind: string; user?: number | null; agent?: number | null; display_name: string }
type Cursor = { member_kind: string; member_user?: number | null; member_agent?: number | null; last_read_message?: number | null }
type Delivered = { agent: number; label: string; delivered_at: string | null }

const ORDER: Record<ReceiptState, number> = { read: 0, delivered: 1, none: 2 }

/// One row per roster member other than the sender (`skip`, a `user:3` /
/// `agent:5` key): read beats delivered beats nothing; readers first, then by
/// name. A reader or a pane that is not on the roster (it left since) still
/// shows, so a receipt is never silently dropped.
export function receiptRows(messageId: number, members: Member[], cursors: Cursor[], deliveries: Delivered[], nameOf: (key: string) => string | null, skip: string | null): ReceiptRow[] {
  const rows = new Map<string, ReceiptRow>()
  const put = (key: string, agent: boolean, name: string | null, state: ReceiptState, at: string | null) => {
    if (key === skip) return
    const cur = rows.get(key)
    if (cur && ORDER[cur.state] <= ORDER[state]) return
    rows.set(key, { key, agent, name: name ?? cur?.name ?? nameOf(key) ?? (agent ? "An agent" : "Someone"), state, at })
  }
  for (const m of members) {
    const agent = m.member_kind === "agent"
    const id = agent ? m.agent : m.user
    if (id != null) put(`${agent ? "agent" : "user"}:${id}`, agent, m.display_name || null, "none", null)
  }
  for (const d of deliveries) put(`agent:${d.agent}`, true, d.label || null, "delivered", d.delivered_at)
  for (const c of cursors) {
    if ((c.last_read_message ?? 0) < messageId) continue
    const agent = c.member_kind === "agent"
    const id = agent ? c.member_agent : c.member_user
    if (id != null) put(`${agent ? "agent" : "user"}:${id}`, agent, null, "read", null)
  }
  return [...rows.values()].sort((a, b) => ORDER[a.state] - ORDER[b.state] || a.name.localeCompare(b.name))
}

/// "3 read, 1 delivered, 2 not yet".
export function receiptSummary(rows: ReceiptRow[]): string {
  const n = (s: ReceiptState) => rows.filter((r) => r.state === s).length
  const parts = [`${n("read")} read`]
  if (n("delivered")) parts.push(`${n("delivered")} delivered`)
  if (n("none")) parts.push(`${n("none")} not yet`)
  return parts.join(", ")
}
