import {useCallback,useEffect,useMemo,useRef,useState} from 'react'
import {GitBranch} from 'lucide-react'
import type {WorkspaceChangeEntry} from '@rainver/protocol'
import {agentWorkspacesApi,ApiRequestError} from '../../api/client'
import {Badge} from '../../components/ui/badge'
import {Button} from '../../components/ui/button'
import {usePeriodicRefresh} from '../../hooks/usePeriodicRefresh'
import {useAppTranslation} from '../../i18n'
import {answerWithin} from '../../lib/deadline'
import {untilAborted} from '../../lib/mergeAbortSignals'
import {planPendingWork} from './turnWorkspacePresentation'
import {useConversationScope} from './ConversationScope'
import type {PanelScope} from './scopeIdentity'
import {WORKSPACE_READ_TIMEOUT_MS} from '../runs/useRunWorkspaceChanges'
import {WorkspaceConflictHint,WorkspaceMergeElapsed,mergeInProgress} from '../runs/WorkspaceMergeProgress'
import {WorkspaceChangeList,primaryMergeChange,WorkspaceMergeAction,workspaceIntegrationAttentionKey,workspaceIntegrationProgressKey,workspaceRunActive} from '../runs/WorkspaceChangeList'

/** One conversation under one access. Everything held, asked for or owed belongs to one of these and ends with it. */
interface Subject{readonly conversationId:string|null;readonly scope:PanelScope}
interface Held{
 readonly subject:Subject
 readonly items:readonly WorkspaceChangeEntry[]
 /** What was busy when the first page held was asked for. */
 readonly confirmed?:ReadonlySet<string>
 readonly cursor:string|null
 /** The last first page that came back was an answer; `reading`: another is asked for. */
 readonly answered:boolean;readonly reading:boolean;readonly error:boolean
 readonly loadingMore:boolean;readonly moreError:boolean
}
/** One request for the first page. A periodic one belongs to a round of `usePeriodicRefresh`, which can end it. */
interface FirstPageRead{readonly periodic:boolean;readonly ending:AbortController}

// A refusal withdraws what was shown; any other failure is reported, not read as "nothing pending".
const refused=(e:unknown)=>e instanceof ApiRequestError&&[401,403,404].includes(e.status)

/**
 * The conversation's unfinished batches, a first page and those continued from it.
 *
 * Every first page is asked for by `begin`, and is over in one of four ways:
 * - answered: it is shown, and the reads asked for before it, which may not answer after it, are ended;
 * - failed, which running out of time is too: that is reported at once, also while another is out. No later read has
 *   answered, or it would have ended this one, and one that is as slow can always be under way. The next answer clears it;
 * - refused: the access ended for all of them. `withdraw` ends every read out, the continuation and what is owed with
 *   what is shown, so that only a read asked for after the refusal can show anything again;
 * - ended by its owner, which says nothing: by a return to the tab, by `retry`, or with the subject.
 *
 * A change (`refresh`) that finds a read under way lets it be shown first and is read for once, after it. A read made for
 * a change has WORKSPACE_READ_TIMEOUT_MS, and the clock and a return to the tab leave it alone. A periodic one has its
 * round's time; the clock lets a slow one land beside its retry, and a return replaces it.
 */
export function useConversationPendingWork(conversationId:string|null,refreshToken:string,presented:ReadonlySet<string>,busy?:ReadonlySet<string>){
 const scope=useConversationScope()
 const subject=useMemo<Subject>(()=>({conversationId,scope}),[conversationId,scope])
 const none=useMemo<Held>(()=>({subject,items:[],cursor:null,answered:false,reading:false,error:false,loadingMore:false,moreError:false}),[subject])
 const [state,setState]=useState(none)
 // Another conversation or scope (Space, permission) never shows the previous one's work.
 const held=state.subject===subject?state:none
 const update=useCallback((change:Partial<Held>|((held:Held)=>Partial<Held>))=>setState(state=>{
  const held=state.subject===subject?state:none
  return {...held,...(typeof change==='function'?change(held):change)}
 }),[subject,none])
 /** Those under way, in the order asked for. */
 const reads=useRef(new Set<FirstPageRead>())
 /** Something changed after all of them were asked for. */
 const owed=useRef(false)
 const more=useRef<AbortController|null>(null)
 /** Whose reads these are: a callback kept from an earlier subject begins none. */
 const present=useRef<Subject|null>(null)
 const latestBusy=useRef(busy)
 const ask=useCallback((page:{cursor?:string},signal:AbortSignal)=>answerWithin(WORKSPACE_READ_TIMEOUT_MS,'workspace changes not answered',signal,
  within=>agentWorkspacesApi.conversationChanges(subject.conversationId!,page,{...subject.scope,signal:within})),[subject])
 const endReads=useCallback(()=>{
  const ending=[...reads.current]
  reads.current.clear();owed.current=false
  for(const read of ending)read.ending.abort()
  more.current?.abort();more.current=null
 },[])
 const withdraw=useCallback(()=>{endReads();setState(none)},[endReads,none])

 const begin=useCallback((round?:AbortSignal):Promise<void>=>{
  if(present.current!==subject||!subject.conversationId)return Promise.resolve()
  const read:FirstPageRead={periodic:Boolean(round),ending:new AbortController()},confirmed=latestBusy.current
  owed.current=false
  // A new read supersedes any continuation still in flight: it can no longer
  // apply its page or hold the button disabled.
  more.current?.abort();more.current=null
  reads.current.add(read)
  update({reading:true,loadingMore:false,moreError:false})
  /** The read is over: what is owed is read now, unless one asked for later is still to come. */
  const over=()=>{
   if(!reads.current.delete(read)||reads.current.size)return
   if(owed.current)void begin()
   else update({reading:false})
  }
  return untilAborted([subject.scope.signal,read.ending.signal,round],signal=>ask({},signal),page=>{
   for(const earlier of [...reads.current]){if(earlier===read)break;reads.current.delete(earlier);earlier.ending.abort()}
   update({items:page.items,cursor:page.next_cursor,confirmed,answered:true,error:false})
  },cause=>refused(cause)?withdraw():update({answered:false,error:true})).catch(()=>undefined/* Ended by its owner. */).finally(over)
 },[subject,ask,update,withdraw])
 useEffect(()=>{
  present.current=subject
  return()=>{present.current=null;endReads()}
 },[subject,endReads])

 const refresh=useCallback(()=>{
  if(present.current===subject&&reads.current.size)owed.current=true
  else void begin()
 },[subject,begin])
 /** The person asks after a failure: now, in place of whatever still hangs. */
 const retry=useCallback(()=>{
  if(present.current!==subject)return
  endReads();void begin()
 },[subject,endReads,begin])
 useEffect(()=>{latestBusy.current=busy;refresh()},[refresh,refreshToken,busy])
 const readPeriodically=useCallback((round:AbortSignal)=>[...reads.current].some(read=>!read.periodic)?undefined:begin(round),[begin])

 // Continuation waits for the current first page: an older cursor never pages a newer read.
 const {cursor,error,loadingMore,moreError}=held,ready=held.answered&&!held.reading
 async function loadMore(){
  if(!cursor||!ready||more.current)return
  const ending=more.current=new AbortController()
  update({loadingMore:true,moreError:false})
  await untilAborted([scope.signal,ending.signal],signal=>ask({cursor},signal),page=>{
   more.current=null
   update(({items})=>({items:[...items,...page.items.filter(item=>!items.some(h=>h.change.change_set_id===item.change.change_set_id))],cursor:page.next_cursor,loadingMore:false}))
  },cause=>{
   more.current=null
   if(refused(cause))withdraw()
   else update({moreError:true,loadingMore:false})
  }).catch(()=>undefined/* Superseded by a first page, or over with the subject. */)
 }
 const {remaining,sessionMerges}=useMemo(()=>planPendingWork(held.items,presented),[held.items,presented])
 // Later pages may still hold unfinished work even when all of this one is
 // already shown above: continue to it rather than reporting nothing.
 const exhausted=ready&&!remaining.length&&Boolean(cursor)&&!loadingMore&&!moreError&&!error
 useEffect(()=>{if(exhausted)void loadMore()},[exhausted,cursor])
 const progress=remaining.flatMap(({change})=>{const key=!change.cleanup_only&&workspaceIntegrationProgressKey(change);return key?[key]:[]})
 const checking=remaining.some(({change})=>change.state==='open'&&change.merge_check?.state==='checking')
 // By what is shown, never by whether a read is under way: a round would end itself, and nobody would hear the return.
 usePeriodicRefresh(readPeriodically,3000,(progress.length>0||checking)&&!loadingMore)
 return {sessionMerges:error?undefined:sessionMerges,remaining,progress,busy,confirmed:held.confirmed,
  error,refresh,retry,ready,cursor,loadingMore,loadMore,moreError}
}

export function ConversationPendingWork({work,agentName}:{work:ReturnType<typeof useConversationPendingWork>;agentName:(run:WorkspaceChangeEntry['run'])=>string|undefined}){
 const {t}=useAppTranslation()
 const {remaining,progress,busy,confirmed,error,refresh,retry,ready,cursor,loadingMore,loadMore,moreError}=work
 if(error)return <p role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">{t('agent_workspaces_ui.turn_summary.pending_read_failed')}<Button size="sm" variant="ghost" onClick={retry}>{t('workspace_ui.execution.refresh')}</Button></p>
 if(!remaining.length&&!(cursor&&moreError))return null
 const pending=remaining.filter(item=>!item.change.cleanup_only)
 const cleanup=remaining.some(item=>item.change.cleanup_only)
 const attention=new Set(pending.flatMap(({change})=>{
  const key=workspaceIntegrationAttentionKey(change)??(change.state==='blocked'||change.lifecycle?.phase==='blocked'?'agent_workspaces_ui.turn_summary.status.attention':null)
  return key?[key]:[]
 }))
 const entries=remaining.map(item=>({change:item.change,runId:item.run.id,runSucceeded:item.run.status==='succeeded',runActive:workspaceRunActive(item.run.status)
  ||busy?.has(item.change.change_set_id)||confirmed!==busy,agentLabel:agentName(item.run)}))
 // A follow-up chat can leave an empty open batch alongside the failed one.
 const primary=cursor?undefined:primaryMergeChange(entries.filter(({change:c})=>c.state!=='open'||!c.base_commit||c.base_commit!==c.source_commit))
 const merging=pending.find(({change})=>mergeInProgress(change)),conflicting=pending.find(({change})=>change.state==='open'&&change.merge_check?.state==='conflict')
 return <div className="flex w-full min-w-0 flex-wrap items-center has-[>details[open]]:items-start gap-x-3 gap-y-1 rounded-md border border-border bg-muted/20 px-2.5 py-1.5 text-xs">
 <details className="min-w-0 flex-1 basis-48" data-testid="conversation-pending-work">
  <summary className="flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-1.5 [&::-webkit-details-marker]:hidden">
   <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true"/>
   <span className="min-w-0 flex-1 basis-36 font-medium">{cleanup&&!pending.length?t('agent_workspaces_ui.turn_summary.cleanup_attention'):t(cursor?'agent_workspaces_ui.turn_summary.pending_title_more':'agent_workspaces_ui.turn_summary.pending_title',{count:pending.length})}</span>
   {cleanup&&pending.length>0&&<Badge variant="warning" role="status">{t('agent_workspaces_ui.turn_summary.cleanup_attention')}</Badge>}
   {[...new Set(progress)].map(key=><Badge key={key} variant="muted" role="status">{t(key)}</Badge>)}
   {merging&&<WorkspaceMergeElapsed change={merging.change}/>}
   {conflicting&&<WorkspaceConflictHint change={conflicting.change}/>}
   {[...attention].map(key=><Badge key={key} variant="warning" role="status">{t(key)}</Badge>)}
  </summary>
  <div className="mt-2 border-t border-border pt-2">
   {remaining.length>0&&<WorkspaceChangeList entries={entries} primaryChangeId={primary?.change_set_id} onChanged={refresh}/>}
   {cursor&&<div className="mt-2 flex flex-wrap items-center gap-2">
    <Button size="sm" variant="outline" disabled={loadingMore||!ready} onClick={()=>void loadMore()}>{loadingMore?t('agent_workspaces_ui.loading'):t('agent_workspaces_ui.load_more')}</Button>
    {moreError&&<span role="alert" className="text-destructive">{t('agent_workspaces_ui.turn_summary.pending_read_failed')}</span>}
   </div>}
  </div>
 </details>
 {primary&&<WorkspaceMergeAction change={primary} onChanged={refresh}/>}
 </div>
}
