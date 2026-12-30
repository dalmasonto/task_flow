/// Account-level & Public Verified Skills API client (#TSK1806).
/// Mirrors backend/plugins/taskflow-toolbox/src/skills.rs.
import { API_BASE_URL, withBearer } from "@/lib/auth-api"

export type SkillVisibility = "private" | "public"
export type SkillVerificationStatus = "unverified" | "pending_review" | "verified" | "rejected"

export type SkillSummary = {
  id: number
  owner_user_id: number
  title: string
  description: string
  visibility: SkillVisibility
  verification_status: SkillVerificationStatus
  verified_by: number | null
  verified_at: string | null
  rejection_reason: string | null
  tags: string[]
  version: number
  created_at: string
  updated_at: string
}

export type SkillFull = SkillSummary & {
  body: string
}

export type SecretFinding = {
  field: string
  rule: string
  line: number
}

export class SkillApiError extends Error {
  readonly code: string | null
  readonly status: number
  readonly findings: SecretFinding[]
  constructor(message: string, status: number, code: string | null = null, findings: SecretFinding[] = []) {
    super(message)
    this.status = status
    this.code = code
    this.findings = findings
  }
}

export type SkillCreateInput = {
  title: string
  description?: string
  body: string
  visibility?: SkillVisibility
  tags?: string[]
  submit_for_review?: boolean
}

export type SkillPatchInput = {
  title?: string
  description?: string
  body?: string
  visibility?: SkillVisibility
  tags?: string[]
}

const base = `${API_BASE_URL}/api/taskflow/skills`

async function fail(res: Response, fallback: string): Promise<never> {
  const b = (await res.json().catch(() => null)) as { error?: string; detail?: string; findings?: SecretFinding[] } | null
  const code = b?.error ?? null
  const findings = Array.isArray(b?.findings) ? b.findings : []
  let message = b?.detail ?? (code ? `${fallback}: ${code}` : `${fallback} (${res.status})`)
  if (code === "secret_detected" && findings.length) {
    const first = findings.map((f) => `${f.field}:${f.line} (${f.rule})`).join(", ")
    message = `Secret detected — remove before saving: ${first}`
  }
  throw new SkillApiError(message, res.status, code, findings)
}

function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v != null && String(v).trim() !== "") sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ""
}

export async function listMySkills(
  opts: { visibility?: SkillVisibility; verification_status?: SkillVerificationStatus; q?: string; tag?: string; limit?: number; offset?: number } = {},
  signal?: AbortSignal,
): Promise<SkillSummary[]> {
  const res = await fetch(`${base}${qs(opts)}`, withBearer({ signal }))
  if (!res.ok) return fail(res, "Couldn't load your skills")
  return ((await res.json()) as { skills?: SkillSummary[] }).skills ?? []
}

export async function listPublicSkills(
  opts: { q?: string; tag?: string; limit?: number; offset?: number } = {},
  signal?: AbortSignal,
): Promise<SkillSummary[]> {
  const res = await fetch(`${base}/public${qs(opts)}`, { signal })
  if (!res.ok) return fail(res, "Couldn't load public skills")
  return ((await res.json()) as { skills?: SkillSummary[] }).skills ?? []
}

export async function getSkill(id: number, signal?: AbortSignal): Promise<SkillFull> {
  const res = await fetch(`${base}/${id}`, withBearer({ signal }))
  if (!res.ok) return fail(res, "Couldn't load the skill")
  return (await res.json()) as SkillFull
}

export async function createSkill(input: SkillCreateInput): Promise<SkillFull> {
  const res = await fetch(
    base,
    withBearer({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }),
  )
  if (!res.ok) return fail(res, "Couldn't create skill")
  return (await res.json()) as SkillFull
}

export async function updateSkill(id: number, input: SkillPatchInput): Promise<SkillFull> {
  const res = await fetch(
    `${base}/${id}`,
    withBearer({ method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(input) }),
  )
  if (!res.ok) return fail(res, "Couldn't update skill")
  return (await res.json()) as SkillFull
}

export async function deleteSkill(id: number): Promise<void> {
  const res = await fetch(`${base}/${id}`, withBearer({ method: "DELETE" }))
  if (!res.ok) return fail(res, "Couldn't delete skill")
}

export async function submitSkillForReview(id: number): Promise<SkillSummary> {
  const res = await fetch(`${base}/${id}/submit`, withBearer({ method: "POST" }))
  if (!res.ok) return fail(res, "Couldn't submit skill for review")
  return (await res.json()) as SkillSummary
}

export async function listModerationQueue(
  opts: { status?: SkillVerificationStatus; limit?: number; offset?: number } = { status: "pending_review" },
  signal?: AbortSignal,
): Promise<SkillFull[]> {
  const res = await fetch(`${base}/moderation/queue${qs(opts)}`, withBearer({ signal }))
  if (!res.ok) return fail(res, "Couldn't load verification queue")
  return ((await res.json()) as { skills?: SkillFull[] }).skills ?? []
}

export async function verifySkill(
  id: number,
  decision: "verified" | "rejected",
  reason?: string,
): Promise<SkillSummary> {
  const res = await fetch(
    `${base}/${id}/verify`,
    withBearer({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision, ...(reason?.trim() ? { reason: reason.trim() } : {}) }),
    }),
  )
  if (!res.ok) return fail(res, "Couldn't record verification decision")
  return (await res.json()) as SkillSummary
}
