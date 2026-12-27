import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { MessageCircle } from 'lucide-react'
import { personalAssistantApi } from '../../api/personalAssistant'
import { Button } from '../../components/ui/button'
import { Dialog, DialogTrigger } from '../../components/ui/dialog'
import { useAppTranslation } from '../../i18n'

import { useAssistantDock } from './AssistantDock'

const Panel = lazy(() => import('./AssistantThreads'))

// Keep the modal behavior aligned with the panel's md layout breakpoint.
const desktopQuery = '(min-width: 48rem)'

function subscribeToDesktop(onChange: () => void) {
  const media = window.matchMedia?.(desktopQuery)
  media?.addEventListener('change', onChange)
  return () => media?.removeEventListener('change', onChange)
}

function isDesktop() {
  return window.matchMedia?.(desktopQuery).matches ?? false
}

export function AssistantLauncher() {
  const { t } = useAppTranslation()
  const desktop = useSyncExternalStore(subscribeToDesktop, isDesktop, () => false)
  const [open, setOpen] = useState(false)
  const [visited, setVisited] = useState(false)
  const launcher = useRef<HTMLButtonElement>(null)
  const seenReply = useRef<string | null | undefined>(undefined)
  const { host, unread, setUnread } = useAssistantDock()
  useEffect(() => {
    if (host) { setVisited(true); setOpen(false) }
  }, [host])
  const markSeen = useCallback((id: string | null) => {
    if (id !== null || seenReply.current === undefined) seenReply.current = id
    setUnread(false)
  }, [])

  // An answer to what was asked in the panel shows late by a tenth of the wait at most. Others can come from
  // elsewhere at any time, and are looked for now and then.
  const usedAt = useRef(-Infinity)
  useEffect(() => {
    if (open || host) return () => { usedAt.current = performance.now() }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let reading = false
    async function poll() {
      clearTimeout(timer)
      if (reading || document.visibilityState !== 'visible') return
      reading = true
      try {
        const { reply_id: id } = await personalAssistantApi.latestReply(controller.signal)
        if (controller.signal.aborted) return
        if (seenReply.current === undefined) seenReply.current = id
        setUnread(id !== null && id !== seenReply.current)
      } catch {
        // Ignore a transient failure and keep the last known status.
      } finally {
        reading = false
        if (!controller.signal.aborted) timer = setTimeout(poll, Math.min(30_000, Math.max(3000, (performance.now() - usedAt.current) / 10)))
      }
    }
    void poll()
    document.addEventListener('visibilitychange', poll)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [open, host, setUnread])

  return (
    <Dialog open={open && !host} modal={!desktop} onOpenChange={next => {
      if (next) setVisited(true)
      setOpen(next)
    }}>
      {!host && <DialogTrigger asChild>
        <Button ref={launcher} variant="secondary" size="icon" aria-label={t('personal_assistant.title')}
          aria-describedby={!open && unread ? 'personal-assistant-unread' : undefined}
          data-floating-launcher="personal" className="fixed bottom-[calc(5rem+var(--shell-tab-bar)+var(--app-safe-bottom))] right-5 z-40 size-12 max-md:size-[44px] rounded-full border shadow-lg md:bottom-5 md:right-[calc(4.75rem+var(--project-content-right-inset,0px))]">
          <MessageCircle className="size-5" />
          {!open && unread && <>
            <span aria-hidden="true" className="absolute right-0.5 top-0.5 size-2.5 rounded-full bg-destructive ring-2 ring-background" />
            <span id="personal-assistant-unread" className="sr-only">{t('personal_assistant.unread_reply')}</span>
          </>}
        </Button>
      </DialogTrigger>}
      {(visited || host) && <Suspense fallback={null}><Panel host={host} open={open || Boolean(host)} desktop={desktop} launcher={launcher} markSeen={markSeen} close={() => setOpen(false)} /></Suspense>}
    </Dialog>
  )
}
