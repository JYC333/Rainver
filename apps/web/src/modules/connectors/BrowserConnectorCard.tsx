import { useCallback, useEffect, useRef, useState } from 'react'
import type { BrowserConnectorState, BrowserPageCommand, BrowserPageOutput } from '@rainver/protocol'
import { browserConnectorApi } from '../../api/notifications'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'

export function BrowserConnectorCard() {
  const { t } = useAppTranslation()
  const [state, setState] = useState<BrowserConnectorState>()
  const [code, setCode] = useState<string>()
  const [copied, setCopied] = useState(false)
  const [inspection, setInspection] = useState<{ share: string; cursor?: string; output: BrowserPageOutput }>()
  const textRef = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [refreshError, setRefreshError] = useState('')
  const requestId = useRef(0)

  const refresh = useCallback(async (signal: AbortSignal) => {
    const id = ++requestId.current
    try {
      const current = await browserConnectorApi.state(signal)
      if (signal.aborted || id !== requestId.current) return
      setRefreshError('')
      setState(current)
      const share = current.share_id ?? current.tab_origin
      setInspection(previous => previous?.share === share ? previous : undefined)
      if (!current.pairing) setCode(undefined)
    } catch (failure) {
      if (!signal.aborted && id === requestId.current) setRefreshError(errMsg(failure))
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [refresh])
  usePeriodicRefresh(refresh, 2500, !busy)
  const origin = state?.tab_origin
  const share = state?.share_id ?? origin
  const result = inspection && inspection.share === share ? inspection.output : undefined
  useEffect(() => {
    if (inspection?.cursor && result?.status === 'page') textRef.current?.focus()
  }, [inspection, result])

  async function act(action: 'pair' | 'disconnect' | 'copy' | BrowserPageCommand) {
    requestId.current++
    setBusy(true)
    setError('')
    try {
      switch (action) {
        case 'pair': {
          const invite = await browserConnectorApi.pair()
          setCode(`${window.location.origin}/#${invite.token}`)
          setCopied(false)
          break
        }
        case 'disconnect':
          await browserConnectorApi.disconnect()
          setState({ paired: false, pairing: false, tab_origin: null })
          setCode(undefined)
          setInspection(undefined)
          break
        case 'copy':
          if (code) await navigator.clipboard.writeText(code)
          setCopied(true)
          break
        default:
          if (share) setInspection({ share, cursor: action.cursor, output: await browserConnectorApi.page(action, state?.share_id) })
      }
    } catch (failure) {
      setError(errMsg(failure))
    } finally {
      setBusy(false)
    }
  }

  const status = origin ? 'sharing' : state?.paired ? 'paired' : 'unpaired'
  return (
    <Card className="space-y-4 p-4">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">{t('notifications.browser.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('notifications.browser.description')}</p>
      </div>
      {state && <p role="status" className="break-all text-sm">{t(`notifications.browser.${status}`, { origin })}</p>}
      {state && <div className="flex flex-wrap gap-2">
        <Button variant={state.paired ? 'outline' : 'default'} disabled={busy} onClick={() => void act('pair')}>
          {t('notifications.browser.pair')}
        </Button>
        {(state.paired || state.pairing || code) && <Button variant="outline" disabled={busy} onClick={() => void act('disconnect')}>
          {t('notifications.disconnect')}
        </Button>}
      </div>}
      {code && <div className="space-y-2">
        <Label htmlFor="browser-pairing-code">{t('notifications.browser.code')}</Label>
        <div className="flex flex-wrap items-center gap-2">
          <Input id="browser-pairing-code" className="min-w-0 flex-1" value={code} readOnly onFocus={event => event.currentTarget.select()} />
          <Button variant="outline" disabled={busy} onClick={() => void act('copy')}>
            {t(copied ? 'notifications.browser.copied' : 'notifications.browser.copy')}
          </Button>
        </div>
        <p className="text-sm text-muted-foreground">{t('notifications.browser.codeHelp')}</p>
      </div>}
      {origin && <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => void act({ action: 'inspect' })}>{t('notifications.browser.inspect')}</Button>
        <Button variant="outline" disabled={busy} onClick={() => void act({ action: 'back' })}>{t('notifications.browser.back')}</Button>
      </div>}
      {origin && result?.status === 'page' && <div className="min-w-0 space-y-2 border-t border-border pt-3">
        <h3 className="break-words text-sm font-semibold">{result.page.title}</h3>
        <div ref={textRef} key={inspection?.cursor ?? 'first'} tabIndex={-1}
          className="max-h-80 overflow-y-auto whitespace-pre-wrap break-words text-sm">{result.page.text}</div>
        {result.page.next_cursor && <Button variant="outline" size="sm" disabled={busy}
          onClick={() => void act({ action: 'inspect', cursor: result.page.next_cursor })}>
          {t('notifications.browser.continue')}
        </Button>}
        {result.page.truncated && <p className="text-sm text-muted-foreground">{t('notifications.browser.limit')}</p>}
        {result.page.links.map(link => <Button key={link.number} variant="ghost" size="sm"
          className="h-auto w-full justify-start whitespace-normal break-all text-start"
          disabled={busy} onClick={() => void act({ action: 'follow_link', link: link.number })}>
          {link.number}. {link.label}
        </Button>)}
      </div>}
      {result && result.status !== 'page' && <p role="status" className="text-sm">{t(`notifications.browser.result.${result.status}`)}</p>}
      {(error || refreshError) && <p role="alert" className="text-sm text-destructive">{error || refreshError}</p>}
    </Card>
  )
}
