import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import { mergeAbortSignals } from '../../lib/mergeAbortSignals'
import { useConversationScope } from './ConversationScope'

// An embedded Room editor reports its own @file reads to the surrounding send controls.
export const EditorSnapshotPendingContext = createContext<((pending: boolean) => void) | undefined>(undefined)

export function useFileSnapshotRequest(resetToken: number, projectId?: string | null, sessionId?: string | null) {
  const scope = useConversationScope()
  const reportPending = useContext(EditorSnapshotPendingContext)
  const active = useRef<AbortController | null>(null)
  const [path, setPath] = useState<string | null>(null)

  useLayoutEffect(() => {
    setPath(null)
    return () => {
      if (active.current) {
        active.current.abort()
        active.current = null
        reportPending?.(false)
      }
    }
  }, [resetToken, projectId, sessionId, scope, reportPending])

  function start(path: string) {
    if (active.current || scope.signal?.aborted) return
    const controller = new AbortController()
    active.current = controller
    setPath(path)
    reportPending?.(true)
    const signal = mergeAbortSignals(scope.signal, controller.signal)!
    return {
      signal,
      finish() {
        if (active.current !== controller) return
        controller.abort()
        active.current = null
        setPath(null)
        reportPending?.(false)
      },
    }
  }
  return { path, start }
}
