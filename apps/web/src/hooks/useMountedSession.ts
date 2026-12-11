import { useCallback, useLayoutEffect, useRef } from 'react'
import { sessionEpoch } from '../lib/sessionResidue'

/** Scope async continuations to this view and the account that opened it. */
export function useMountedSession() {
  const epoch = useRef(sessionEpoch())
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  return useCallback(() => mounted.current && epoch.current === sessionEpoch(), [])
}
