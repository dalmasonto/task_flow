import { describe, expect, it } from "vitest"

import { approvalHeadline, type ApprovalRequest } from "./approvals-api"

const req: ApprovalRequest = {
  id: 3,
  project: 9,
  agent: 4,
  agent_label: "Claude (main)",
  action: "evidence.delete",
  target_ref: "evidence:41",
  summary: "stale run",
  status: "pending",
  decided_by: null,
  decided_at: null,
  created_at: "2026-12-10T09:00:00Z",
}

describe("approvalHeadline", () => {
  it("names the agent, the action and the exact target", () => {
    expect(approvalHeadline(req)).toBe("Claude (main) wants to evidence.delete — evidence:41")
  })

  it("falls back gracefully without a label", () => {
    expect(approvalHeadline({ ...req, agent_label: null })).toBe("An agent wants to evidence.delete — evidence:41")
  })
})
