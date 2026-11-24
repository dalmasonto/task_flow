/// The people's-photos map (see avatars.tsx, which fills it).
import { createContext, useContext } from "react"

export type Avatars = { byName: Map<string, string>; byUser: Map<number, string> }
export const EMPTY_AVATARS: Avatars = { byName: new Map(), byUser: new Map() }
export const AvatarContext = createContext<Avatars>(EMPTY_AVATARS)
export const useAvatars = () => useContext(AvatarContext)
