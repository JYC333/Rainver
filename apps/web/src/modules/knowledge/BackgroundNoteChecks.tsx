import { MY_NOTES_PAGE_SIZE, type MyNoteRow } from '@rainver/protocol'
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { mergeAbortSignals } from '../../lib/mergeAbortSignals'
import { lookupNoteAccessPage } from './noteAccess'

export type ReadAccess = () => Promise<MyNoteRow | null>
type Check = (signal: AbortSignal, read?: ReadAccess) => Promise<void>
type Editor = { source: string; id: string; check: Check; signal: AbortSignal }
const BackgroundEditors = createContext<((editor: Editor) => () => void) | null>(null)

// Start each editor's check before awaiting the shared response so it can
// snapshot its own draft and reject stale results independently.
async function checkPage(source: string, editors: Editor[], signal: AbortSignal) {
  let page: ReturnType<typeof lookupNoteAccessPage> | undefined
  await Promise.all(editors.map(editor => {
    const lifetime = mergeAbortSignals(signal, editor.signal)!
    return editor.check(lifetime, async () => {
      page ??= lookupNoteAccessPage(source, editors.map(item => item.id), signal)
      const rows = await page
      if (lifetime.aborted) throw new DOMException('Note check cancelled', 'AbortError')
      return rows.get(editor.id) ?? null
    })
  }))
}

// A slow page must not delay other sources. Keep each timer running when
// tabs switch, taking the current members at the start of each refresh.
function AccessPage({ source, editors }: { source: string; editors: Editor[] }) {
  const latest = useRef(editors)
  useLayoutEffect(() => { latest.current = editors }, [editors])
  const refresh = useCallback((signal: AbortSignal) => checkPage(source, latest.current, signal), [source])
  usePeriodicRefresh(refresh, 30_000)
  return null
}

export function BackgroundNoteChecks({ children }: { children: ReactNode }) {
  const [editors, setEditors] = useState<Editor[]>([])
  const register = useCallback((editor: Editor) => {
    setEditors(previous => [...previous, editor])
    return () => setEditors(previous => previous.filter(item => item !== editor))
  }, [])
  const groups = new Map<string, Editor[]>()
  for (const editor of editors) {
    const group = groups.get(editor.source) ?? []
    group.push(editor)
    groups.set(editor.source, group)
  }
  const pages: ReactNode[] = []
  for (const [source, group] of groups) {
    for (let i = 0; i < group.length; i += MY_NOTES_PAGE_SIZE) {
      pages.push(<AccessPage key={source + ':' + i} source={source} editors={group.slice(i, i + MY_NOTES_PAGE_SIZE)} />)
    }
  }
  return <BackgroundEditors.Provider value={register}>{children}{pages}</BackgroundEditors.Provider>
}

export function useNoteAccessRefresh(source: string | null, id: string, active: boolean, check: Check) {
  const register = useContext(BackgroundEditors)
  const checkAlone = useCallback((signal: AbortSignal) => check(signal), [check])
  usePeriodicRefresh(checkAlone, 30_000, Boolean(source) && (active || !register))
  useLayoutEffect(() => {
    if (!source || active || !register) return
    const controller = new AbortController()
    const unregister = register({ source, id, check, signal: controller.signal })
    return () => {
      controller.abort()
      unregister()
    }
  }, [register, source, id, active, check])
}
