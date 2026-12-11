import {AgentExecutionPicker,type AgentExecutionSelection} from '../../components/agents/AgentExecutionPicker'
import {useSpace} from '../../contexts/SpaceContext'
import {StatusBadge} from '../../components/ui/badge'
import {useEffect,useRef,useState} from 'react'
import type {SourceMaterialProcessingState} from '@rainver/protocol'
import {ApiRequestError} from '../../api/transport'
import {sourcesApi,proposalsApi} from '../../api/client'
import {useAppTranslation} from '../../i18n'
import {useMountedSession} from '../../hooks/useMountedSession'
import {cn,errMsg} from '../../lib/utils'
import {SpaceLink} from '../../core/spaceNav'
import {spacePath} from '../../core/navigation'
import {Button} from '../../components/ui/button'
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription,DialogFooter} from '../../components/ui/dialog'
const reasonKey:Record<string,string>={source_material_not_read:'agentContentReason_not_read',source_material_unavailable:'agentContentReason_unavailable',source_material_unsupported:'agentContentReason_unsupported',source_material_access_denied:'agentContentReason_access_denied',source_material_permission_denied:'agentContentReason_access_denied',source_material_failed:'materialRunFailed',source_material_access_changed:'materialAccessChanged',source_material_context_refused:'materialAccessChanged',source_material_deadline_exceeded:'materialDeadline',source_material_submission_missing:'materialMissingSubmission',source_material_run_failed:'materialRunFailed'}
const active=new Set(['queued','running','waiting_for_review','waiting_for_dependency','cancelling'])
/** Existing Run/Source operation is the only progress state. Remount/reload
 * resumes observation; no browser job runner or second local queue. */
export function MaterialProcessingPanel({itemId,spaceId,hasContent,onReady,onPrepareStart,className}:{itemId:string;spaceId?:string;hasContent:boolean;onReady:()=>Promise<void>;onPrepareStart?:()=>void;className?:string}){
 const {t}=useAppTranslation();const {userId}=useSpace();const [execution,setExecution]=useState<AgentExecutionSelection>({agent_id:'',runtime_profile_id:''});const [executionOpen,setExecutionOpen]=useState(false);const partialSelection=!!execution.agent_id!==!!execution.runtime_profile_id;const [state,setState]=useState<SourceMaterialProcessingState>({status:'idle'});const [busy,setBusy]=useState(false);const [error,setError]=useState<string|null>(null);const [revision,setRevision]=useState(0);const [confirmAgain,setConfirmAgain]=useState(false);const generation=useRef(0);const ready=useRef(onReady);ready.current=onReady;
 const [consent, setConsent] = useState<{ version: number; sourceId: string | undefined; sourceName: string; allowed: boolean } | null>(null)
 const accessDenials = useRef(0)
 const review = consent?.version === accessDenials.current
 const [pollError, setPollError] = useState<string | null>(null)
 const inSession = useMountedSession()
 const scope = JSON.stringify([userId, spaceId, itemId])
 const scopeRef = useRef(scope)
 scopeRef.current = scope
 useEffect(() => {
  const token = ++generation.current
  const current = () => inSession() && scopeRef.current === scope && token === generation.current
  let timer: ReturnType<typeof setTimeout> | undefined
  setPollError(null)

  function retry(error: unknown, action: () => Promise<void>) {
   if (!current()) return
   setPollError(errMsg(error))
   if (error instanceof ApiRequestError && (error.status === 403 || error.status === 404)) {
    accessDenials.current++
    setConsent(null)
   }
   if (!(error instanceof ApiRequestError) || error.status >= 500 || error.status === 429) {
    timer = setTimeout(action, 2400)
   }
  }

  async function refreshReader() {
   if (!current()) return
   try {
    await ready.current()
    if (current()) setPollError(null)
   } catch (error) {
    retry(error, refreshReader)
   }
  }

  async function poll() {
   if (!current()) return
   let next: SourceMaterialProcessingState
   try {
    next = await sourcesApi.materialProcessing(itemId, { spaceId })
   } catch (error) {
    retry(error, poll)
    return
   }
   if (!current()) return
   setPollError(null)
   setState(next)
   if (next.status === 'succeeded') {
    await refreshReader()
   } else if (active.has(next.status)) {
    timer = setTimeout(poll, 1200)
   }
  }

  void poll()
  return () => {
   generation.current++
   clearTimeout(timer)
  }
 }, [spaceId, itemId, revision, inSession, scope])

 async function start(allowStorage = false) {
  if (!inSession() || (allowStorage && (!consent?.sourceId || consent.version !== accessDenials.current))) return
  const token = generation.current
  const denial = accessDenials.current
  const current = () => inSession() && scopeRef.current === scope && token === generation.current
  const mayContinue = () => current() && denial === accessDenials.current
  onPrepareStart?.()
  setBusy(true)
  setError(null)
  try {
   if (allowStorage && consent?.sourceId) {
    const proposal = await sourcesApi.requestMaterialStorage(itemId, consent.sourceId, {spaceId})
    if (!mayContinue()) return
    if (proposal.source_id !== consent.sourceId) throw new Error(t('reading.materialAccessChanged'))
    if (proposal.proposal_id) await proposalsApi.accept(proposal.proposal_id, {spaceId})
   }
   if (!mayContinue()) return
   const next = await sourcesApi.prepareMaterial(itemId, {...(execution.agent_id ? execution : {}), investigation: true}, {spaceId})
   if (!current()) return
   setState(next)
   if (mayContinue()) setPollError(null)
   setConsent(next.status === 'needs_consent' && mayContinue()
    ? { version: denial, sourceId: next.source_id, sourceName: next.source_name ?? '', allowed: next.can_request_consent === true }
    : null)
   if (active.has(next.status)) setRevision(n => n + 1)
  } catch (error) {
   if (current()) {
    setError(error instanceof ApiRequestError && error.code === 'source_material_source_changed'
      ? t('reading.materialSourceChanged') : errMsg(error))
    setConsent(null)
   }
  } finally {
   if (current()) setBusy(false)
  }
 }

 async function cancel() {
  if (!inSession()) return
  const token = generation.current
  const current = () => inSession() && scopeRef.current === scope && token === generation.current
  setBusy(true)
  try {
   const next = await sourcesApi.cancelMaterialProcessing(itemId, {spaceId})
   if (current()) { setState(next); setRevision(n => n + 1) }
  } catch (error) {
   if (current()) setError(errMsg(error))
  } finally {
   if (current()) setBusy(false)
  }
 }

 // With text shown and nothing running, failed or waiting on consent, "read again" is a quiet
 // line, not a card: the reading text, not the management action, leads the first screen.
 const quiet=hasContent&&!active.has(state.status)&&state.status!=='failed'&&!error&&!pollError&&!review
 return <div className={cn(quiet?"flex flex-wrap items-center gap-2 text-sm":"space-y-3 rounded-lg border border-border bg-card p-3 text-sm",className)}>
  <div className="flex flex-wrap items-center gap-2"><Button size="sm" variant={quiet?'ghost':'default'} disabled={state.can_prepare===false||busy||active.has(state.status)||partialSelection} onClick={()=>{if(hasContent)setConfirmAgain(true);else void start()}}>{t(hasContent?'reading.prepareAgain':'reading.prepareMaterial')}</Button>
   <Button size="sm" variant="ghost" disabled={state.can_prepare===false||busy||active.has(state.status)} onClick={()=>setExecutionOpen(true)}>{t('reading.executionSettings')}</Button>
   {execution.agent_id&&<span className="text-xs text-muted-foreground">{t('reading.executionSelected')}</span>}
   {active.has(state.status)&&<><span role="status" aria-live="polite"><StatusBadge status={state.status} label={t('reading.materialState_'+state.status,{defaultValue:state.status})}/></span><Button size="sm" variant="ghost" disabled={busy} onClick={()=>void cancel()}>{t('reading.cancelMaterial')}</Button></>}
   {state.run_id&&<Button size="sm" variant="outline" asChild><SpaceLink to={spacePath(spaceId, '/runs/'+state.run_id)}>{t('reading.materialRun')}</SpaceLink></Button>}
  </div>
  {state.execution&&<p className="text-xs text-muted-foreground">{state.execution.agent_name} · {state.execution.profile_name} · {state.execution.runtime_key}</p>}
  {state.status==='failed'&&<p role="alert" className="text-destructive">{t('reading.materialFailed')} {state.error&&reasonKey[state.error]?t('reading.'+reasonKey[state.error]):state.reason}</p>}
  {state.status==='cancelled'&&<p role="status" aria-live="polite" className="text-muted-foreground">{t('reading.materialCancelled')}</p>}
  {state.status==='read_only'&&<p>{t('reading.materialReadOnly')}</p>}
  {state.status==='succeeded'&&<p role="status" aria-live="polite" className="text-muted-foreground">{t('reading.materialReady')}</p>}
  {(error ?? pollError)&&<p role="alert" className="text-destructive">{error ?? pollError}</p>}
  <Dialog open={executionOpen} onOpenChange={setExecutionOpen}><DialogContent className="max-h-[85dvh] max-w-[calc(100vw-2rem)] overflow-y-auto sm:max-w-lg"><DialogHeader><DialogTitle>{t('reading.executionSettings')}</DialogTitle><DialogDescription>{t('reading.executionSettingsHint')}</DialogDescription></DialogHeader>
   {spaceId&&userId&&<AgentExecutionPicker title={t('reading.executionSettings')} spaceId={spaceId} userId={userId} value={execution} onChange={next=>setExecution(previous=>next.agent_id!==previous.agent_id||next.runtime_profile_id!==previous.runtime_profile_id?{agent_id:next.agent_id,runtime_profile_id:next.runtime_profile_id}:next)} disabled={busy||active.has(state.status)}/>}
   <DialogFooter><Button size="sm" variant="ghost" onClick={()=>setExecution({agent_id:'',runtime_profile_id:''})}>{t('reading.inheritExecution')}</Button><Button size="sm" disabled={partialSelection} onClick={()=>setExecutionOpen(false)}>{t('reading.executionDone')}</Button></DialogFooter></DialogContent>
  </Dialog>
  {/* Re-reading replaces what is shown with a new version of this one item: say what that means for its annotations before it starts. */}
  <Dialog open={confirmAgain} onOpenChange={setConfirmAgain}><DialogContent><DialogHeader><DialogTitle>{t('reading.prepareAgainTitle')}</DialogTitle><DialogDescription>{t('reading.prepareAgainImpact')}</DialogDescription></DialogHeader><DialogFooter><Button variant="ghost" onClick={()=>setConfirmAgain(false)}>{t('reading.prepareAgainKeep')}</Button><Button disabled={busy} onClick={()=>{setConfirmAgain(false);void start()}}>{t('reading.prepareAgainConfirm')}</Button></DialogFooter></DialogContent></Dialog>
  <Dialog open={review} onOpenChange={open=>{if(!open)setConsent(null)}}><DialogContent><DialogHeader><DialogTitle>{t('reading.materialConsentTitle')}</DialogTitle><DialogDescription>{t('reading.materialConsentDescription',{source:consent?.sourceName??''})}</DialogDescription></DialogHeader><DialogFooter><Button variant="ghost" onClick={()=>setConsent(null)}>{t('reading.materialNotNow')}</Button><Button disabled={busy||!consent?.allowed||!consent.sourceId} onClick={()=>void start(true)}>{t('reading.materialConsentConfirm')}</Button></DialogFooter></DialogContent></Dialog>
 </div>
}
