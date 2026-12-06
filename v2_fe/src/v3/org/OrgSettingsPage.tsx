/// Organisation settings (design: org-settings.html), on the #1133 org API.
/// Stage A stores a name and a slug; the name is editable (owners and admins),
/// the slug is fixed. Budgets, SSO and deleting the org wait for their backend.
import { useState, type FormEvent } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"

import { renameOrg, type OrgDetail } from "./org-api"
import { manages } from "./org-logic"
import { OrgFrame } from "./OrgFrame"

function SettingsForm({ org, reload }: { org: OrgDetail; reload: () => void }) {
  const [name, setName] = useState(org.name)
  const [saving, setSaving] = useState(false)
  const canEdit = manages(org.my_role)
  const trimmed = name.trim()
  const dirty = trimmed !== org.name && trimmed.length > 0 && trimmed.length <= 120

  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (!dirty) return
    setSaving(true)
    try {
      await renameOrg(org.id, trimmed)
      toast.success("Organisation renamed")
      reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={save} className="max-w-lg">
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="org-name">Name</FieldLabel>
          <Input id="org-name" value={name} maxLength={120} disabled={!canEdit} onChange={(e) => setName(e.target.value)} />
          {!canEdit ? <FieldDescription>Only owners and admins can rename the organisation.</FieldDescription> : null}
        </Field>
        <Field>
          <FieldLabel htmlFor="org-slug">Slug</FieldLabel>
          <Input id="org-slug" value={org.slug} readOnly disabled className="font-mono" />
          <FieldDescription>Set when the organisation was made; it doesn't change.</FieldDescription>
        </Field>
      </FieldGroup>
      {canEdit ? (
        <Button type="submit" size="sm" className="mt-4" disabled={!dirty || saving}>
          {saving ? <Spinner /> : null}
          Save
        </Button>
      ) : null}
    </form>
  )
}

export function OrgSettingsPage() {
  return (
    <OrgFrame tab="settings" title="Organisation settings">
      {(org, reload) => <SettingsForm key={`${org.id}:${org.name}`} org={org} reload={reload} />}
    </OrgFrame>
  )
}
