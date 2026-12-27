import { useCallback } from 'react'
import { workUnreadPrompt, type AgentWorkItem } from '@rainver/protocol'
import { useAttentionEvidence } from './useAgentWorkList'

/** `shownUnread` for rows and list totals; follows every reading, status and accepted send. */
export function useShownUnread(): (item: AgentWorkItem) => { own: boolean; other: boolean } {
  const { store, revision } = useAttentionEvidence()
  return useCallback((item: AgentWorkItem) => store ? store.prompts(item) : workUnreadPrompt(item),
    [store, revision]) // eslint-disable-line react-hooks/exhaustive-deps -- `revision` is what the store's own content changes by
}
