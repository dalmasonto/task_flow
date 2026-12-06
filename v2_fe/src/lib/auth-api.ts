const AUTH_TOKEN_KEY = "taskflow.auth.token"
const AUTH_USER_KEY = "taskflow.auth.user"

import { readServerOverride } from "@/lib/server-choice"
import { db as siteDb } from "@/lib/site-config"

/// The server every request goes to: the person's choice from the server picker
/// (lib/server-choice.ts) if they made one, else the build's default. Read once
/// at startup; switching servers reloads the page.
export const BUILD_API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? ""
export const API_BASE_URL: string = readServerOverride() ?? BUILD_API_BASE_URL

export type AuthUser = {
  id: number
  username: string
  email: string
  is_staff: boolean
  is_superuser: boolean
}

type LoginResponse = {
  token: string
  user: AuthUser
}

type ApiErrorPayload = {
  detail?: string
  error?: string
}

export type AuthResult =
  | { ok: true; user?: AuthUser; message: string }
  | { ok: false; message: string }

function authUrl(path: string) {
  return `${API_BASE_URL}${path}`
}

export function getStoredToken() {
  return window.localStorage.getItem(AUTH_TOKEN_KEY)
}

/// `init` with the stored bearer token added (caller headers win) and the
/// session cookie kept. Use it for every hand-rolled `fetch` to the API: the
/// session cookie expires after 14 days while the bearer token does not, so a
/// cookie-only call silently 401s for anyone signed in longer than that.
export function withBearer(init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers)
  const token = typeof window === "undefined" ? null : getStoredToken()
  if (token && !headers.has("authorization")) headers.set("authorization", `Bearer ${token}`)
  return { credentials: "include", ...init, headers }
}

export function hasStoredAuthSession() {
  return Boolean(getStoredToken())
}

function storeSession(session: LoginResponse) {
  window.localStorage.setItem(AUTH_TOKEN_KEY, session.token)
  window.localStorage.setItem(AUTH_USER_KEY, JSON.stringify(session.user))
}

export function getStoredUser(): AuthUser | null {
  const raw = window.localStorage.getItem(AUTH_USER_KEY)
  if (!raw) return null

  try {
    return JSON.parse(raw) as AuthUser
  } catch {
    return null
  }
}

export function clearStoredSession() {
  window.localStorage.removeItem(AUTH_TOKEN_KEY)
  window.localStorage.removeItem(AUTH_USER_KEY)
}

const OAUTH_ERROR_KEY = "taskflow.oauth.error"

/** The meaning of an OAuth callback landing, parsed from the URL. */
export type OAuthRedirect =
  | { kind: "token"; token: string }
  | { kind: "error"; message: string }
  | { kind: "none" }

/**
 * Classify a callback landing from its URL fragment and query. Pure — no DOM —
 * so the whole token/error decision is unit-tested in node without jsdom. A
 * bearer token wins over any stray error param.
 */
export function parseOAuthRedirect(hash: string, search: string): OAuthRedirect {
  const frag = new URLSearchParams(hash.replace(/^#/, ""))
  const query = new URLSearchParams(search.replace(/^\?/, ""))
  const token = frag.get("token")
  if (token) return { kind: "token", token }
  const error = frag.get("error") ?? query.get("error")
  if (error) return { kind: "error", message: error }
  return { kind: "none" }
}

/**
 * If this page load is an OAuth callback landing, act on it BEFORE React mounts:
 * a `#token=` is stored in the same slot password login uses (so the auth gate,
 * which reads storage synchronously, sees it on first render); a `#error=` /
 * `?error=` is stashed for the login screen. Either way the fragment/query is
 * stripped so a refresh or a copied URL can't replay it. A no-op on an ordinary
 * load, and `window`-guarded so it is inert under SSR/tests.
 */
export function consumeOAuthRedirect(): void {
  if (typeof window === "undefined") return
  const result = parseOAuthRedirect(window.location.hash, window.location.search)
  if (result.kind === "none") return
  if (result.kind === "token") {
    window.localStorage.setItem(AUTH_TOKEN_KEY, result.token)
  } else {
    window.sessionStorage.setItem(OAUTH_ERROR_KEY, result.message)
  }
  // Keep the path; drop the fragment and any oauth query so nothing lingers.
  window.history.replaceState(null, "", window.location.pathname)
}

/**
 * Read and clear a stashed OAuth error (one-shot), for the login screen to show.
 * `storage` is injectable so this is node-testable; defaults to sessionStorage.
 */
export function takeOAuthError(
  storage?: Pick<Storage, "getItem" | "removeItem">,
): string | null {
  const store =
    storage ?? (typeof window !== "undefined" ? window.sessionStorage : null)
  if (!store) return null
  const value = store.getItem(OAUTH_ERROR_KEY)
  if (value) store.removeItem(OAUTH_ERROR_KEY)
  return value
}

async function readError(response: Response) {
  const fallback = response.statusText || "Request failed"
  const contentType = response.headers.get("content-type") ?? ""
  if (!contentType.includes("application/json")) return fallback

  try {
    const payload = (await response.json()) as ApiErrorPayload
    return payload.detail ?? payload.error ?? fallback
  } catch {
    return fallback
  }
}

function describeNonJson(response: Response, contentType: string, body: string): string {
  const snippet = body.trim().slice(0, 120).replace(/\s+/g, " ")
  const where = response.url ? ` from ${response.url}` : ""
  return (
    `Expected JSON${where} but the server returned ${contentType || "an unknown content type"} ` +
    `(status ${response.status}). The API may be unreachable or the API base URL misconfigured.` +
    (snippet ? ` Response began: "${snippet}"` : "")
  )
}

/**
 * Parse a *successful* response body as JSON, failing loudly and clearly when the
 * server hands back something that isn't JSON — most often an HTML page (a login
 * screen, a 404/gateway page, or the SPA's own index.html when the API base URL is
 * misconfigured or a path isn't proxied). Without this guard, `response.json()`
 * throws the opaque `Unexpected token '<', "<!doctype "... is not valid JSON`, which
 * hides the real problem. Callers must still check `response.ok` first; error bodies
 * are read separately (see readError / readErrorDetail).
 */
export async function readJson<T>(response: Response): Promise<T> {
  if (response.status === 204 || response.status === 205) {
    return undefined as T
  }
  const contentType = response.headers.get("content-type") ?? ""
  const body = await response.text()
  if (body.trim() === "") return undefined as T
  if (!contentType.includes("application/json")) {
    throw new Error(describeNonJson(response, contentType, body))
  }
  try {
    return JSON.parse(body) as T
  } catch {
    throw new Error(describeNonJson(response, contentType, body))
  }
}

async function authRequest<T>(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  const token = getStoredToken()

  if (!headers.has("content-type") && init.body) {
    headers.set("content-type", "application/json")
  }

  if (token && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${token}`)
  }

  const response = await fetch(authUrl(path), {
    ...init,
    headers,
    credentials: "include",
  })

  if (!response.ok) {
    throw new AuthHttpError(response.status, await readError(response))
  }

  return readJson<T>(response)
}

/// A non-2xx auth response, keeping the status so callers can tell "the server
/// rejected this token" (401/403) from a hiccup (5xx, 429).
export class AuthHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function registerUser(input: { username: string; email: string; password: string }): Promise<AuthResult> {
  try {
    const user = await authRequest<AuthUser>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify(input),
    })
    return {
      ok: true,
      user,
      message: "Account created. You can log in with the same username and password.",
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Could not create account." }
  }
}

export async function loginUser(input: { username: string; password: string }): Promise<AuthResult> {
  try {
    const session = await authRequest<LoginResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(input),
    })
    storeSession(session)
    return { ok: true, user: session.user, message: `Logged in as ${session.user.username}.` }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Could not log in." }
  }
}

export async function requestPasswordReset(email: string): Promise<AuthResult> {
  try {
    await authRequest<void>("/api/auth/password-forgot", {
      method: "POST",
      body: JSON.stringify({ email }),
    })
    return { ok: true, message: "Reset request accepted. Check the matching inbox if that account exists." }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Could not request password reset." }
  }
}

export async function confirmPasswordReset(input: { token: string; newPassword: string }): Promise<AuthResult> {
  try {
    await authRequest<void>("/api/auth/password-reset", {
      method: "POST",
      body: JSON.stringify({ token: input.token, new_password: input.newPassword }),
    })
    clearStoredSession()
    return { ok: true, message: "Password updated. Log in with the new password." }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Could not update password." }
  }
}

/// Rotate the caller's password. Backend route: `POST /api/auth/change-password`
/// with `{current_password, new_password}` (umbral-auth). 204 on success; 400
/// `invalid_credentials` (wrong current password) or `weak_password` otherwise.
export async function changePassword(input: {
  currentPassword: string
  newPassword: string
}): Promise<AuthResult> {
  try {
    await authRequest<void>("/api/auth/change-password", {
      method: "POST",
      body: JSON.stringify({
        current_password: input.currentPassword,
        new_password: input.newPassword,
      }),
    })
    return { ok: true, message: "Password updated." }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Could not update password." }
  }
}

/// Who the stored token belongs to. Only the server saying the token is no good
/// (401/403) signs you out. A network drop, a 5xx, a 429, or a check cut short by
/// navigating away used to clear the session too, signing people out for a
/// blip; those now keep the stored user. The server still checks the token on
/// every request, so this only decides what the UI shows meanwhile.
export async function fetchCurrentUser(): Promise<AuthUser | null> {
  try {
    return await authRequest<AuthUser>("/api/auth/me")
  } catch (error) {
    if (error instanceof AuthHttpError && (error.status === 401 || error.status === 403)) {
      // The session is over (expired or revoked): its cached workspace goes
      // too, as on logout. Lazy: local-cache imports this module.
      const gone = getStoredUser()
      if (gone) await import("@/lib/local-cache").then((m) => m.clearLocalCache(gone.id)).catch(() => undefined)
      clearStoredSession()
      // The kept copy for this server is the same dead token; drop it too, or a
      // later switch back would adopt it and bounce to sign-in once.
      await siteDb.sessions.delete(API_BASE_URL).catch(() => undefined)
      return null
    }
    return getStoredUser()
  }
}

export async function logoutUser() {
  try {
    await authRequest<void>("/api/auth/logout", { method: "POST" })
  } finally {
    clearStoredSession()
    // Logging out means "not signed in here": drop any session kept for this
    // server too, or switching away and back would sign you straight in again.
    await siteDb.sessions.delete(API_BASE_URL).catch(() => undefined)
  }
}

/// Make `token`/`user` the active session (used when switching back to a server
/// whose session was kept). The caller reloads; App re-validates it then.
export function adoptStoredSession(token: string, user: AuthUser) {
  storeSession({ token, user } as LoginResponse)
}
