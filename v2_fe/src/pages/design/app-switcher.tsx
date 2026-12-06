/// #1061: which app of the design project is on screen, and making a new one.
/// An app is a folder of pages (`/admin/`, `/admin/users`) sharing the
/// project's tokens and components; see `lib/design-apps`.
import { useState, type FormEvent } from "react"
import { AppWindowIcon, PlusIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { isAppSlug, slugifyApp, type DesignApp } from "@/lib/design-apps"

const MAIN = "__main__"
const NEW = "__new__"

export function AppSwitcher({
  apps,
  current,
  onChange,
  onCreate,
}: {
  apps: DesignApp[]
  current: string | null
  onChange: (slug: string | null) => void
  onCreate: (app: { slug: string; name: string }) => void
}) {
  const [creating, setCreating] = useState(false)
  const items: Record<string, string> = Object.fromEntries(apps.map((a) => [a.slug ?? MAIN, a.name]))
  items[NEW] = "New app…"

  return (
    <>
      <Select
        items={items}
        value={current ?? MAIN}
        onValueChange={(v) => {
          if (v === NEW) return setCreating(true)
          if (typeof v === "string") onChange(v === MAIN ? null : v)
        }}
      >
        <SelectTrigger className="h-8 w-auto min-w-32 max-w-56 gap-1.5" aria-label="App" title="Which app of this project to design">
          <AppWindowIcon className="size-4 text-muted-foreground" />
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {apps.map((a) => (
            <SelectItem key={a.slug ?? MAIN} value={a.slug ?? MAIN}>
              <span className="flex w-full items-center justify-between gap-4">
                <span className="truncate">{a.name}</span>
                <span className="font-mono text-xs text-muted-foreground">{a.slug ? `/${a.slug}/` : "/"} · {a.pages}</span>
              </span>
            </SelectItem>
          ))}
          <div role="separator" className="-mx-1 my-1 h-px bg-border" />
          <SelectItem value={NEW}>
            <span className="flex items-center gap-1.5">
              <PlusIcon className="size-4" />
              New app…
            </span>
          </SelectItem>
        </SelectContent>
      </Select>
      {creating ? (
        <NewAppDialog
          taken={apps}
          onClose={() => setCreating(false)}
          onCreate={(app) => {
            setCreating(false)
            onCreate(app)
          }}
        />
      ) : null}
    </>
  )
}

function NewAppDialog({ taken, onClose, onCreate }: { taken: DesignApp[]; onClose: () => void; onCreate: (app: { slug: string; name: string }) => void }) {
  const [name, setName] = useState("")
  const [slug, setSlug] = useState("")
  const [slugTouched, setSlugTouched] = useState(false)
  const effectiveSlug = slugTouched ? slug : slugifyApp(name)
  const trimmed = name.trim()

  const problem = !trimmed
    ? null
    : trimmed.length > 40
      ? "Keep the name to 40 characters."
      : taken.some((a) => a.name.toLowerCase() === trimmed.toLowerCase())
        ? "An app already has that name."
        : !isAppSlug(effectiveSlug)
          ? "The address can use lowercase letters, digits, - and _ (and can't be preview or f)."
          : taken.some((a) => a.slug === effectiveSlug)
            ? "An app already uses that address."
            : null

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!trimmed || problem) return
    onCreate({ slug: effectiveSlug, name: trimmed })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>New app</DialogTitle>
            <DialogDescription>
              Another UI in this project, like an admin dashboard or a user app. It shares the project&apos;s colours, fonts and components, and has its own
              pages.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="mt-4">
            <Field data-invalid={problem ? true : undefined}>
              <FieldLabel htmlFor="app-name">Name</FieldLabel>
              <Input id="app-name" autoFocus placeholder="e.g. Admin dashboard" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            </Field>
            <Field>
              <FieldLabel htmlFor="app-slug">Address</FieldLabel>
              <Input
                id="app-slug"
                className="font-mono"
                placeholder="admin"
                value={effectiveSlug}
                onChange={(e) => {
                  setSlugTouched(true)
                  setSlug(e.target.value.toLowerCase())
                }}
              />
              <FieldDescription>
                Its pages live at <span className="font-mono">/{effectiveSlug || "admin"}/</span> (home) and{" "}
                <span className="font-mono">/{effectiveSlug || "admin"}/users</span>.
              </FieldDescription>
            </Field>
            {problem ? <FieldError>{problem}</FieldError> : null}
          </FieldGroup>
          <DialogFooter className="mt-4">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!trimmed || !!problem}>
              Create app
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
