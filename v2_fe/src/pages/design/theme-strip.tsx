/// The token panel's theme strip (#619): `Light | Dark | … | +`. Picking a
/// chip makes the editor below show that theme's values; each chip's ⋯ menu
/// duplicates it (every theme) or renames / moves / deletes it (not light).
/// All edits are local to the editor's `doc` until "Save tokens", like every
/// other token edit; the document logic is `token-themes.ts` (tested).

import { useState } from "react"
import { MoreHorizontalIcon, PlusIcon } from "lucide-react"

import { ConfirmDeleteDialog } from "@/components/confirm-delete-dialog"
import { Input } from "@/components/ui/input"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { DesignTokensDoc } from "@/lib/design-api"
import { cn } from "@/lib/utils"
import {
  LIGHT,
  addTheme,
  declaredThemes,
  deleteTheme,
  duplicateTheme,
  moveTheme,
  renameTheme,
  resolvedThemeAppearance,
  setThemeAppearance,
  themeLabel,
  themeNameError,
  themeOverrideCount,
} from "./token-themes"

type Editing = { mode: "add" } | { mode: "rename"; name: string } | { mode: "duplicate"; source: string }

export function ThemeStrip({
  doc,
  active,
  onSelect,
  onDocChange,
}: {
  doc: DesignTokensDoc
  active: string
  onSelect: (theme: string) => void
  onDocChange: (doc: DesignTokensDoc) => void
}) {
  const [editing, setEditing] = useState<Editing | null>(null)
  // The theme waiting on "Delete theme?" — deleting discards its values from
  // the editor's doc (stored on Save tokens), so it is confirmed first.
  // The name outlives `open` so the closing animation keeps its title.
  const [toDelete, setToDelete] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [draft, setDraft] = useState("")
  const names = declaredThemes(doc)
  const movable = names.slice(1)
  const renaming = editing?.mode === "rename" ? editing.name : undefined
  const error = editing && draft.trim() ? themeNameError(doc, draft.trim(), renaming) : null

  const start = (next: Editing, initial: string) => {
    setEditing(next)
    setDraft(initial)
  }

  const commit = () => {
    if (!editing) return
    const name = draft.trim()
    if (themeNameError(doc, name, renaming)) return
    if (editing.mode === "add") onDocChange(addTheme(doc, name))
    else if (editing.mode === "rename") onDocChange(renameTheme(doc, editing.name, name))
    else onDocChange(duplicateTheme(doc, editing.source, name))
    onSelect(name)
    setEditing(null)
  }

  const remove = (name: string) => {
    onDocChange(deleteTheme(doc, name))
    if (active === name) onSelect(LIGHT)
  }

  return (
    <div className="border-b px-3 py-2">
      <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Theme">
        {names.map((name) => (
          <div
            key={name}
            className={cn(
              "flex items-center rounded-full border text-xs transition-colors",
              name === active ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={name === active}
              className="py-1 pr-1 pl-3 font-medium"
              onClick={() => onSelect(name)}
            >
              {themeLabel(doc, name)}
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    className="mr-0.5 rounded-full p-1 opacity-70 hover:opacity-100"
                    aria-label={`${themeLabel(doc, name)} theme actions`}
                  />
                }
              >
                <MoreHorizontalIcon className="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent className="w-44" align="start">
                <DropdownMenuItem onClick={() => start({ mode: "duplicate", source: name }, `${name === LIGHT ? "new" : name}-copy`)}>
                  Duplicate
                </DropdownMenuItem>
                {name !== LIGHT ? (
                  <>
                    <DropdownMenuItem onClick={() => start({ mode: "rename", name }, name)}>Rename</DropdownMenuItem>
                    <DropdownMenuItem disabled={movable.indexOf(name) === 0} onClick={() => onDocChange(moveTheme(doc, name, -1))}>
                      Move left
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={movable.indexOf(name) === movable.length - 1}
                      onClick={() => onDocChange(moveTheme(doc, name, 1))}
                    >
                      Move right
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    {/* #626: what the device frame's status bar and the page's
                        color-scheme follow. Auto = the frame reads the page. */}
                    <DropdownMenuGroup>
                      <DropdownMenuLabel>Appearance</DropdownMenuLabel>
                      <DropdownMenuRadioGroup
                        value={resolvedThemeAppearance(doc, name) ?? "auto"}
                        onValueChange={(value) =>
                          onDocChange(setThemeAppearance(doc, name, value === "light" || value === "dark" ? value : null))
                        }
                      >
                        <DropdownMenuRadioItem value="light">Light</DropdownMenuRadioItem>
                        <DropdownMenuRadioItem value="dark">Dark</DropdownMenuRadioItem>
                        <DropdownMenuRadioItem
                          value="auto"
                          disabled={name === "dark"}
                          title={name === "dark" ? "A theme named dark is always dark" : undefined}
                        >
                          Auto
                        </DropdownMenuRadioItem>
                      </DropdownMenuRadioGroup>
                    </DropdownMenuGroup>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => {
                        setToDelete(name)
                        setDeleteOpen(true)
                      }}
                    >
                      Delete
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ))}
        <button
          type="button"
          title="Add a theme"
          aria-label="Add a theme"
          className="rounded-md border border-dashed px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
          onClick={() => start({ mode: "add" }, "")}
        >
          <PlusIcon className="size-3" />
        </button>
      </div>
      {editing ? (
        <form
          className="mt-1.5 flex items-center gap-1"
          onSubmit={(e) => {
            e.preventDefault()
            commit()
          }}
        >
          <Input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setEditing(null)
            }}
            placeholder={editing.mode === "rename" ? "new-name" : "theme-name"}
            aria-label={editing.mode === "rename" ? "New theme name" : "Theme name"}
            className="h-7 w-32 px-1.5 text-xs md:text-xs"
          />
          <button type="submit" className="rounded bg-muted px-1.5 py-0.5 text-[10px] hover:bg-muted/70">
            {editing.mode === "add" ? "Add" : editing.mode === "rename" ? "Rename" : "Duplicate"}
          </button>
          <button type="button" className="px-1 text-[10px] text-muted-foreground" onClick={() => setEditing(null)}>
            Cancel
          </button>
          {error ? <span className="text-[10px] text-destructive">{error}</span> : null}
        </form>
      ) : null}
      <ConfirmDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete the ${toDelete ? themeLabel(doc, toDelete) : ""} theme?`}
        description={(() => {
          const n = toDelete ? themeOverrideCount(doc, toDelete) : 0
          const values = n === 0 ? "It has no values of its own" : `Its ${n} value${n === 1 ? "" : "s"} will be removed`
          return `${values}; tokens fall back to light. Nothing is stored until you click Save tokens.`
        })()}
        confirmLabel="Delete theme"
        onConfirm={async () => {
          if (toDelete) remove(toDelete)
        }}
      />
    </div>
  )
}
