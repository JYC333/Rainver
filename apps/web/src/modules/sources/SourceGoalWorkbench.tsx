import {spacePath} from '../../core/navigation'
import {topicTitle} from './topics/topicTitle'
import {RefreshCw} from 'lucide-react'
import {useEffect,useMemo,useRef,useState} from 'react'
import {RuntimeSessionConfigSelectionSchema,SourceGoalSafeTextSchema,type SourceGoalDetail} from '@rainver/protocol'
import type {ChatActionPreview,RunTurn} from '../../types/api'
import {runsApi,sourceGoalsApi} from '../../api/client'
import {isConversationAccessRefusal} from '../../lib/conversationPageCache'
import {AgentExecutionPicker,type AgentExecutionSelection} from '../../components/agents/AgentExecutionPicker'
import {Button} from '../../components/ui/button'
import {SpaceLink} from '../../core/spaceNav'
import {useAppTranslation} from '../../i18n'
import {ActionPreviewCards} from '../conversation/ActionPreviewCard'
import {ConversationEntryView,ConversationView,type ConversationEntry} from '../conversation/ConversationView'
import {useConversationDraft} from '../conversation/useConversationDraft'
import {SourceGoalPreviewResult} from './SourceGoalPreviewResult'
import {pendingDispatchState,sourceGoalErrorKind} from './sourceGoalErrors'
import {isChannelTopic} from './topics/topicTitle'

const ACTIVE_RUN=['queued','running','waiting_for_review','waiting_for_dependency','cancelling']
/** The topic's plan with its Agent: adjustment conversation, plan details, an
 * optional trial sample and optional manual save. None of it is required to
 * follow; collection progress lives in the topic status, not in this chat. */
export function SourceGoalWorkbench({spaceId,userId,detail,canManage,busy,error,setError,act,reload}:{spaceId:string;userId:string|null;detail:SourceGoalDetail;canManage:boolean;busy:boolean;error:unknown;setError:(e:unknown)=>void;act:(action:()=>Promise<unknown>,about?:{messageKey:string})=>Promise<void>;reload:()=>Promise<void>}){
 const {t}=useAppTranslation();const text=(k:string)=>t(`sourceGoals.${k}`)
 const goal=detail.goal;const id=goal.id
 const requestKey=useRef<string>(crypto.randomUUID())
 const [turn,setTurn]=useState<RunTurn|null>(null)
 const [streamDisconnected,setStreamDisconnected]=useState(false)
 const [previewing,setPreviewing]=useState(false)
 const [searchPath,setSearchPath]=useState<'agent'|'api'>(()=>goal.compatibility_json?.search_path==='api'?'api':goal.compatibility_json?.search_path==='agent'?'agent':detail.versions[0]?.plan_json.sources.some(s=>s.implementation.kind==='agent_search')===false?'api':'agent')
 const [execution,setExecution]=useState<AgentExecutionSelection>({agent_id:'',runtime_profile_id:''})
 const [nativeAvailable,setNativeAvailable]=useState(false)
 const unbound=!goal.agent_id
 const chosenProfile=execution.runtime_profile_id||(typeof goal.runtime_profile_id==='string'?goal.runtime_profile_id:undefined)
 useEffect(()=>{setNativeAvailable(false);if(!chosenProfile)return;const c=new AbortController();void sourceGoalsApi.nativeAvailability(chosenProfile,{spaceId,signal:c.signal}).then(v=>{if(!c.signal.aborted)setNativeAvailable(v.supported)}).catch(()=>{});return()=>c.abort()},[chosenProfile,spaceId])
 const draftKey=`source-goal:${spaceId}:${id}:${goal.project_id??''}`
 const draft=useConversationDraft({flushOnUnmount:true,isTextPersistable:value=>SourceGoalSafeTextSchema.safeParse(value).success,destination:draftKey,initialValue:()=>'',textOf:x=>x,withText:(_x:string,v:string)=>v,sessionId:goal.session_id})
 // Keep the canonical stream until chat_completed, not merely Run success.
 const active=detail.agent_runs.find(r=>ACTIVE_RUN.includes(r.status)||(['succeeded','degraded'].includes(r.status)&&r.chat_completed===false))
 const messages = detail.messages ?? []
 let latestUser: (typeof messages)[number] | undefined
 let pendingDispatch: (typeof messages)[number] | undefined
 for (let i = messages.length - 1; i >= 0; i--) {
   const message = messages[i]
   if (message.role !== 'user') continue
   latestUser ??= message
   if (!message.run_id && message.metadata_json?.source_goal_dispatch_pending === true && message.metadata_json.source_goal_message_key) {
     pendingDispatch = message
     break
   }
 }
 // A refusal that resubmitting cannot change while it lasts, as the topic read reports it on the submitted message:
 // the message stays as it is and only the recovery copy is offered, never a resume that repeats it. The read decides,
 // so once a fresh read stops reporting it (the planning Run started or ended) the resume is offered again.
 const dispatchRefusal = pendingDispatchState(messages).refusal
 const dispatchBlocked = !!pendingDispatch && dispatchRefusal !== null
 async function resumeDispatch() {
   const metadata = pendingDispatch?.metadata_json
   const key = metadata?.source_goal_message_key
   if (!canManage || busy || active || dispatchBlocked || !pendingDispatch || typeof key !== 'string' || !key) return
   const searchPath = metadata?.source_goal_search_path
   const config = RuntimeSessionConfigSelectionSchema.array().safeParse(metadata?.source_goal_session_config)
   await act(() => sourceGoalsApi.message(id, pendingDispatch.content, key, { spaceId }, {
     ...(searchPath === 'agent' || searchPath === 'api' ? { search_path: searchPath } : {}),
     ...(config.success ? { session_config: config.data } : {}),
   }), { messageKey: key })
 }
 useEffect(() => {
   // The lasting refusal is derived from each read by the topic page; any other reported failure is shown once.
   if (latestUser && !latestUser.run_id && latestUser.metadata_json?.source_goal_dispatch_failed && dispatchRefusal === null) {
     setError({ code: latestUser.metadata_json.source_goal_dispatch_error ?? 'source_goal_dispatch_failed' })
   }
 }, [detail.messages, latestUser, dispatchRefusal])
 useEffect(()=>{if(!active)return;const c=new AbortController();setStreamDisconnected(false);void runsApi.streamTurn(active.id,{spaceId,signal:c.signal,onTurn:next=>{if(!c.signal.aborted)setTurn(next)}}).then(()=>reload()).catch(error=>{if(!c.signal.aborted){if(isConversationAccessRefusal(error))setTurn(null);setStreamDisconnected(true);void reload().catch(e=>{if(!c.signal.aborted)setError(e)})}});return()=>c.abort()},[active?.id,spaceId,reload])
 function submitMessage(content: string, key: string, signal?: AbortSignal) {
   return sourceGoalsApi.message(id, content, key, {spaceId, signal}, {
     ...(execution.agent_id && execution.runtime_profile_id ? execution : {}), search_path: searchPath,
   })
 }
 async function send(transcript?:string){const value=[draft.value.trim(),transcript].filter(Boolean).join('\n\n');if(pendingDispatch||!value||(unbound&&(!execution.agent_id||!execution.runtime_profile_id)))return;if(!SourceGoalSafeTextSchema.safeParse(value).success){setError({status:422,code:'source_goal_use_credential_channel'});return}if(searchPath==='agent'&&!nativeAvailable){setError({status:409,code:'source_goal_execution_setup_required'});return}
  const submission = draft.beginSubmission(draft.draftRef.current)
  const key = transcript ? crypto.randomUUID() : requestKey.current
  try {
    await act(async () => {
      await submitMessage(value, key)
      submission.accept()
      if (requestKey.current === key) requestKey.current = crypto.randomUUID()
    }, { messageKey: key })
  } finally {
    submission.finish()
  }
 }
 const version=detail.versions.find(v=>v.id===goal.current_version_id);const versionPreviews=detail.previews.filter(p=>p.version_id===version?.id);const latestPreview=versionPreviews[0];const preview=latestPreview?.status==='ready'&&Date.parse(latestPreview.expires_at)>Date.now()?latestPreview:undefined;const previewExhausted=versionPreviews.length>=3
 const previewInFlight=detail.previews.some(p=>p.version_id===goal.current_version_id&&p.status==='running')
 // The rows are made from what was read and never from the draft, so typing leaves them as they are drawn. A streamed
 // frame draws the running turn's row alone.
 const onDecision=useMemo(()=>canManage?async()=>{await reload()}:undefined,[canManage,reload])
 const showStreamLost=streamDisconnected&&!!active
 const status=useMemo(()=>{
  const text=(k:string)=>t(`sourceGoals.${k}`);const execution=goal.execution
  if(!execution&&!detail.action_previews?.length)return null
  return <>
   {execution&&<div role="status" aria-live="polite" className="flex items-start gap-2 text-sm text-muted-foreground"><div className="space-y-1"><p>{execution.phase==='working'&&execution.last_action?text('executionAction.'+execution.last_action):text('executionPhase.'+execution.phase)}</p>{showStreamLost&&<p>{text('progressDisconnected')}</p>}{execution.failure_reason&&<p>{text('executionFailure.'+execution.failure_reason)}</p>}{execution.block_reason&&<p>{text('executionBlock.'+execution.block_reason)}</p>}</div><Button size="icon" variant="ghost" aria-label={text('refreshProgress')} title={text('refreshProgress')} onClick={()=>void act(reload)}><RefreshCw className="size-3.5"/></Button></div>}
   <ActionPreviewCards continueAfterDecision={false} previews={detail.action_previews??[]} viewerUserId={userId} onDecision={onDecision}/>
  </>
 },[goal.execution,detail.action_previews,showStreamLost,act,reload,userId,onDecision,t])
 const liveRunId=active&&!messages.some(m=>m.role==='assistant'&&m.run_id===active.id)?active.id:undefined
 const savedRows=useMemo(()=>{
  const latestRunId=detail.agent_runs[0]?.id
  const entries:ConversationEntry[]=(detail.messages??[]).flatMap(m=>m.role==='user'||m.role==='assistant'?[{id:m.id,role:m.role,content:m.content,runId:m.run_id??undefined,extra:<ActionPreviewCards continueAfterDecision={false} previews={detail.action_previews!==undefined&&m.run_id===latestRunId?[]:Array.isArray(m.metadata_json?.action_previews)?m.metadata_json.action_previews as ChatActionPreview[]:[]} viewerUserId={userId} onDecision={onDecision}/>}]:[])
  if(!liveRunId&&status){
   const planned=entries.filter(entry=>entry.role==='assistant'&&entry.runId===latestRunId).at(-1)
   if(planned)planned.extra=status
   else entries.push({id:'planning-status',role:'assistant',content:'',extra:status})
  }
  return entries.map(entry=><ConversationEntryView key={entry.id} entry={entry}/>)
 },[detail.messages,detail.agent_runs,detail.action_previews,liveRunId,status,userId,onDecision])
 const liveTurn=turn?.run_id===liveRunId?turn:null
 const liveRow=useMemo(()=>liveRunId&&<ConversationEntryView key={liveRunId} entry={{id:`run:${liveRunId}`,role:'assistant',content:'',runId:liveRunId,turn:liveTurn,extra:status}}/>,[liveRunId,liveTurn,status])
 const errorKind=error==null?undefined:sourceGoalErrorKind(error)
 const question=errorKind==='apiDecision'||errorKind==='apiPathDecision'?text(errorKind):undefined
 const composerBlocked=(unbound&&(!execution.agent_id||!execution.runtime_profile_id))||!canManage||busy||!!active||!!pendingDispatch||sourceGoalErrorKind(error)==='errorStopped'
 const voiceDestination = !composerBlocked && (searchPath !== 'agent' || nativeAvailable) ? {
  title: topicTitle(goal, t('conversation_ui.voice.open_original')),
  href: spacePath(spaceId, goal.project_id
    ? `/projects/${encodeURIComponent(goal.project_id)}/sources/goals/${encodeURIComponent(id)}`
    : `/library/reading/goals/${encodeURIComponent(id)}`),
  spaceId,
  draftKey,
  isDraftTextAllowed: (value: string) => SourceGoalSafeTextSchema.safeParse(value).success,
  verifyWritable: async (signal: AbortSignal) => {
    const current = await sourceGoalsApi.read(id, {spaceId, signal})
    return current.goal.owner_user_id === userId && current.can_manage !== false
  },
  send: submitMessage,
 } : undefined
 return <div className="flex min-h-0 flex-1 flex-col gap-3">
  <details className="max-h-[45%] shrink-0 overflow-y-auto rounded-md border border-border p-3"><summary className="cursor-pointer text-sm font-medium">{t('topics.planningTools')}</summary><div className="mt-3 space-y-4">
  {canManage&&<div className="space-y-2" role="group" aria-label={text('searchPath')}><p className="text-sm font-medium">{text('searchPath')}</p><div className="flex flex-wrap gap-2">{(['agent','api'] as const).map(p=><Button key={p} size="sm" aria-pressed={searchPath===p} variant={searchPath===p?'default':'outline'} onClick={()=>{setSearchPath(p);requestKey.current=crypto.randomUUID()}}>{text(p==='agent'?'agentPath':'apiPath')}</Button>)}</div><p className="max-w-3xl text-xs leading-relaxed text-muted-foreground">{text(searchPath==='agent'?(nativeAvailable?'nativeSupported':'nativeSearchUsage'):'apiSearchUsage')}</p></div>}
  {unbound&&<AgentExecutionPicker spaceId={spaceId} userId={userId??''} value={execution} onChange={v=>{setExecution(v);requestKey.current=crypto.randomUUID()}} disabled={busy}/>}
  {typeof goal.agent_id==='string'&&typeof goal.runtime_profile_id==='string'&&<details className="rounded-lg border border-border p-3"><summary className="cursor-pointer text-sm font-medium">{text('executionSettings')}</summary><div className="mt-3"><AgentExecutionPicker className="rounded-none border-0 p-0" spaceId={spaceId} userId={userId??''} value={{...execution,agent_id:goal.agent_id,runtime_profile_id:goal.runtime_profile_id}} onChange={v=>{setExecution(v);requestKey.current=crypto.randomUUID()}} sessionId={goal.session_id} profileLocked disabled={!canManage||busy||!!active}/></div></details>}

   <div className="min-w-0 space-y-5">
    <section aria-labelledby="topic-plan" className="space-y-3"><h3 id="topic-plan" className="font-semibold">{text('plan')}</h3>
     <details className="text-sm text-muted-foreground"><summary className="cursor-pointer">{text('collectionLimits')}</summary><p className="mt-2 leading-relaxed">{version?.plan_json.sources.some(s=>s.implementation.kind==='agent_search')?t('sourceGoals.nativeAgreement',{hours:Math.round((version.plan_json.interval_seconds??goal.budget_json.interval_seconds)/3600)}):<>{text('agreement')} {Math.round((version?.plan_json.interval_seconds??goal.budget_json.interval_seconds)/3600)} {text('hours')}; {goal.budget_json.requests_per_run} {text('requests')}</>}</p></details>
     {goal.compatibility_json?.scheduler_owner==='legacy'&&<p role="status" className="text-sm">{text('legacy')}</p>}
     <p className="whitespace-pre-wrap text-sm">{version?.plan_json.summary??text(active?'exploring':'noPlan')}</p>
     {!isChannelTopic(goal)&&<details><summary className="cursor-pointer text-sm">{text('originalRequest')}</summary><p className="whitespace-pre-wrap text-sm text-muted-foreground">{String(goal.compatibility_json?.conversation_base_intent??goal.intent_json.intent)}</p></details>}
     {detail.legacy&&<details><summary className="cursor-pointer text-sm">{detail.legacy.name} · {detail.legacy.channel_name}</summary><SpaceLink className="text-sm underline" to={`/sources/${detail.legacy.source_connection_id}`}>{text('sourceSettings')}</SpaceLink></details>}
     {version?.plan_json.sources.map(s=><details key={s.source_channel_id}><summary className="cursor-pointer text-sm">{s.reason}</summary><SpaceLink className="text-sm underline" to={`/sources/${s.source_connection_id}`}>{text('sourceSettings')}</SpaceLink></details>)}
     {version?.plan_json.filters&&<p className="text-sm">{text('includes')}: {version.plan_json.filters.includes.join(', ')||'—'}; {text('excludes')}: {[...version.plan_json.filters.excludes,...version.plan_json.filters.excluded_origins].join(', ')||'—'}</p>}
     {version?.plan_json.limitations.map((s,n)=><p key={n} className="text-sm text-muted-foreground">{s}</p>)}
    </section>
    {version&&<section aria-labelledby="topic-trial" className="space-y-3"><h3 id="topic-trial" className="font-semibold">{text('preview')}</h3><p className="text-xs text-muted-foreground">{text('previewNeeded')}</p>
     <SourceGoalPreviewResult preview={latestPreview} pending={previewing||previewInFlight} sources={version.plan_json.sources}/>
     <div className="flex flex-wrap gap-2">
      <Button variant="outline" disabled={!canManage||busy||!!active||goal.status==='paused'&&goal.compatibility_json?.execution_mode!=='manual'||previewExhausted||previewInFlight} onClick={()=>{setPreviewing(true);void act(()=>sourceGoalsApi.action(id,'preview',{version_id:version.id},{spaceId})).finally(()=>setPreviewing(false))}}>{text(previewing||previewInFlight?'previewTrying':'try')}</Button>
      {version.plan_json.sources.every(s=>s.implementation.kind==='agent_search')&&goal.follow_state?.intent!=='following'&&<Button variant="outline" disabled={!canManage||busy||!!active||!preview} onClick={()=>void act(()=>sourceGoalsApi.action(id,'save',{version_id:version.id,preview_id:preview!.id,idempotency_key:`manual:${version.id}:${preview!.id}`},{spaceId}))}>{text('saveReading')}</Button>}
     </div>
     {versionPreviews.length>0&&<p className="text-xs text-muted-foreground">{t('sourceGoals.previewAttempts',{count:versionPreviews.length})}</p>}
     {previewExhausted&&<><p role="status" className="text-sm">{text('previewExhausted')}</p><Button variant="outline" disabled={!canManage||busy||!!active} onClick={()=>{requestKey.current=crypto.randomUUID();draft.setValue(text('previewAdjustPrompt'))}}>{text('previewAdjust')}</Button></>}
     <div className="flex flex-wrap gap-2">{['tooBroad','excludeSite','moreFocus'].map(k=><Button key={k} size="sm" variant="ghost" disabled={!canManage||busy||!!active} onClick={()=>{requestKey.current=crypto.randomUUID();draft.setValue(text(k+'Prompt'))}}>{text(k)}</Button>)}</div>
    </section>}
   </div>
  </div></details>
   <section aria-label={text('conversation')} className="flex min-h-0 flex-1 flex-col"><ConversationView inputAttachmentsEnabled={false} empty={!savedRows.length&&!liveRow&&question===undefined} pendingControls={pendingDispatch && canManage && (dispatchBlocked
       // Inside the adjustment dialog the page's alert sits behind the modal: the recovery is stated here too.
       ? <p role="alert" className="text-sm text-muted-foreground">{text('errorIsolatedConversation')}</p>
       : !active && <Button variant="outline" size="sm" disabled={busy} onClick={() => void resumeDispatch()}>{text('resumeDispatch')}</Button>)}
       awaitingTurn={(busy||!!active)&&(!liveTurn||question!==undefined)} sending={busy||!!active} loadingHistory={false} input={draft.value} onInputChange={value=>{if(value!==draft.value)requestKey.current=crypto.randomUUID();draft.setValue(value)}} onSend={()=>void send()} voiceDestination={voiceDestination} onVoiceSend={text=>void send(text)} placeholder={text('placeholder')} emptyTitle={text('adjust')} emptyDescription={String(detail.versions.find(v=>v.id===goal.active_version_id)?.plan_json.summary??(isChannelTopic(goal)?'':goal.intent_json.intent)??'').slice(0,240)} composerDisabled={composerBlocked} composerNote={text('noSecrets')+' '+t('sourceGoals.cycleAgreement',{count:goal.budget_json.agent_attempts??2})} projectId={goal.project_id}>
     {savedRows}{liveRow}{question!==undefined&&<ConversationEntryView entry={{id:'api-question',role:'assistant',content:question}}/>}
   </ConversationView></section>
 </div>
}
