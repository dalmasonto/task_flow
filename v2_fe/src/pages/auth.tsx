import { ShieldCheckIcon } from "lucide-react"

import { Spinner } from "@/components/ui/spinner"

/// Shown while App validates a stored session, before any app page renders.
export function AuthGateScreen() {
  return (
    <main className="v3 grid min-h-svh place-items-center bg-background px-4 text-foreground">
      <section
        className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 text-center shadow-sm"
        aria-busy="true"
        aria-live="polite"
      >
        <div className="mx-auto flex size-11 items-center justify-center rounded-xl bg-primary/10 text-primary ring-1 ring-primary/20">
          <ShieldCheckIcon className="size-5" />
        </div>
        <h1 className="mt-4 text-lg font-semibold tracking-tight">Checking workspace access</h1>
        <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
          Validating your session before opening TaskFlow.
        </p>
        <div className="mt-5 inline-flex items-center gap-2 rounded-full border border-border bg-muted/50 px-3 py-1 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>Verifying credentials…</span>
        </div>
      </section>
    </main>
  )
}
