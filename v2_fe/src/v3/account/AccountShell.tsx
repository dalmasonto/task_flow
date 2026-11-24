/// The account pages render inside the Settings layout's <Outlet/>
/// (settings/SettingsLayout): AccountShell is now just their panel. The
/// invitations badge lives in the layout's nav.
import type { ReactNode } from "react"

import { SettingsPanel } from "../settings/SettingsLayout"

export function AccountShell({ children, actions }: { children: ReactNode; actions?: ReactNode; inviteCount?: number }) {
  return <SettingsPanel actions={actions}>{children}</SettingsPanel>
}
