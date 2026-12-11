import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { GmailConnectorSection } from './GmailConnectorSection'
import { BrowserConnectorCard } from './BrowserConnectorCard'
import { WechatResult } from './WechatResult'
import { QRCodeCanvas } from 'qrcode.react'
import type { WechatBindingChallenge, WechatConnectorStatus } from '@rainver/protocol'
import { wechatConnectorApi } from '../../api/notifications'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'

export default function ConnectorsPage() {
  const [params] = useSearchParams()
  const result = params.get('wechatResult')
  if (result !== null) return <WechatResult key={result} id={result} />
  return (
    <main className="mx-auto max-w-2xl space-y-5 p-4 md:p-6">
      <WechatSettings />
      <BrowserConnectorCard />
      <GmailConnectorSection />
    </main>
  )
}

function WechatSettings() {
  const { t } = useAppTranslation()
  const [status, setStatus] = useState<WechatConnectorStatus>()
  const [challenge, setChallenge] = useState<WechatBindingChallenge>()
  const [scanned, setScanned] = useState(false)
  const [needsPin, setNeedsPin] = useState(false)
  const [pin, setPin] = useState('')
  const [submittedPin, setSubmittedPin] = useState<string>()
  const [action, setAction] = useState<'start' | 'refresh' | 'disconnect' | 'cancel' | 'state'>()
  const busy = action !== undefined
  const [pollPaused, setPollPaused] = useState(false)
  const [pinRejected, setPinRejected] = useState(false)
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState<'expired' | 'already_bound' | 'awaiting_message'>()

  useEffect(() => {
    const controller = new AbortController()
    void wechatConnectorApi.state(controller.signal).then(
      state => { if (!controller.signal.aborted) setStatus(state.status) },
      failure => { if (!controller.signal.aborted) setError(errMsg(failure)) },
    )
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!challenge || (needsPin && !submittedPin) || busy || pollPaused) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function poll(current: WechatBindingChallenge, code?: string) {
      try {
        const next = await wechatConnectorApi.poll(current.id, controller.signal, code)
        if (controller.signal.aborted) return
        if (next.status === 'waiting' || next.status === 'scanned') {
          if (next.status === 'scanned') setScanned(true)
          setPinRejected(false)
          setNeedsPin(false)
          setSubmittedPin(undefined)
          if (!code) timer = setTimeout(() => { void poll(current) }, 1000)
        } else if (next.status === 'pin_required') {
          setPinRejected(Boolean(code))
          setPin('')
          setSubmittedPin(undefined)
          setNeedsPin(true)
        } else {
          setChallenge(undefined)
          setFeedback(next.status)
          if (next.status === 'awaiting_message') setStatus(next.status)
        }
      } catch {
        if (!controller.signal.aborted) {
          setPollPaused(true)
          setError(t('notifications.pollFailed'))
        }
      }
    }
    void poll(challenge, submittedPin)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [challenge, needsPin, submittedPin, busy, pollPaused, t])

  async function run(action: 'start' | 'refresh' | 'disconnect' | 'cancel' | 'state') {
    setAction(action)
    setError('')
    setFeedback(undefined)
    try {
      if (action === 'start') {
        setPollPaused(false)
        setPinRejected(false)
        setScanned(false)
        setNeedsPin(false)
        setPin('')
        setSubmittedPin(undefined)
        setChallenge(await wechatConnectorApi.start())
      } else {
        const state = action === 'cancel' && challenge
          ? await wechatConnectorApi.cancel(challenge.id)
          : await wechatConnectorApi[action === 'cancel' ? 'state' : action]()
        setStatus(state.status)
        if (action !== 'refresh') setChallenge(undefined)
        if (action === 'refresh' && state.status === 'awaiting_message') setFeedback(state.status)
      }
    } catch (failure) {
      setError(errMsg(failure))
    } finally {
      setAction(undefined)
    }
  }

  return (
    <Card className="space-y-4 p-4">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold">{t('notifications.wechat')}</h1>
        <p className="text-sm text-muted-foreground">{t('notifications.connectorDescription')}</p>
      </div>
      {!challenge && (status || !error) && <p className="text-sm" role="status">{t(`notifications.${status ?? 'loading'}`)}</p>}
      {!status && error && <Button variant="outline" disabled={busy} onClick={() => void run('state')}>{t('notifications.retry')}</Button>}
      {status === 'disconnected' && !challenge && <Button disabled={busy} onClick={() => void run('start')}>{t('notifications.start')}</Button>}
      {challenge && (
        <div className="space-y-3">
          <QRCodeCanvas value={challenge.qr_content} size={192} marginSize={4} title={t('notifications.scan')} className="max-w-full rounded" />
          {!needsPin && <p className="text-sm" role="status">{t(scanned ? 'notifications.scanned' : 'notifications.scan')}</p>}
          <p className="text-sm text-muted-foreground">{t('notifications.scanBrandHelp')}</p>
          {needsPin && !pollPaused && <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); setSubmittedPin(pin) }}>
            <div className="space-y-1">
              <Label htmlFor="wechat-verification">{t('notifications.pin')}</Label>
              <Input id="wechat-verification" inputMode="numeric" autoComplete="off" maxLength={8} value={pin} onChange={event => setPin(event.target.value)} />
            </div>
            <Button disabled={busy || Boolean(submittedPin) || !/^\d{4,8}$/.test(pin)}>{t('notifications.verify')}</Button>
          </form>}
          {pinRejected && !pollPaused && <p role="alert" className="text-sm text-destructive">{t('notifications.pinRejected')}</p>}
          {pollPaused && <Button variant="outline" disabled={busy} onClick={() => {
            setError('')
            setPollPaused(false)
          }}>{t('notifications.retry')}</Button>}
        </div>
      )}
      {(challenge || (status && status !== 'disconnected')) && (
        <div className="flex flex-wrap gap-2">
          {status && status !== 'disconnected' && <Button variant="outline" disabled={busy} onClick={() => void run('refresh')}>
            {t(action === 'refresh' ? 'notifications.checking' : 'notifications.refresh')}
          </Button>}
          <Button variant="outline" disabled={busy} onClick={() => void run(challenge ? 'cancel' : 'disconnect')}>
            {t(challenge ? 'notifications.cancel' : 'notifications.disconnect')}
          </Button>
        </div>
      )}
      {status && status !== 'disconnected' && <p className="text-sm text-muted-foreground">{t('notifications.contextHelp')}</p>}
      {status === 'connected' && !challenge && <Button variant="outline" size="sm" asChild>
        <Link to="/settings#personal-assistant-model">{t('personal_assistant.model_settings')}</Link>
      </Button>}
      {feedback && <p role="status" className="text-sm">{t(`notifications.feedback.${feedback}`)}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </Card>
  )
}
