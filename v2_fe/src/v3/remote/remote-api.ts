/// #1491: the remote-machines API (the page's data). The secret is
/// write-only: reads carry `has_secret`, never the value.
import { API_BASE_URL, readJson, withBearer } from "@/lib/auth-api"

export type RemoteMachine = {
  id: number
  project: number
  name: string
  base_url: string
  auth_header: string
  has_secret: boolean
  /// Extra headers sent with the token (names only; values are write-only).
  headers?: { name: string; has_value: boolean }[]
  created_by: number | null
  created_at: string | null
}

async function call<T>(path: string, init: RequestInit = {}, fallback = "Something went wrong"): Promise<T> {
  const res = await fetch(`${API_BASE_URL}${path}`, withBearer(init))
  if (!res.ok) {
    const body = (await res.clone().json().catch(() => null)) as { error?: string; detail?: string } | null
    throw new Error(body?.detail ?? body?.error ?? `${fallback} (${res.status}).`)
  }
  if (res.status === 204) return undefined as T
  return readJson<T>(res)
}

const base = (projectId: number) => `/api/taskflow/projects/${projectId}/remote-machines`

export async function fetchRemoteMachines(projectId: number, signal?: AbortSignal): Promise<RemoteMachine[]> {
  const body = await call<{ machines: RemoteMachine[] }>(base(projectId), { signal }, "Couldn't load the machines")
  return body.machines ?? []
}

/// An extra header as sent: a blank/absent `value` keeps the stored one.
export type HeaderInput = { name: string; value?: string }

/// `headers` is the FULL set (replaces what is stored).
export type MachineInput = { name: string; base_url: string; auth_header?: string; auth_secret?: string; headers?: HeaderInput[] }

export function createRemoteMachine(projectId: number, input: MachineInput): Promise<RemoteMachine> {
  return call(base(projectId), { method: "POST", body: JSON.stringify(input) }, "Couldn't add the machine")
}

export function updateRemoteMachine(projectId: number, id: number, input: Partial<MachineInput>): Promise<RemoteMachine> {
  return call(`${base(projectId)}/${id}`, { method: "PATCH", body: JSON.stringify(input) }, "Couldn't save the machine")
}

export function deleteRemoteMachine(projectId: number, id: number): Promise<void> {
  return call(`${base(projectId)}/${id}`, { method: "DELETE" }, "Couldn't remove the machine")
}

export type StartResult = { started?: boolean; session?: string; profile?: string; error?: string; detail?: string }

export function startRemoteMachine(
  projectId: number,
  id: number,
  input: { profile: string; command: string; cwd?: string },
): Promise<StartResult> {
  return call(`${base(projectId)}/${id}/start`, { method: "POST", body: JSON.stringify(input) }, "Couldn't start the agent there")
}
