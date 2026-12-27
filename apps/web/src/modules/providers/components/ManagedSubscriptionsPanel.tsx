import { useEffect, useRef, useState } from 'react'
import { ExternalLink, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  providersApi,
  type ManagedSubscriptionLoginEvent,
  type ManagedSubscriptionType,
  type ModelProviderOut,
} from '../../../api/client'
import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import { Card, CardTitle } from '../../../components/ui/card'
import { Input } from '../../../components/ui/input'
import { errMsg } from '../../../lib/utils'
import { openSafeHttpUrl } from '../../../lib/safeHttpUrl'
import { SafeExternalLink } from '../../../components/SafeExternalLink'

const LABELS: Record<ManagedSubscriptionType, string> = {
  anthropic: 'Claude Pro / Max',
  openai_codex: 'OpenAI Codex (ChatGPT Plus / Pro)',
}

export default function ManagedSubscriptionsPanel({
  providers,
  isInstanceAdmin,
  onChanged,
  onDisconnected,
  onInterrupted,
}: {
  providers: ModelProviderOut[]
  isInstanceAdmin: boolean
  onChanged: (provider: ModelProviderOut) => void
  onDisconnected: (provider: ModelProviderOut) => void
  /** A sign-in ended without an answer. The account may have been saved, so the list is read again. */
  onInterrupted: () => void
}) {
  // `target` is the Provider being signed in again, or `new` for another account.
  const [connecting, setConnecting] = useState<{ type: ManagedSubscriptionType; target: string } | null>(null)
  const [events, setEvents] = useState<Partial<Record<ManagedSubscriptionType, ManagedSubscriptionLoginEvent>>>({})
  // The page to authorize on, kept for the whole attempt: the vendor flow asks for input right after
  // naming it, and a browser that blocked the automatic window has no other way there.
  const [authorization, setAuthorization] = useState<Extract<ManagedSubscriptionLoginEvent, { type: 'auth_url' | 'device_code' }> | null>(null)
  const [manualInput, setManualInput] = useState('')
  // The open login stream, closed when the panel goes away: the server keeps
  // the login session (and refuses a second one) for as long as it is open.
  const loginStream = useRef<AbortController | null>(null)
  useEffect(() => () => loginStream.current?.abort(), [])

  async function connect(type: ManagedSubscriptionType, connection: string) {
    const controller = new AbortController()
    loginStream.current?.abort()
    loginStream.current = controller
    let answered = false
    setConnecting({ type, target: connection })
    setAuthorization(null)
    setManualInput('')
    setEvents(previous => ({ ...previous, [type]: { type: 'progress', message: 'Starting secure login…' } }))
    try {
      for await (const event of providersApi.subscriptionLoginStream(type, controller.signal, connection)) {
        setEvents(previous => ({ ...previous, [type]: event }))
        if (event.type === 'connected' || event.type === 'error') answered = true
        if (event.type === 'auth_url' || event.type === 'device_code') setAuthorization(event)
        if (event.type === 'auth_url') openSafeHttpUrl(event.url)
        if (event.type === 'connected') {
          onChanged(event.provider)
          toast.success(`${event.provider.name} connected`)
        }
        if (event.type === 'error') toast.error(event.message)
      }
    } catch (error) {
      if (!controller.signal.aborted) toast.error(errMsg(error))
    } finally {
      if (loginStream.current === controller) loginStream.current = null
      setConnecting(null)
      setAuthorization(null)
      if (!answered) {
        setEvents(previous => ({ ...previous, [type]: { type: 'info', message: 'Sign-in ended before it finished.' } }))
        onInterrupted()
      }
    }
  }

  async function submit(type: ManagedSubscriptionType) {
    try {
      await providersApi.sendSubscriptionLoginInput(type, manualInput)
      setManualInput('')
    } catch (error) {
      toast.error(errMsg(error))
    }
  }

  async function refresh(provider: ModelProviderOut) {
    try {
      onChanged(await providersApi.refreshSubscriptionQuota(provider.id))
      toast.success('Subscription quota refreshed')
    } catch (error) {
      toast.error(errMsg(error))
    }
  }

  async function disconnect(provider: ModelProviderOut) {
    try {
      onDisconnected(await providersApi.disconnectSubscription(provider.id))
      setEvents(previous => ({
        ...previous,
        [provider.provider_type as ManagedSubscriptionType]: { type: 'info', message: `${provider.name} disconnected.` },
      }))
      toast.success('Subscription disconnected')
    } catch (error) {
      toast.error(errMsg(error))
    }
  }

  return (
    <Card>
      <div className="space-y-4">
        <div>
          <CardTitle>Managed subscriptions</CardTitle>
          <p className="mt-1 text-xs text-muted-foreground">
            Instance-admin OAuth for in-process managed calls. These credentials are separate from CLI login profiles.
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Each account keeps its own sign-in, models and quota. Work uses the account you chose for it and never moves to another account of the same service when that one runs out.
          </p>
        </div>
        {!isInstanceAdmin && (
          <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
            Connecting subscription capacity requires the configured instance admin.
          </p>
        )}
        {(['anthropic', 'openai_codex'] as const).map(type => {
          const accounts = providers
            .filter(candidate => candidate.subscription_type === type && candidate.manageable !== false)
            .sort((left, right) => left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id))
          const event = events[type]
          const active = connecting?.type === type
          const page = active ? authorization : null
          return (
            <div key={type} className="rounded-md border border-border p-3 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="text-sm font-medium">{LABELS[type]}</div>
                {accounts.length === 0 && <Badge variant="muted">Not connected</Badge>}
              </div>
              {accounts.length > 0 && (
                <ul className="space-y-2" aria-label={`${LABELS[type]} accounts`}>
                  {accounts.map(account => {
                    // A Provider switched off keeps its sign-in, but nothing can use it or read its quota.
                    const usable = account.enabled && account.grant_enabled !== false
                    const connected = Boolean(account.has_subscription) && usable
                    const signingIn = active && connecting.target === account.id
                    return (
                      <li key={account.id} className="space-y-2 border-t border-border pt-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="min-w-0 break-words text-sm">{account.name}</span>
                          <Badge variant={connected ? 'success' : 'muted'}>
                            {connected ? 'Connected' : account.has_subscription ? 'Disabled' : 'Not connected'}
                          </Badge>
                        </div>
                        {connected && (
                          <p className="text-xs text-muted-foreground">
                            5h: {account.subscription_quota?.session_pct ?? '—'}% · week: {account.subscription_quota?.week_pct ?? '—'}%
                            {account.subscription_quota?.error ? ` · ${account.subscription_quota.error}` : ''}
                          </p>
                        )}
                        {isInstanceAdmin && (
                          <div className="flex flex-wrap gap-2">
                            <Button size="sm" variant="outline" className="max-md:min-h-[44px]" onClick={() => connect(type, account.id)} disabled={connecting !== null} aria-label={`Reconnect ${account.name}`}>
                              {signingIn ? <Loader2 className="size-3.5 animate-spin" /> : 'Reconnect'}
                            </Button>
                            {connected && (
                              <Button size="sm" variant="outline" className="max-md:min-h-[44px]" onClick={() => refresh(account)} disabled={connecting !== null} aria-label={`Refresh quota for ${account.name}`}>Refresh quota</Button>
                            )}
                            {account.has_subscription && (
                              <Button size="sm" variant="outline" className="max-md:min-h-[44px]" onClick={() => disconnect(account)} disabled={connecting !== null} aria-label={`Disconnect ${account.name}`}>Disconnect</Button>
                            )}
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
              {active && (
                <p className="text-xs text-muted-foreground">
                  {connecting.target === 'new'
                    ? accounts.length > 0 && 'The sign-in page may already be on the account you use now. Switch accounts there before you authorize.'
                    : `Sign in to the account ${accounts.find(account => account.id === connecting.target)?.name ?? ''} already uses. Use Add account for a different one.`}
                </p>
              )}
              {page?.type === 'auth_url' && (
                <SafeExternalLink href={page.url} className="inline-flex items-center gap-1 text-xs text-primary underline">
                  Open authorization page <ExternalLink className="size-3" />
                </SafeExternalLink>
              )}
              {page?.type === 'device_code' && (
                <div className="text-xs">
                  Open <SafeExternalLink href={page.verificationUri} className="text-primary underline">{page.verificationUri}</SafeExternalLink>
                  {' '}and enter <span className="font-mono font-semibold">{page.userCode}</span>.
                </div>
              )}
              {active && event?.type === 'prompt' && (
                <div className="flex gap-2">
                  <Input value={manualInput} onChange={e => setManualInput(e.target.value)} placeholder={event.placeholder ?? 'Paste redirect URL or code'} />
                  <Button size="sm" className="max-md:min-h-[44px]" onClick={() => submit(type)} disabled={!manualInput.trim()}>Submit</Button>
                </div>
              )}
              {(event?.type === 'progress' || event?.type === 'info') && (
                <p className="text-xs text-muted-foreground">{event.message}</p>
              )}
              <div className={`flex flex-wrap gap-2 ${accounts.length > 0 ? 'border-t border-border pt-2' : ''}`}>
                {isInstanceAdmin && (
                  <Button size="sm" variant="outline" className="max-md:min-h-[44px]" onClick={() => connect(type, 'new')} disabled={connecting !== null}>
                    {active && connecting.target === 'new' ? <Loader2 className="size-3.5 animate-spin" /> : accounts.length ? 'Add account' : 'Connect'}
                  </Button>
                )}
                {active && <Button size="sm" variant="ghost" className="max-md:min-h-[44px]" onClick={() => loginStream.current?.abort()}>Cancel sign-in</Button>}
              </div>
            </div>
          )
        })}
      </div>
    </Card>
  )
}
