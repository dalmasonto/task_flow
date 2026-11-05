/// #1078: the agent-permission and provider controls shared by the link form
/// and the Edit-agent sheet, so the two can never offer different choices.

import { useState } from "react"
import { ShieldCheckIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { AGENT_CAPABILITIES, AGENT_PRESETS, presetOf, type AgentPolicy } from "@/lib/agent-scopes"
import { AGENT_PROVIDERS, providerOf, type AgentProviderId } from "@/lib/agent-providers"
import { cn } from "@/lib/utils"

const CHIP =
  "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-50"
const CHIP_ON = "border-primary bg-primary/10 text-primary hover:bg-primary/15"

export function ProviderMark({ provider, className }: { provider: string | null | undefined; className?: string }) {
  const p = providerOf(provider)
  return (
    <span
      className={cn(
        "inline-flex size-5 items-center justify-center rounded bg-muted font-mono text-[9px] font-semibold text-muted-foreground",
        className
      )}
      title={p.label}
      aria-label={p.label}
    >
      {p.mark}
    </span>
  )
}

/// Which CLI the agent runs under: one row of chips (five options fit; a select
/// would hide them behind a click).
export function ProviderPicker({
  value,
  onChange,
  disabled,
}: {
  value: AgentProviderId
  onChange: (next: AgentProviderId) => void
  disabled?: boolean
}) {
  return (
    <div role="radiogroup" aria-label="Provider" className="flex flex-wrap gap-1.5">
      {AGENT_PROVIDERS.map((p) => (
        <button
          key={p.id}
          type="button"
          role="radio"
          aria-checked={value === p.id}
          disabled={disabled}
          className={cn(CHIP, value === p.id && CHIP_ON)}
          onClick={() => onChange(p.id)}
        >
          <ProviderMark provider={p.id} className={value === p.id ? "bg-primary/15 text-primary" : undefined} />
          {p.label}
        </button>
      ))}
    </div>
  )
}

/// Permission presets as chips; "Custom" lights up when the grid matches none.
export function PresetPicker({
  policy,
  onChange,
  disabled,
}: {
  policy: AgentPolicy
  onChange: (next: AgentPolicy) => void
  disabled?: boolean
}) {
  const current = presetOf(policy)
  const description =
    current === "custom"
      ? "A custom mix. Adjust it under Permissions."
      : AGENT_PRESETS.find((p) => p.id === current)?.description
  return (
    <div className="grid gap-1.5">
      <div role="radiogroup" aria-label="Permissions preset" className="flex flex-wrap gap-1.5">
        {AGENT_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={current === p.id}
            disabled={disabled}
            className={cn(CHIP, current === p.id && CHIP_ON)}
            onClick={() => onChange({ denied: [...p.policy.denied], granted: [...p.policy.granted] })}
          >
            {p.label}
          </button>
        ))}
        {current === "custom" ? <span className={cn(CHIP, CHIP_ON, "cursor-default")}>Custom</span> : null}
      </div>
      <span className="text-xs text-muted-foreground">{description}</span>
    </div>
  )
}

/// The full checkbox list. Default-on capabilities DENY when unticked; the
/// grant (off by default) GRANTS when ticked — one list, two meanings.
export function CapabilityGrid({
  policy,
  onChange,
  disabled,
}: {
  policy: AgentPolicy
  onChange: (next: AgentPolicy) => void
  disabled?: boolean
}) {
  const toggle = (id: string, defaultOn: boolean, checked: boolean) => {
    if (defaultOn) {
      const denied = checked ? policy.denied.filter((d) => d !== id) : [...new Set([...policy.denied, id])]
      onChange({ ...policy, denied })
    } else {
      const granted = checked ? [...new Set([...policy.granted, id])] : policy.granted.filter((g) => g !== id)
      onChange({ ...policy, granted })
    }
  }
  return (
    <fieldset className="grid gap-1.5 sm:grid-cols-2" disabled={disabled}>
      {AGENT_CAPABILITIES.map((capability) => {
        const checked = capability.defaultOn
          ? !policy.denied.includes(capability.id)
          : policy.granted.includes(capability.id)
        return (
          <label key={capability.id} className="flex items-start gap-2" title={capability.description}>
            <input
              type="checkbox"
              className="mt-0.5 size-4 accent-primary"
              checked={checked}
              onChange={(event) => toggle(capability.id, capability.defaultOn, event.target.checked)}
            />
            <span className="grid gap-0.5">
              <span className="text-xs font-medium">
                {capability.label}
                {capability.defaultOn ? null : <span className="ml-1 text-muted-foreground">(off by default)</span>}
              </span>
              <span className="text-xs text-muted-foreground">{capability.description}</span>
            </span>
          </label>
        )
      })}
    </fieldset>
  )
}

export type AgentEditDraft = {
  displayName: string
  provider: AgentProviderId
  model: string
  policy: AgentPolicy
}

/// #1078: edit an agent in place — name, provider, model and, for an
/// owner/admin, its permissions. Saves through one PATCH; the key is kept.
export function AgentEditSheet({
  open,
  onOpenChange,
  initial,
  canChangePermissions,
  onSave,
  onOpenInstructions,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  initial: AgentEditDraft & { profile: string | null }
  /// Only an owner/admin may; for anyone else the grid is read-only and the
  /// PATCH leaves permissions out (the server would 403 it).
  canChangePermissions: boolean
  onSave: (draft: AgentEditDraft, changedPermissions: boolean) => Promise<void>
  onOpenInstructions?: () => void
}) {
  const [draft, setDraft] = useState<AgentEditDraft>(initial)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // No reset effect: the caller mounts the sheet per agent (`key={agent.id}`)
  // and only while it is open, so a fresh draft comes from `initial` each time.

  const permissionsChanged =
    presetKey(draft.policy) !== presetKey(initial.policy)
  const dirty =
    draft.displayName.trim() !== initial.displayName ||
    draft.provider !== initial.provider ||
    draft.model.trim() !== initial.model ||
    permissionsChanged

  const save = async () => {
    if (!draft.displayName.trim()) {
      setError("The agent needs a name.")
      return
    }
    setPending(true)
    setError(null)
    try {
      await onSave(draft, permissionsChanged && canChangePermissions)
      onOpenChange(false)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save the agent.")
    } finally {
      setPending(false)
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {/* z-[70]: above the app-wide floating Chat button and session pill (z-[60]), which otherwise cover the footer's Save. */}
      <SheetContent side="right" className="z-[70] gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-md">
        <SheetHeader className="border-b">
          <SheetTitle>Edit agent</SheetTitle>
          <SheetDescription>
            Changes apply to its current key. Nothing to reconnect or re-paste.
            {initial.profile ? (
              <>
                {" "}Profile <code className="rounded bg-muted px-1 py-0.5 text-[11px]">{initial.profile}</code>.
              </>
            ) : null}
          </SheetDescription>
        </SheetHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <div className="grid flex-1 content-start gap-5 overflow-y-auto p-4">
            <label className="grid gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">Name</span>
              <Input
                value={draft.displayName}
                maxLength={120}
                disabled={pending}
                onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
              />
            </label>
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">Runs under</span>
              <ProviderPicker
                value={draft.provider}
                disabled={pending}
                onChange={(provider) => setDraft({ ...draft, provider })}
              />
            </div>
            <label className="grid gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">Model (optional)</span>
              <Input
                value={draft.model}
                maxLength={80}
                placeholder="e.g. opus-5.5"
                disabled={pending}
                onChange={(event) => setDraft({ ...draft, model: event.target.value })}
              />
            </label>
            <div className="grid gap-2">
              <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <ShieldCheckIcon className="size-3.5" />
                Permissions
              </span>
              {canChangePermissions ? null : (
                <span className="text-xs text-muted-foreground">Only a project owner or admin can change these.</span>
              )}
              <PresetPicker
                policy={draft.policy}
                disabled={pending || !canChangePermissions}
                onChange={(policy) => setDraft({ ...draft, policy })}
              />
              <div className="rounded-lg border bg-muted/40 p-3">
                <CapabilityGrid
                  policy={draft.policy}
                  disabled={pending || !canChangePermissions}
                  onChange={(policy) => setDraft({ ...draft, policy })}
                />
              </div>
            </div>
            {onOpenInstructions ? (
              <Button type="button" variant="link" className="h-auto justify-start p-0 text-xs" onClick={onOpenInstructions}>
                Edit role &amp; instructions…
              </Button>
            ) : null}
          </div>
          <SheetFooter className="border-t">
            {error ? <p className="text-xs font-medium text-destructive">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={pending || !dirty}>
                {pending ? "Saving…" : "Save"}
              </Button>
            </div>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  )
}

function presetKey(policy: AgentPolicy): string {
  return `${[...policy.denied].sort().join(",")}|${[...policy.granted].sort().join(",")}`
}
