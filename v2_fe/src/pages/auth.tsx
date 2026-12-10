import { LockIcon } from "lucide-react"

/// Shown while App validates a stored session, before any app page renders.
export function AuthGateScreen() {
  return (
    <main className="grid min-h-svh place-items-center bg-background px-4 text-foreground">
      <section className="w-full max-w-sm rounded-lg border bg-card p-5 text-center shadow-sm">
        <span className="mx-auto flex size-10 items-center justify-center rounded-lg bg-primary/10 text-primary ring-1 ring-primary/20">
          <LockIcon className="size-5" />
        </span>
        <h1 className="mt-4 text-lg font-semibold">Checking workspace access</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Validating your session before opening the dashboard.
        </p>
      </section>
    </main>
  )
}
