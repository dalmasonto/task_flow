/// Pure rules for the remote-machines page (tested in remote-logic.test.ts).

/** The profile slug inside an agent identifier (`agent:2:x:main` → `main`). */
export function profileSlug(identifier: string | null | undefined): string {
  const last = identifier?.split(":").at(-1)?.trim()
  return last && /^[a-z0-9][a-z0-9_-]*$/.test(last) ? last : ""
}

/** The machine form's first problem, or null. Mirrors the server's checks. */
export function machineFormError(form: { name: string; base_url: string; auth_header: string }): string | null {
  if (!form.name.trim()) return "Give the machine a name."
  if (form.name.trim().length > 120) return "The name is at most 120 characters."
  const url = form.base_url.trim()
  if (!url) return "A machine address is required."
  if (url.length > 400 || /\s/.test(url) || !(url.startsWith("https://") || url.startsWith("http://"))) {
    return "An http(s) address, at most 400 characters, no spaces."
  }
  const header = form.auth_header.trim()
  if (header && (header.length > 60 || !/^[A-Za-z0-9_.-]+$/.test(header))) {
    return "The auth header must be a plain HTTP header name."
  }
  return null
}

/** The start dialog's first problem, or null. */
export function startFormError(form: { profile: string; command: string }): string | null {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(form.profile.trim())) return "Pick an agent (its profile drives the session name)."
  if (!form.command.trim()) return "A command to run is required — the agent's saved start command is prefilled when it has one."
  if (form.command.length > 2000) return "The command is at most 2000 characters."
  return null
}
