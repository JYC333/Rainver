import {useCallback,useEffect,useRef,useState} from 'react'
import {GitBranch} from 'lucide-react'
import type {WorkspaceChangeEntry} from '@rainver/protocol'
import {agentWorkspacesApi,ApiRequestError} from '../../api/client'
import {Badge} from '../../components/ui/badge'
import {Button} from '../../components/ui/button'
import {usePeriodicRefresh} from '../../hooks/usePeriodicRefresh'
import {useAppTranslation} from '../../i18n'
import {planPendingWork} from './turnWorkspacePresentation'
import {useConversationScope} from './ConversationScope'
import {WorkspaceChangeList,primaryMergeChange,WorkspaceMergeAction,workspaceIntegrationAttentionKey,workspaceIntegrationProgressKey,workspaceRunActive} from '../runs/WorkspaceChangeList'

export function useConversationPendingWork(conversationId:string|null,refreshToken:string,presented:ReadonlySet<string>,busy?:ReadonlySet<string>){
 const scope=useConversationScope()
 const [items,setItems]=useState<WorkspaceChangeEntry[]>([])
 const [confirmed,setConfirmed]=useState<ReadonlySet<string>>()
 const [cursor,setCursor]=useState<string|null>(null)
 const [error,setError]=useState(false),[moreError,setMoreError]=useState(false),[loadingMore,setLoadingMore]=useState(false)
 // Continuation waits for the current first page: an older cursor never pages a newer read.
 const [ready,setReady]=useState(false)
 const [reload,setReload]=useState(0)
 const generation=useRef(0),more=useRef(false),shown=useRef<{conversationId:string;scope:unknown}|null>(null)
 const inFlight=useRef<{again:boolean}|null>(null)
 const refresh=useCallback(()=>setReload(n=>n+1),[])
 // A refusal withdraws what was shown; any other failure is reported, not read as "nothing pending".
 const refused=(e:unknown)=>e instanceof ApiRequestError&&[401,403,404].includes(e.status)
 useEffect(()=>{
  if(!conversationId){
   ++generation.current
   inFlight.current=null
   shown.current=null
   setItems([]);setCursor(null);setReady(false);setError(false)
   return
  }
  // Live events may arrive faster than the first page. Apply that page
  // before one trailing refresh, without reusing it across access scopes.
  if(inFlight.current&&shown.current?.conversationId===conversationId&&shown.current.scope===scope){
   inFlight.current.again=true
   return
  }
  const read={again:false}
  inFlight.current=read
  const current=++generation.current
  // A new read supersedes any continuation still in flight: it can no longer
  // apply its page or hold the button disabled.
  more.current=false;setLoadingMore(false);setMoreError(false);setReady(false)
  // Another conversation or scope (Space, permission) never shows the previous one's work.
  if(shown.current&&(shown.current.conversationId!==conversationId||shown.current.scope!==scope)){setItems([]);setCursor(null)}
  shown.current={conversationId,scope}
  // Async so that even a synchronous client failure is a reported read failure,
  // never an error that takes the conversation down with it.
  void (async()=>agentWorkspacesApi.conversationChanges(conversationId,{},scope))().then(page=>{if(current===generation.current){setItems(page.items);setConfirmed(busy);setCursor(page.next_cursor);setError(false);setReady(true)}})
   .catch(e=>{if(current!==generation.current||scope.signal?.aborted)return
    if(refused(e)){setItems([]);setCursor(null);setError(false)}else setError(true)})
   .finally(()=>{
    if(inFlight.current!==read)return
    inFlight.current=null
    if(read.again&&!scope.signal?.aborted)refresh()
   })
 },[conversationId,refreshToken,reload,scope,refresh,busy])
 async function loadMore(){
  if(!conversationId||!cursor||!ready||more.current)return
  const current=generation.current;more.current=true;setLoadingMore(true);setMoreError(false)
  try{const page=await agentWorkspacesApi.conversationChanges(conversationId,{cursor},scope);if(current!==generation.current)return
   setItems(held=>[...held,...page.items.filter(item=>!held.some(h=>h.change.change_set_id===item.change.change_set_id))]);setCursor(page.next_cursor)}
  catch(e){if(current!==generation.current)return;if(refused(e)){setItems([]);setCursor(null)}else setMoreError(true)}
  finally{if(current===generation.current){more.current=false;setLoadingMore(false)}}
 }
 const currentScope=shown.current?.conversationId===conversationId&&shown.current.scope===scope
 const {remaining,sessionMerges}=planPendingWork(currentScope?items:[],presented)
 // Later pages may still hold unfinished work even when all of this one is
 // already shown above: continue to it rather than reporting nothing.
 const exhausted=ready&&!remaining.length&&Boolean(cursor)&&!loadingMore&&!moreError&&!error
 useEffect(()=>{if(exhausted)void loadMore()},[exhausted,cursor])
 const progress=remaining.flatMap(({change})=>{const key=!change.cleanup_only&&workspaceIntegrationProgressKey(change);return key?[key]:[]})
 usePeriodicRefresh(refresh,3000,progress.length>0&&(ready||error)&&!loadingMore)
 return {sessionMerges:error?undefined:sessionMerges,remaining,progress,busy,confirmed,
  error,refresh,ready,cursor,loadingMore,loadMore,moreError}
}

export function ConversationPendingWork({work,agentName}:{work:ReturnType<typeof useConversationPendingWork>;agentName:(agentId:string|null)=>string|undefined}){
 const {t}=useAppTranslation()
 const {remaining,progress,busy,confirmed,error,refresh,ready,cursor,loadingMore,loadMore,moreError}=work
 if(error)return <p role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">{t('agent_workspaces_ui.turn_summary.pending_read_failed')}<Button size="sm" variant="ghost" onClick={refresh}>{t('workspace_ui.execution.refresh')}</Button></p>
 if(!remaining.length&&!(cursor&&moreError))return null
 const pending=remaining.filter(item=>!item.change.cleanup_only)
 const cleanup=remaining.some(item=>item.change.cleanup_only)
 const attention=new Set(pending.flatMap(({change})=>{
  const key=workspaceIntegrationAttentionKey(change)??(change.state==='blocked'||change.lifecycle?.phase==='blocked'?'agent_workspaces_ui.turn_summary.status.attention':null)
  return key?[key]:[]
 }))
 const entries=remaining.map(item=>({change:item.change,runId:item.run.id,runSucceeded:item.run.status==='succeeded',runActive:workspaceRunActive(item.run.status)
  ||busy?.has(item.change.change_set_id)||confirmed!==busy,agentLabel:agentName(item.run.agent_id)}))
 // A follow-up chat can leave an empty open batch alongside the failed one.
 const primary=cursor?undefined:primaryMergeChange(entries.filter(({change:c})=>c.state!=='open'||!c.base_commit||c.base_commit!==c.source_commit))
 return <div className="flex w-full min-w-0 flex-wrap items-center has-[>details[open]]:items-start gap-x-3 gap-y-1 rounded-md border border-border bg-muted/20 px-2.5 py-1.5 text-xs">
 <details className="min-w-0 flex-1 basis-48" data-testid="conversation-pending-work">
  <summary className="flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-1.5 [&::-webkit-details-marker]:hidden">
   <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true"/>
   <span className="min-w-0 flex-1 basis-36 font-medium">{cleanup&&!pending.length?t('agent_workspaces_ui.turn_summary.cleanup_attention'):t(cursor?'agent_workspaces_ui.turn_summary.pending_title_more':'agent_workspaces_ui.turn_summary.pending_title',{count:pending.length})}</span>
   {cleanup&&pending.length>0&&<Badge variant="warning" role="status">{t('agent_workspaces_ui.turn_summary.cleanup_attention')}</Badge>}
   {[...new Set(progress)].map(key=><Badge key={key} variant="muted" role="status">{t(key)}</Badge>)}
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
