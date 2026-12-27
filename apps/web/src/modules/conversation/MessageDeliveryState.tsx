import { useEffect, useState } from 'react'
import { AlertTriangle, Check, CircleHelp, Loader2 } from 'lucide-react'
import type { RunLiveInputResult } from '@rainver/protocol'
import { runsApi } from '../../api/client'
import type { Run } from '../../types/api'
import { useAppTranslation } from '../../i18n'
import { useConversationScope } from './ConversationScope'
import { runFailureText } from './runFailureText'

type LiveState = RunLiveInputResult['state']
type Arrival = 'sending' | 'with_results' | 'delivered' | 'failed' | 'unconfirmed'

/** Where the person's message stands, by what is shown of it: a Run read again without news leaves it as it was. */
export interface MessageDelivery {
  arrival?: Arrival
  /** The Run that took it before this page was opened, which knows how it went. */
  addedTo?: string
  /** Why it was not delivered. */
  code?: string | null
  detail?: string | null
}

/** Where a message added to running work stands. */
export function messageDelivery(state: LiveState): MessageDelivery {
  switch (state) {
    case 'injected': case 'delivered_with_results': return { arrival: 'delivered' }
    case 'deferred': return { arrival: 'with_results' }
    case 'not_injected': return { arrival: 'failed' }
    case 'unconfirmed': return { arrival: 'unconfirmed' }
    default: return { arrival: 'sending' }
  }
}

/** Where an ordinary message stands: with an Agent once a Run it started has begun. */
function runsArrival(runs: readonly Run[]): Arrival | undefined {
  if (!runs.length) return undefined
  if (runs.some(run => run.started_at || !['queued', 'failed', 'cancelled', 'orphaned'].includes(run.status))) return 'delivered'
  if (runs.some(run => run.status === 'queued')) return 'sending'
  return runs.some(run => run.status === 'failed' || run.status === 'orphaned') ? 'failed' : undefined
}

/** An ordinary message by the Runs it started; one that started none was added to the work of `runId`. */
export function runsDelivery(runs: readonly Run[], runId?: string): MessageDelivery {
  if (!runs.length) return { addedTo: runId }
  const arrival = runsArrival(runs)
  const failed = arrival === 'failed' ? runs.find(run => run.status === 'failed') : undefined
  const code = failed?.error_json?.error_code
  return { arrival, ...(failed && { code: typeof code === 'string' ? code : null, detail: failed.error_message }) }
}

const ICONS = { sending: Loader2, with_results: Loader2, delivered: Check, failed: AlertTriangle, unconfirmed: CircleHelp }
const READ_MS = 3000

/** Under the person's own message: on its way, arrived, or not — and then why. */
export function MessageDeliveryState({ messageId, delivery }: {
  messageId: string
  delivery: MessageDelivery
}) {
  const { t } = useAppTranslation()
  const scope = useConversationScope()
  const { addedTo } = delivery
  const [read, setRead] = useState<Arrival>()
  useEffect(() => {
    setRead(undefined)
    if (!addedTo) return
    let timer: ReturnType<typeof setTimeout> | undefined, stopped = false
    const check = async () => {
      const state = await runsApi.liveInputOutcome(addedTo, messageId, scope).catch(() => null)
      if (stopped || !state) return
      const { arrival } = messageDelivery(state)
      setRead(arrival)
      if (arrival === 'sending' || arrival === 'with_results') timer = setTimeout(() => void check(), READ_MS)
    }
    void check()
    return () => { stopped = true; clearTimeout(timer) }
  }, [addedTo, messageId, scope])
  const arrival = delivery.arrival ?? read
  if (!arrival) return null
  const Icon = ICONS[arrival]
  const reason = arrival === 'failed' && delivery.code !== undefined ? runFailureText(t, delivery.code, delivery.detail) : ''
  return (
    <p data-testid={`delivery-${messageId}`} data-arrival={arrival} role="status"
      className={`mt-1 flex items-start justify-end gap-1 text-[11px] ${arrival === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>
      <Icon aria-hidden className={`mt-0.5 size-3 shrink-0 ${Icon === Loader2 ? 'animate-spin motion-reduce:animate-none' : ''}`} />
      <span className="min-w-0 break-words">{t(`conversation_ui.delivery.${arrival}`)}{reason && ` · ${reason}`}</span>
    </p>
  )
}
