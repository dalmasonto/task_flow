/// #1478: a room's face. Its uploaded logo when it has one; otherwise a default
/// by what the room IS (by marker, never by name, since rooms can be renamed):
/// the design room a palette, the database room a database, a group people,
/// anything else a hash.
import { useState } from "react"
import { DatabaseIcon, HashIcon, PaletteIcon, UsersIcon } from "lucide-react"

import type { TaskflowAgentChannel } from "@/api/client"
import { mediaUrlFromKey } from "@/lib/media-items"
import { cn } from "@/lib/utils"

export type RoomLook = Pick<TaskflowAgentChannel, "kind" | "is_design"> & { avatar?: string | null }

export function RoomIcon({ room, isDb = false, className }: { room: RoomLook | null | undefined; isDb?: boolean; className?: string }) {
  const [broken, setBroken] = useState<string | null>(null)
  const avatar = room?.avatar && room.avatar !== broken ? room.avatar : null
  const Icon = room?.is_design ? PaletteIcon : isDb ? DatabaseIcon : room?.kind === "group" ? UsersIcon : HashIcon
  return (
    <span className={cn("relative inline-flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground", className)} aria-hidden>
      {avatar ? (
        <img src={mediaUrlFromKey(avatar)} alt="" className="size-full object-cover" onError={() => setBroken(avatar)} />
      ) : (
        <Icon className="size-[45%]" />
      )}
    </span>
  )
}
