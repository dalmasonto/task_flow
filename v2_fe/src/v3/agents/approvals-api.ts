/// #1497: approval requests — an agent asks, an owner/admin decides here.
import { API_BASE_URL, withBearer } from "@/lib/auth-api"

export type ApprovalStatus = "pending" | "approved" | "denied" | "consumed"

export type ApprovalRequest = {
  id: number
  project: number
  agent: number
  agent_label: string | null
  action: string
  target_ref: string
  summary: string | null
  status: ApprovalStatus
  decided_by: number | null
  decided_at: string | null
  created_at: string | null
}

/// One-line human summary of a request ("Claude (main) wants to evidence.delete — evidence:41").
export function approvalHeadline(r: ApprovalRequest): string {
  return `${r.agent_label ?? "An agent"} wants to ${r.action} — ${r.target_ref}`
}

/// The project's PENDING requests, newest first. A non-decider (not an
/// owner/admin) gets 403 — callers treat that as "nothing to decide here".
export async function fetchPendingApprovals(projectId: number, signal?: AbortSignal): Promise<ApprovalRequest[]> {
  const res = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}/approvals?status=pending`, withBearer({ signal }))
  if (!res.ok) throw new Error(`Couldn't load approvals (${res.status}).`)
  return ((await res.json()) as { results?: ApprovalRequest[] }).results ?? []
}

export async function decideApproval(projectId: number, id: number, approve: boolean): Promise<ApprovalRequest> {
  const res = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}/approvals/${id}/${approve ? "approve" : "deny"}`, withBearer({ method: "POST" }))
  if (!res.ok) throw new Error(`Couldn't ${approve ? "approve" : "deny"} the request (${res.status}).`)
  return (await res.json()) as ApprovalRequest
}
