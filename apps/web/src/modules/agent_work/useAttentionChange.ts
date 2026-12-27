import { useEffect } from 'react'
import { isTabShown, onTabReturn } from '../../lib/tabReturn'
import { useOptionalAttention } from './AgentAttentionProvider'

/**
 * Calls back when the attention stream has reached another version, for a page
 * that reads one work itself. A hidden tab is told once, when it returns.
 * `changed` stays the same between renders.
 */
export function useAttentionChange(changed: () => void) {
  const store = useOptionalAttention()?.store
  useEffect(() => {
    if (!store) return
    let seen = store.state.version
    // Access was taken away: the store names no version until it is back, and what the page read or was refused meanwhile is unknown.
    let lost = store.state.freshness === 'denied'
    const look = () => {
      const { version } = store.state
      if (!version) { lost ||= Boolean(seen) || store.state.freshness === 'denied'; return }
      if (version === seen && !lost || !isTabShown()) return
      // The first version follows what the page has just read.
      const read = Boolean(seen) || lost
      seen = version; lost = false
      if (read) changed()
    }
    const stopListening = store.subscribe(look), stopReturns = onTabReturn(look)
    return () => { stopListening(); stopReturns() }
  }, [store, changed])
}
