import type { MyNotesPlace } from '@rainver/protocol'
import { useCallback, useEffect, useState } from 'react'
import { noteMetadataApi } from '../../api/noteMetadata'
import { notesApi } from '../../api/client'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { useLocalDay } from '../../lib/useLocalDay'

const MOST = 99
const counted = (count: number, more: boolean) => count ? count + (more ? '+' : '') : undefined

/** What waits in the to-dos and the inbox, for the navigation. Nothing is said while it is not known. */
export function useNoteCounts(enabled: boolean, inbox: string | undefined, space: string | undefined, revision: number, within?: MyNotesPlace) {
  const today = useLocalDay()
  const [counts, setCounts] = useState<{ todos?: string; inbox?: string }>({})
  const load = useCallback(async (signal?: AbortSignal) => {
    const [todos, filed] = await Promise.allSettled([
      noteMetadataApi.todos(space, { today, status: 'open', due: 'all', within }, 0, signal, MOST),
      inbox ? notesApi.mine(new URLSearchParams({ folder: inbox }), signal) : undefined,
    ])
    if (signal?.aborted) return
    setCounts({
      todos: todos.status === 'fulfilled' ? counted(todos.value.items.length, todos.value.next_offset !== null) : undefined,
      inbox: filed.status === 'fulfilled' && filed.value ? counted(filed.value.items.length, filed.value.has_more) : undefined,
    })
  }, [inbox, space, today, within])
  useEffect(() => {
    if (!enabled) { setCounts({}); return }
    const controller = new AbortController()
    const reload = () => void load(controller.signal)
    reload()
    const stop = subscribeNoteChanged(reload)
    return () => { stop(); controller.abort() }
  }, [enabled, load, revision])
  usePeriodicRefresh(load, 60_000, enabled)
  return counts
}
