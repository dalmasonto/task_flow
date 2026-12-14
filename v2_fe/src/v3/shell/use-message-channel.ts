import { useCallback } from "react"

import { taskflowApi, taskflowTables } from "@/lib/taskflow-api"

import { useWorkspace } from "../workspace"

/// Which channel a message lives in: from what is loaded, else from the server.
export function useMessageChannel() {
  const { live } = useWorkspace()
  return useCallback(
    async (messageId: number): Promise<number | null> => {
      const held = live?.agentMessages.find((m) => "id" in m && m.id === messageId)
      if (held) return held.channel
      try {
        return (await taskflowApi.get(taskflowTables.agentMessages, messageId)).channel
      } catch {
        return null
      }
    },
    [live?.agentMessages],
  )
}
