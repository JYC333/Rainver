import {useEffect,useMemo,useRef,useState} from 'react'
import {FileDiff} from 'lucide-react'
import type {WorkspaceChangeView} from '@rainver/protocol'
import {artifactsApi,runsApi,type RequestOptions} from '../../api/client'
import type {Artifact,Run} from '../../types/api'
import {Button} from '../../components/ui/button'
import {useAppTranslation} from '../../i18n'
import {isConversationAccessRefusal} from '../../lib/conversationPageCache'
import {mergeAbortSignals,pause} from '../../lib/mergeAbortSignals'
import {ConversationLink as Link,useConversationScope} from './ConversationScope'
import {TERMINAL_CHANGE_STATES,WorkspaceChangeList,primaryMergeChange,WorkspaceMergeAction,workspaceIntegrationAttentionKey,workspaceIntegrationProgressKey,type WorkspaceChangeEntryView} from '../runs/WorkspaceChangeList'
import {WorkspaceConflictHint,WorkspaceMergeElapsed,mergeInProgress} from '../runs/WorkspaceMergeProgress'
import {useRunWorkspaceChanges,type WorkspaceAwaitingConfirmation} from '../runs/useRunWorkspaceChanges'
import {useRunAccesses,useShownRuns} from '../runs/shownRuns'
import type {MergeHolds} from './turnWorkspacePresentation'

const DIFF_ATTEMPTS=5,DIFF_DELAY_MS=700
type DiffState={state:'checking'|'no-change'|'ready'|'truncated'|'unavailable';artifact:Artifact|null;/** The access to the Run it was read under, which it is shown for. */access:AbortSignal}

/**
 * What a Host Run recorded, one read of the Run however many requests it takes. A terminal Run may be readable before
 * its Host upload is, so what is not there yet or only failed is asked for a few times more; a refusal is not. The list
 * is the Run's own gate, so its refusal is the Run's. The file has one of its own: refused there, only it is
 * unavailable, unless the Run, asked for again (`readRun`), turns out to be refused too.
 */
async function recordedDiff(runId:string,within:RequestOptions&{signal?:AbortSignal},readRun:()=>Promise<unknown>):Promise<Omit<DiffState,'access'>>{
 for(let attempt=1;;attempt+=1){
  within.signal?.throwIfAborted()
  let file:string|undefined
  try{
   file=(await runsApi.artifacts(runId,{limit:'50'},within)).items.find(item=>item.artifact_type==='remote_diff')?.id
  }catch(cause){if(isConversationAccessRefusal(cause))throw cause}
  within.signal?.throwIfAborted()
  if(file)try{
   const detail=await artifactsApi.get(file,undefined,within)
   const changed=detail.has_inline_content||Boolean(detail.content)
   return {state:!changed?'no-change':detail.metadata_json?.truncated===true?'truncated':'ready',artifact:detail}
  }catch(cause){
   within.signal?.throwIfAborted()
   if(isConversationAccessRefusal(cause)){
    // A recheck that only failed says nothing about the Run.
    await readRun().catch(()=>undefined)
    return {state:'unavailable',artifact:null}
   }
  }
  if(attempt===DIFF_ATTEMPTS)return {state:'unavailable',artifact:null}
  await pause(DIFF_DELAY_MS,within.signal)
 }
}

/** The exact recorded diff of each Host Run. An unavailable upload is not proof of no changes. */
function useRunDiffs(runs:readonly Run[],scope:RequestOptions,refresh:number){
 const hostRuns=useMemo(()=>runs.filter(run=>run.host_task_thread_id||run.workspace_location_id),[runs])
 const key=hostRuns.map(run=>run.id).join(',')
 const ids=useMemo(()=>key?key.split(','):[],[key])
 const page=useShownRuns(scope),accesses=useRunAccesses(page,ids)
 const [diffs,setDiffs]=useState<Record<string,DiffState>>({})
 useEffect(()=>{
  // Another load, or none, ends this one with whatever it is waiting for.
  const load=new AbortController(),options={...scope,signal:mergeAbortSignals(scope.signal,load.signal)}
  const readable=ids.flatMap((id,index)=>accesses[index]?[{id,access:accesses[index]!}]:[])
  setDiffs(Object.fromEntries(readable.map(({id,access})=>[id,{state:'checking',artifact:null,access}])))
  for(const {id,access} of readable)void page.ask(id,options,within=>recordedDiff(id,within,()=>page.read(id,within)),
   diff=>setDiffs(held=>({...held,[id]:{...diff,access}}))).catch(()=>undefined)
  return()=>load.abort()
 },[ids,refresh,scope,accesses,page])
 return useMemo(()=>Object.fromEntries(ids.flatMap((id,index)=>diffs[id]&&diffs[id].access===accesses[index]?[[id,diffs[id]]]:[])) as Record<string,DiffState>,[diffs,ids,accesses])
}

type Tone='attention'|'progress'|'neutral'
/** One status phrase per batch, ordered by how much it needs a person. */
function changeStatus(c:WorkspaceChangeView,runActive:boolean):{key:string;rank:number;tone:Tone;target?:string}|null{
 // Live batch and Run facts before the recorded retention reading (see workspaceChangeLabelKey).
 const pause=workspaceIntegrationAttentionKey(c)
 if(pause)return {key:pause,rank:0,tone:'attention'}
 if(c.state==='blocked'&&c.integration_detail?.continuation_active!==true||c.lifecycle?.phase==='blocked'||c.state==='open'&&c.integration_detail?.checkpoint_blocked===true)return {key:'attention',rank:0,tone:'attention'}
 const progress=workspaceIntegrationProgressKey(c)
 if(progress)return {key:progress,rank:1,tone:'progress'}
 if(c.retention?.state==='missing'&&c.state==='open'&&!runActive)return {key:'missing',rank:0,tone:'attention'}
 if(c.state==='open'&&!c.source_commit)return {key:'unsaved',rank:2,tone:'progress'}
 // Nothing saved beyond its base: no private result that could contradict the target.
 if(c.state==='open'&&c.source_commit===c.base_commit)return null
 if(c.state==='open')return {key:'saved',rank:3,tone:'neutral'}
 if(c.state==='abandoned')return {key:c.retention?.reason==='discarded'?'discarded':'kept',rank:4,tone:'neutral'}
 if(c.state==='integrated'&&c.landing==='parent_unverified')return {key:'adoption_unverified',rank:5,tone:'neutral'}
 if(c.state==='integrated'&&c.landing==='parent')return {key:'adopted',rank:7,tone:'neutral'}
 if(c.state==='integrated')return {key:'merged',rank:6,tone:'neutral',target:c.target_ref?.replace(/^refs\/heads\//,'')}
 return null
}

/**
 * One default-collapsed line for a turn's workspace work: every Run of one
 * request and its explicit delegations, each batch once. Approvals, stop,
 * resume, retry and quota controls stay with their Runs. A read-only turn
 * shows nothing; a failed read says so instead of implying no changes.
 */
export function TurnWorkspaceSummary({runs,projectId,exclude,agentName,onPresented,mergeHolds,liveRevision}:{runs:readonly Run[];projectId?:string|null;exclude?:ReadonlySet<string>;agentName?:(run:Run)=>string|undefined;
 /** The batches this summary is displaying right now; empty while it cannot show them. */
 onPresented?:(changeSetIds:readonly string[])=>void
 /** The conversation's batch holds: batches a Run outside this summary (a later turn) still uses, and those it released. */
 mergeHolds?:MergeHolds;liveRevision?:number}){
 const {t}=useAppTranslation(),scope=useConversationScope()
 const [diffRefresh,setDiffRefresh]=useState(0)
 const busy=mergeHolds?.busy
 const isShown=(c:WorkspaceChangeView)=>!exclude?.has(c.change_set_id)&&!(c.state==='no_changes'&&!['awaiting_release','cleanup','blocked'].includes(c.lifecycle?.phase??''))
 // A batch the conversation saw released stays held here until this
 // summary's own read that started after the release succeeds and reports no
 // blocker: facts it mounted with, already had, or was still reading predate
 // the release. A batch never released keeps its immediate action.
 const awaitingRead=(c:WorkspaceChangeView,readSeq:number|undefined)=>{
  const after=mergeHolds?.releasedAfter.get(c.change_set_id)
  return after!==undefined&&!((readSeq??0)>after&&!c.merge_blocker)
 }
 // The reader applies the same judgement to each read's own result.
 const confirming=useRef<WorkspaceAwaitingConfirmation>(()=>false)
 confirming.current=(c,readSeq)=>isShown(c)&&awaitingRead(c,readSeq)
 const workspace=useRunWorkspaceChanges(runs,scope,confirming)
 const diffs=useRunDiffs(runs,scope,diffRefresh)
 const byId=useMemo(()=>new Map(runs.map(run=>[run.id,run])),[runs])
 // A clone runs as its own Agent, so who speaks is the Agent and the name it goes by here.
 const multipleSpeakers=new Set(runs.map(run=>`${run.agent_id} ${agentName?.(run)??''}`)).size>1
 const shown=workspace.entries.filter(e=>isShown(e.change))
 const lastLiveRevision=useRef(liveRevision),revalidate=workspace.revalidate
 const canChange=shown.some(({change})=>!TERMINAL_CHANGE_STATES.includes(change.state)||change.lifecycle?.phase==='blocked')
 useEffect(()=>{
  if(lastLiveRevision.current===liveRevision)return
  lastLiveRevision.current=liveRevision
  if(canChange||workspace.error||!workspace.loaded)revalidate()
 },[liveRevision,canChange,workspace.error,workspace.loaded,revalidate])
 // This summary's reading predates a later Run taking the batch or ending:
 // read the batch's merge facts again when that changes.
 // A batch held by the session is excluded from shown until it returns.
 const busyKey=workspace.entries.filter(e=>busy?.has(e.change.change_set_id)).map(e=>e.change.change_set_id).join(',')
 const lastBusy=useRef(busyKey),reload=workspace.reload
 useEffect(()=>{if(lastBusy.current!==busyKey){lastBusy.current=busyKey;reload()}},[busyKey,reload])
 const entries:WorkspaceChangeEntryView[]=shown
  .map(e=>({...e,runActive:e.runActive||busy?.has(e.change.change_set_id)||awaitingRead(e.change,workspace.readSeq[e.runId]),agentLabel:multipleSpeakers?agentName?.(byId.get(e.runId)!):undefined}))
 const diffList=runs.flatMap(run=>diffs[run.id]?{run,...diffs[run.id]!}:[])
 const recorded=diffList.filter(d=>d.state==='ready'||d.state==='truncated')
 const unavailable=diffList.filter(d=>d.state==='unavailable')
 const checkingDiff=diffList.some(d=>d.state==='checking')
 // Claim a batch only once it is on screen here, so the conversation's pending
 // line keeps it while this summary checks, fails to read it or is gone.
 const shownKey=entries.map(e=>e.change.change_set_id).join(',')
 const report=useRef(onPresented);report.current=onPresented
 useEffect(()=>{report.current?.(shownKey?shownKey.split(','):[])},[shownKey])
 useEffect(()=>()=>report.current?.([]),[])
 if(entries.length===0&&(!workspace.loaded&&workspace.enabled||recorded.length===0&&unavailable.length===0&&!workspace.error))return null

 const statuses=entries.map(e=>changeStatus(e.change,Boolean(e.runActive))).filter((s):s is NonNullable<typeof s>=>s!==null).sort((a,b)=>a.rank-b.rank)
 const phrases=[...new Map(statuses.map(s=>[s.key,s])).values()].slice(0,2)
  .map(s=>s.key.includes('.')?t(s.key):t(`agent_workspaces_ui.turn_summary.status.${s.key==='merged'&&!s.target?'merged_plain':s.key}`,{target:s.target??''}))
 if(workspace.error)phrases.unshift(t('agent_workspaces_ui.turn_summary.status.read_failed'))
 if(!phrases.length)phrases.push(t(unavailable.length&&!recorded.length?'agent_workspaces_ui.turn_summary.status.diff_unavailable':'agent_workspaces_ui.turn_summary.status.recorded'))
 const tone:Tone=workspace.error||statuses[0]?.tone==='attention'?'attention':statuses[0]?.tone??'neutral'
 const primary=primaryMergeChange(entries)
 const merging=entries.find(e=>mergeInProgress(e.change)),conflicting=entries.find(e=>e.change.state==='open'&&e.change.merge_check?.state==='conflict')
 return <div className="flex min-w-0 flex-wrap items-center has-[>details[open]]:items-start gap-x-3 gap-y-1 rounded-md border border-border bg-muted/20 px-2.5 py-1.5 text-xs">
 <details className="min-w-0 flex-1 basis-48" data-testid="turn-workspace-summary">
  <summary className="flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-1.5 [&::-webkit-details-marker]:hidden">
   <FileDiff className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true"/>
   <span className="font-medium">{t('agent_workspaces_ui.turn_summary.title')}</span>
   <span className={`min-w-0 break-words ${tone==='attention'?'font-medium text-warning':'text-muted-foreground'}`} aria-live="polite">· {phrases.join(' · ')}</span>
   {merging&&<WorkspaceMergeElapsed change={merging.change}/>}
   {conflicting&&<WorkspaceConflictHint change={conflicting.change}/>}
   {entries.length>1&&<span className="text-muted-foreground">· {t('agent_workspaces_ui.turn_summary.batches',{count:entries.length})}</span>}
  </summary>
  <div className="mt-2 space-y-3 border-t border-border pt-2">
   {workspace.error&&<div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">{t('agent_workspaces_ui.turn_summary.read_failed_detail')}<Button size="sm" variant="outline" onClick={workspace.reload}>{t('workspace_ui.execution.refresh')}</Button></div>}
   {entries.length>0&&<WorkspaceChangeList entries={entries} onChanged={workspace.reload} primaryChangeId={primary?.change_set_id} showClosure={false}/>}
   {checkingDiff&&<p role="status" className="text-muted-foreground">{t('conversation_ui.changes.checking')}</p>}
   {diffList.filter(d=>d.state!=='checking'&&d.state!=='no-change').map(d=><div key={d.run.id} className="min-w-0 space-y-1" data-testid={`changes-${d.run.id}`}>
    <p className="text-muted-foreground">{multipleSpeakers&&agentName?.(d.run)?`${agentName(d.run)} · `:''}{d.state==='unavailable'?t(d.run.status==='failed'?'conversation_ui.changes.unavailable_failed':'conversation_ui.changes.unavailable'):d.state==='truncated'?t('conversation_ui.changes.truncated'):t('conversation_ui.changes.recorded')}</p>
    {d.artifact?.content&&<details><summary className="cursor-pointer text-muted-foreground">{t('conversation_ui.changes.preview')}</summary><pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded bg-background p-2 text-[10px]">{d.artifact.content}</pre></details>}
    <div className="flex flex-wrap gap-2">
     {d.artifact&&<Button size="sm" variant="ghost" asChild><Link to={`/artifacts/${d.artifact.id}`}>{t('conversation_ui.changes.open_exact')}</Link></Button>}
     {d.state==='unavailable'&&<Button size="sm" variant="ghost" onClick={()=>setDiffRefresh(n=>n+1)}>{t('conversation_ui.changes.check_again')}</Button>}
    </div>
   </div>)}
   {projectId&&<div className="flex flex-wrap gap-2">
    <Button size="sm" variant="ghost" asChild><Link to={`/projects/${projectId}/files`}>{t(runs.some(run=>run.contract_snapshot_json?.execution_workspace_version===1)?'workspace_ui.execution.source_files':'conversation_ui.changes.files')}</Link></Button>
    {workspace.enabled&&<Button size="sm" variant="ghost" asChild><Link to={`/projects/${projectId}/files/workspaces`}>{t('agent_workspaces_ui.open_overview')}</Link></Button>}
   </div>}
  </div>
 </details>
 {primary&&<WorkspaceMergeAction change={primary} onChanged={workspace.reload}/>}
 </div>
}
