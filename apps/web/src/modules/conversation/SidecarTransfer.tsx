import { createContext, useContext, useEffect, useRef, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { useMatch } from 'react-router-dom'
import type { CurrentFileAttachment } from '../projects/ProjectFolderConversationContext'

export type Transfer = {
  spaceId: string; projectId: string; roomId: string; sessionId: string
  focusRefs: Array<{ type: 'task'; id: string }>
  file: CurrentFileAttachment | null
  recipient?: string
}

// Only a navigation nonce enters history. References stay with this signed-in
// Shell, never in a URL, history state, local storage or another account.
const Pending = createContext<{ current: (Transfer & { nonce: string }) | null } | null>(null)
export function SidecarTransfer({ children }: { children: ReactNode }) {
  const pending = useRef<(Transfer & { nonce: string }) | null>(null)
  const atDestination = Boolean(useMatch('/agent-work'))
  // Leaving the destination also abandons a failed or still pending handoff.
  useEffect(() => {
    if (!atDestination) pending.current = null
  }, [atDestination])
  return <Pending.Provider value={pending}>{children}</Pending.Provider>
}
export const useSidecarTransfer = () => useContext(Pending)

// The destination page keeps a single unsent reference set while switching
// between the directory and work views. A different Session cannot consume it.
export const TransferredDraft = createContext<{
  value: Transfer | null
  update: Dispatch<SetStateAction<Transfer | null>>
}>({ value: null, update: () => {} })
