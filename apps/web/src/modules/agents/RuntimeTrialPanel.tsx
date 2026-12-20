import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import type { RuntimeTrial, RuntimeTrialCheck, RuntimeTrialReason, RuntimeTrialStage, RuntimeTrialTarget } from '@rainver/protocol'
import { agentsApi } from '../../api/client'
import type { RuntimeTrialSubject } from '../../api/agents'
import { commandOutcomeUnknown } from '../../api/operations'
import { ApiRequestError } from '../../api/transport'
import { Badge, type BadgeProps } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { useIsInstanceAdmin } from '../../contexts/AuthContext'
import { useSpace } from '../../contexts/SpaceContext'
import { SpaceLink } from '../../core/spaceNav'
import { spacePath } from '../../core/navigation'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import { sessionEpoch } from '../../lib/sessionResidue'
import { commandCenterHostPath } from '../command_center/hostLinks'
import { leaveRuntimeTrial, waitForTrial, type HeldTrial, type LeftTrial } from './leaveRuntimeTrial'

/** Model names are typed by hand: one check for the finished name, not one per key. */
const CHECK_DELAY_MS = 400
/** Failed requests that no change to the model service would mend. */
const NOT_THE_SERVICE: RuntimeTrialReason[] = ['used_tools', 'empty_reply', 'request_not_allowed']
const CHECK_STATUS: Record<'ok' | 'unknown' | 'failed', BadgeProps['variant']> = { ok: 'success', unknown: 'muted', failed: 'warning' }

/**
 * Checking a model source and trying it are two separate acts. The check reads
 * what is already known, whenever the draft changes. The trial sends a message
 * somebody may be charged for, so it names the source and who pays first and
 * runs only on a press. Its result stands for exactly the source it was run on.
 * A trial whose panel goes away is stopped, also when its start is answered
 * only afterwards, and the person is told whether it may still be charged.
 */
export default function RuntimeTrialPanel(props: RuntimeTrialPanelProps) {
  const { activeSpaceId } = useSpace()
  const spaceId = props.placement ? props.placement.spaceId : activeSpaceId
  // Another Space or Agent is another panel: nothing of a trial there is read, shown or stopped as if it were here.
  return <Panel key={`${spaceId}:${props.agentId ?? ''}`} {...props} inSpaceId={spaceId} />
}

type RuntimeTrialPanelProps = {
  disabled?: boolean
  /**
   * Null while the form does not yet name a Host, a copy and, for a service, its model. A draft on the
   * copy's own account names no model: one is picked here, for the trial only.
   */
  draft: RuntimeTrialTarget | null
} & (
  | { agentId: string; placement?: undefined }
  /** The Agent is still being created: where it would be placed. */
  | { agentId?: undefined; placement: { spaceId: string; projectId: string | null } }
)

function Panel({ agentId, placement, draft, disabled = false, inSpaceId }: RuntimeTrialPanelProps & { inSpaceId: string | null }) {
  const { t } = useAppTranslation()
  const ids = useId()
  const projectId = placement?.projectId ?? null
  const subject = useMemo<RuntimeTrialSubject>(() => agentId === undefined ? { spaceId: inSpaceId, projectId } : { spaceId: inSpaceId, agentId }, [agentId, inSpaceId, projectId])
  const [nativeModel, setNativeModel] = useState('')
  const [checked, setChecked] = useState<{ key: string; check: RuntimeTrialCheck } | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [round, setRound] = useState(0)
  const [result, setResult] = useState<{ key: string; trial: RuntimeTrial; check: RuntimeTrialCheck } | null>(null)
  const [starting, setStarting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const alive = useRef<AbortController | null>(null)
  const [holder] = useState(() => crypto.randomUUID())
  // The trial this panel started and has not seen end, as it was started.
  const held = useRef<HeldTrial | null>(null)

  const isNative = draft !== null && draft.model_provider_id === null
  const target: RuntimeTrialTarget | null = draft && {
    execution_host_id: draft.execution_host_id, runtime_key: draft.runtime_key, runtime_installation: draft.runtime_installation,
    model_provider_id: draft.model_provider_id, model: isNative ? nativeModel || null : draft.model,
  }
  const key = target ? JSON.stringify(target) : ''
  const copyKey = draft ? `${draft.execution_host_id}:${draft.runtime_key}:${draft.runtime_installation}` : ''
  // A model one copy listed says nothing about another's.
  useEffect(() => { setNativeModel('') }, [copyKey, isNative])

  const leftNotice = useRef<(left: LeftTrial) => void>(() => {})
  leftNotice.current = left => { if (left) toast[left === 'left_not_spent' ? 'info' : 'warning'](t(`runtime_trial.${left}`), { duration: 10_000 }) }
  useEffect(() => {
    const controller = new AbortController()
    alive.current = controller
    const leave = () => {
      const trial = held.current
      held.current = null
      if (trial) void leaveRuntimeTrial(trial).then(leftNotice.current)
    }
    // The tab itself is going: nobody is left to tell, but the request still gets out.
    const unload = () => {
      const trial = held.current
      if (trial && sessionEpoch() === trial.epoch) void agentsApi.stopRuntimeTrial(trial.subject, trial.id, { holder: trial.holder, keepalive: true }).catch(() => {})
    }
    window.addEventListener('pagehide', unload)
    return () => { window.removeEventListener('pagehide', unload); controller.abort(); leave() }
  }, [])

  useEffect(() => {
    if (!key) { setChecked(null); setCheckError(null); setChecking(false); return }
    const controller = new AbortController()
    setChecking(true)
    const timer = setTimeout(() => {
      agentsApi.checkRuntimeTrial(subject, JSON.parse(key) as RuntimeTrialTarget, { signal: controller.signal })
        .then(check => { setChecked({ key, check }); setCheckError(null) }, error => {
          if (!controller.signal.aborted) { setChecked(null); setCheckError(errMsg(error)) }
        })
        .finally(() => { if (!controller.signal.aborted) setChecking(false) })
    }, CHECK_DELAY_MS)
    return () => { clearTimeout(timer); controller.abort() }
  }, [subject, key, round])
  const recheck = useCallback(() => setRound(current => current + 1), [])
  // A service, key or sign-in is fixed in another tab; coming back reads it again.
  useEffect(() => {
    window.addEventListener('focus', recheck)
    return () => window.removeEventListener('focus', recheck)
  }, [recheck])

  const check = checked?.key === key ? checked.check : null
  // While a new choice is read, the last answer keeps its place, so a model list in use does not vanish; nothing can be sent on it.
  const last = checked?.check ?? null
  const trial = result?.trial ?? null
  const running = trial?.state === 'running'
  // A different draft is outdated at once; the same draft is once its facts are read to differ.
  const outdated = result !== null && !running && (result.key !== key || (check !== null && check.fingerprint !== result.trial.fingerprint))

  async function start() {
    if (!check || !target) return
    setStarting(true)
    setProblem(null)
    const signal = alive.current?.signal
    const epoch = sessionEpoch()
    let mine: HeldTrial | null = null
    try {
      const started = await agentsApi.startRuntimeTrial(subject, target, check.fingerprint, holder)
      mine = { subject, id: started.id, holder, epoch }
      // Left before the answer: it runs all the same, and only now can be stopped.
      if (signal?.aborted) { void leaveRuntimeTrial(mine).then(leftNotice.current); return }
      held.current = mine
      setStarting(false)
      setResult({ key, trial: started, check })
      const ended = await waitForTrial(subject, started.id, { signal, timeoutMs: 5 * 60_000, intervalMs: 1000, sessionChanged: t('runtime_trial.read_failed', { detail: '' }), timedOut: () => new Error(t('runtime_trial.reason.timed_out')) })
      if (held.current === mine) held.current = null
      setResult({ key, trial: ended, check })
      // It may have shown the source in a new light, such as a Host that went offline.
      recheck()
    } catch (error) {
      const code = error instanceof ApiRequestError ? error.code : undefined
      if (signal?.aborted) {
        // The start's own answer was lost after leaving, so there is no trial to name and stop.
        if (!mine && commandOutcomeUnknown(error) && sessionEpoch() === epoch) leftNotice.current('left_unknown')
        return
      }
      // The server no longer knows it (it was restarted): there is nothing to stop.
      if (mine && error instanceof ApiRequestError && error.status === 404) held.current = null
      if (code === 'runtime_trial_outdated' || code === 'runtime_trial_not_ready') { setProblem(t('runtime_trial.outdated_start')); recheck() }
      else if (code === 'runtime_trial_busy') setProblem(t('runtime_trial.busy'))
      else setProblem(t(mine ? 'runtime_trial.read_failed' : commandOutcomeUnknown(error) ? 'runtime_trial.start_unknown' : 'runtime_trial.start_failed', { detail: errMsg(error) }))
      setResult(current => current?.trial.state === 'running' ? null : current)
    } finally {
      if (!signal?.aborted) { setStarting(false); setStopping(false) }
    }
  }

  async function stop() {
    const trial = held.current
    if (!trial) return
    setStopping(true)
    // Its end is read by the poll above, whichever way it ends.
    await agentsApi.stopRuntimeTrial(trial.subject, trial.id).catch(error => { setStopping(false); setProblem(errMsg(error)) })
  }

  // A running trial can be stopped whatever became of the choice it was started on.
  const runningTrial = running && (
    <div className="flex flex-wrap items-center gap-2">
      <span role="status" className="flex items-center gap-2 text-sm"><Loader2 className="size-4 animate-spin" aria-hidden />{t(stopping ? 'runtime_trial.stopping' : 'runtime_trial.running')}</span>
      <Button type="button" size="sm" variant="outline" onClick={() => void stop()} disabled={stopping}>{t('runtime_trial.stop')}</Button>
    </div>
  )
  const problemText = problem && <p role="alert" className="break-words text-sm text-destructive [overflow-wrap:anywhere]">{problem}</p>

  if (!target) return <div className="space-y-2"><p className="text-xs text-muted-foreground">{t('runtime_trial.incomplete')}</p>{runningTrial}{runningTrial && problemText}</div>

  return (
    <div className="min-w-0 space-y-4 rounded-md border border-border p-3" data-runtime-trial="">
      <section aria-labelledby={`${ids}-check`} className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={`${ids}-check`} className="text-sm font-medium">{t('runtime_trial.check_title')}</h3>
          <Button type="button" size="sm" variant="ghost" onClick={recheck} disabled={checking}>
            {checking ? <><Loader2 className="size-3.5 animate-spin" aria-hidden />{t('runtime_trial.checking')}</> : t('runtime_trial.recheck')}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">{t('runtime_trial.check_note')}</p>
        {checkError && <p role="alert" className="break-words text-sm text-destructive [overflow-wrap:anywhere]">{t('runtime_trial.check_failed', { detail: checkError })}</p>}
        {last && (
          <ul className={check ? 'space-y-1.5' : 'space-y-1.5 opacity-60'} aria-busy={checking}>
            {last.items.map(item => (
              <li key={`${item.stage}:${item.reason ?? ''}`} className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
                <span className="font-medium">{t(`runtime_trial.stage_${item.stage}`)}</span>
                <Badge variant={CHECK_STATUS[item.status]}>{t(`runtime_trial.status_${item.status}`)}</Badge>
                {item.reason && <span className="min-w-0 break-words text-muted-foreground">{t(`runtime_trial.reason.${item.reason}`)}</span>}
                {item.reason && <FixLink stage={item.stage} reason={item.reason} check={last} spaceId={placement?.spaceId} />}
              </li>
            ))}
          </ul>
        )}
      </section>

      {last && (
        <section aria-labelledby={`${ids}-trial`} className="space-y-2 border-t border-border pt-3">
          <h3 id={`${ids}-trial`} className="text-sm font-medium">{t('runtime_trial.trial_title')}</h3>
          <p className="text-xs text-muted-foreground">{t('runtime_trial.trial_note')}</p>
          {isNative && last.native_models.length > 0 && (
            <div className="max-w-md space-y-1">
              <p className="text-xs font-medium text-muted-foreground">{t('runtime_trial.model_label')}</p>
              <Select
                ariaLabel={t('runtime_trial.model_label')}
                value={nativeModel}
                onChange={setNativeModel}
                disabled={running || starting || disabled}
                options={[{ value: '', label: t('runtime_trial.model_default') }, ...last.native_models.map(model => ({ value: model.value, label: model.name }))]}
              />
              <p className="text-xs text-muted-foreground">{t('runtime_trial.model_hint')}</p>
            </div>
          )}
          <div className="min-w-0 space-y-1 rounded-md bg-muted px-3 py-2 text-sm">
            {check ? <>
              <p className="break-words [overflow-wrap:anywhere]">{sourceText(t, check)}</p>
              <p className="break-words text-muted-foreground [overflow-wrap:anywhere]">{costText(t, check)}</p>
            </> : <p className="text-muted-foreground">{t('runtime_trial.checking')}</p>}
          </div>
          {check && !check.ready && <p className="text-xs text-muted-foreground">{t('runtime_trial.fix_first')}</p>}
          {runningTrial || <Button type="button" size="sm" variant="outline" onClick={() => void start()} disabled={disabled || starting || checking || !check?.ready}>
            {starting && <Loader2 className="size-3.5 animate-spin" aria-hidden />}{t(result ? 'runtime_trial.start_again' : 'runtime_trial.start')}
          </Button>}
          {problemText}
        </section>
      )}
      {!last && runningTrial}
      {result && !running && <TrialResult trial={result.trial} check={result.check} outdated={outdated} spaceId={placement?.spaceId} />}
    </div>
  )
}

function TrialResult({ trial, check, outdated, spaceId }: { trial: RuntimeTrial; check: RuntimeTrialCheck; outdated: boolean; spaceId?: string }) {
  const { t } = useAppTranslation()
  const variant = outdated ? 'muted' : trial.state === 'passed' ? 'success' : trial.state === 'failed' ? 'destructive' : trial.state === 'unverified' ? 'warning' : 'muted'
  return (
    <div role="status" className="min-w-0 space-y-1 border-t border-border pt-3 text-sm">
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant={variant}>{t(outdated ? 'runtime_trial.outdated' : `runtime_trial.${trial.state}`)}</Badge>
        {!outdated && trial.stage && <span className="font-medium">{t(`runtime_trial.stage_${trial.stage}`)}</span>}
      </p>
      {outdated ? <p className="text-muted-foreground">{t('runtime_trial.outdated_note')}</p> : <>
        {trial.state === 'passed' && <p className="break-words [overflow-wrap:anywhere]">{t('runtime_trial.passed_note', { model: trial.answered_model, reply: trial.reply })}</p>}
        {trial.state === 'unverified' && <p className="break-words [overflow-wrap:anywhere]">{t('runtime_trial.unverified_note', { reply: trial.reply })}</p>}
        {trial.state === 'cancelled' && <p>{t('runtime_trial.cancelled_note')}</p>}
        {trial.stage && trial.reason && <p className="break-words">{t(`runtime_trial.reason.${trial.reason}`)}{' '}<FixLink stage={trial.stage} reason={trial.reason} check={check} spaceId={spaceId} /></p>}
        {(trial.state === 'failed' || trial.state === 'unverified') && trial.answered_model && <p className="break-words [overflow-wrap:anywhere]">{t('runtime_trial.answered_by', { model: trial.answered_model })}</p>}
        {trial.detail && <p className="break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">{t('runtime_trial.detail', { detail: trial.detail })}</p>}
        {trial.state !== 'passed' && <p className="text-xs text-muted-foreground">{t(trial.may_have_spent ? 'runtime_trial.may_have_spent' : 'runtime_trial.not_spent')}</p>}
      </>}
    </div>
  )
}

/**
 * The settings that can fix it, in a new tab so this unsaved form stays. Where
 * this viewer could not change them, the person who can is named instead: the
 * built-in Host is the instance administrator's, sending to outside services a
 * Space owner's or admin's.
 */
function FixLink({ stage, reason, check, spaceId }: { stage: RuntimeTrialStage; reason: RuntimeTrialReason; check: RuntimeTrialCheck; spaceId?: string }) {
  const { t } = useAppTranslation()
  const isInstanceAdmin = useIsInstanceAdmin()
  const { spaces, activeSpaceId } = useSpace()
  const { host_id: hostId, host_kind: hostKind } = check.source
  const bound = check.cost === 'service_key' || check.cost === 'local_service'
  const link = reason === 'egress_disabled' ? { to: '/retrieval-settings', label: 'open_egress' }
    : reason === 'proxy_unreachable' ? { to: commandCenterHostPath(hostId, 'connection'), label: 'open_host' }
      : stage === 'host' || (stage === 'authorization' && !bound) ? { to: commandCenterHostPath(hostId, 'runtime'), label: 'open_host' }
        : (stage === 'authorization' || (stage === 'request' && bound && !NOT_THE_SERVICE.includes(reason))) ? { to: '/providers', label: 'open_services' }
          : null
  const role = spaces.find(space => space.id === (spaceId ?? activeSpaceId))?.role
  const ask = link?.label === 'open_host' && hostKind === 'server' && !isInstanceAdmin ? 'ask_instance_admin'
    : link?.label === 'open_egress' && role !== 'owner' && role !== 'admin' ? 'ask_space_admin' : null
  if (ask) return <span className="text-muted-foreground">{t(`runtime_trial.${ask}`)}</span>
  if (!link) return stage === 'model' && reason !== 'model_unconfirmed' ? <span className="text-muted-foreground">{t('runtime_trial.pick_model')}</span> : null
  const label = t(`runtime_trial.${link.label}`)
  return <SpaceLink to={spacePath(spaceId, link.to)} target="_blank" rel="noreferrer" className="underline" aria-label={`${label} (${t('runtime_trial.new_tab')})`}>{label}</SpaceLink>
}

type Translate = (key: string, values?: Record<string, unknown>) => string

function sourceText(t: Translate, { source }: RuntimeTrialCheck): string {
  const values = { host: source.host_name, runtime: source.runtime_name, version: source.runtime_version ?? '', service: source.service_name, model: source.model ?? t('runtime_trial.model_default') }
  return t(source.service_name ? 'runtime_trial.source_service' : 'runtime_trial.source_native', values).replace(/ {2,}/g, ' ')
}

function costText(t: Translate, { cost, source }: RuntimeTrialCheck): string {
  return t(cost === 'service_key' && source.service_owned === false ? 'runtime_trial.cost_service_key_other' : `runtime_trial.cost_${cost}`,
    { host: source.host_name, runtime: source.runtime_name, service: source.service_name ?? '' })
}
