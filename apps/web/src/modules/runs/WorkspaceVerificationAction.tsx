import type {ConversationMergeMode,WorkspaceChangeView} from '@rainver/protocol'
import {Select} from '../../components/ui/select'
import {useEffect,useRef,useState} from 'react'
import {callOperation,queryOperation,roomsApi,agentsApi} from '../../api/client'
import {ApiRequestError,refusalCode} from '../../api/transport'
import {Button} from '../../components/ui/button'
import {useConversationScope} from '../conversation/ConversationScope'
import {useAppTranslation} from '../../i18n'
import {errMsg} from '../../lib/utils'

export function WorkspaceVerificationAction({integrationId,changeSetId,onRetried,label,options}:{options?:WorkspaceChangeView['merge_options'];integrationId?:string;changeSetId?:string;onRetried?:()=>void;label?:string}){
 const {t}=useAppTranslation(),scope=useConversationScope(),[busy,setBusy]=useState(false),[sent,setSent]=useState<'queued'|'working'|'done'|null>(null),[error,setError]=useState<string|null>(null)
 const generation=useRef(0),command=useRef<{conversation:string;room:string|null;agent:string;message:string;key:string}|null>(null)
 const [mode,setMode]=useState<ConversationMergeMode>()
 const selected=options&&mode&&(mode==='quick'||options[mode])?mode:options?.default_mode
 const inherited=options?.default_mode==='inherit'
 const background=useRef<{mode?:ConversationMergeMode;revision:number;summary:string;key:string}|null>(null)
 useEffect(()=>{++generation.current;setBusy(false);setSent(null);setError(null);setMode(undefined);command.current=null;background.current=null;return()=>{++generation.current}},[integrationId,changeSetId,scope])
 async function retry(){
  const current=generation.current,valid=()=>current===generation.current&&!scope.signal?.aborted
  const waitingReview=t('workspace_ui.execution.background_merge_waiting_review')
  setBusy(true);setError(null)
  try{
   if(changeSetId){
    if(!background.current){
     const read=await queryOperation('workspace.change.get',{change_set_id:changeSetId},scope)
     if(!valid())return
     if('error' in read)throw new Error(read.error.message)
     if(read.status!=='succeeded')throw new Error(t('workspace_ui.execution.approval_pending'))
     if(read.data.verification_pause){
      onRetried?.()
      throw new Error(read.data.verification_pause==='review_required'?waitingReview:t('agent_workspaces_ui.integration_status.needs_attention'))
     }
     if(!read.data.can_retry){
      if(['ready','integrating'].includes(read.data.state)){setSent('working');onRetried?.();return}
      if(['integrated','no_changes'].includes(read.data.state)){setSent('done');onRetried?.();return}
      throw new Error(t('workspace_ui.execution.agent_verify_unavailable'))
     }
     background.current={mode:selected==='inherit'?undefined:selected,revision:read.data.revision,summary:t('workspace_ui.execution.background_merge_summary'),key:crypto.randomUUID()}
    }
    const request=background.current
    const result=await callOperation('workspace.change.complete',{
     change_set_id:changeSetId,expected_revision:request.revision,summary:request.summary,background:true,...(request.mode?{merge_mode:request.mode}:{}),
    },request.key,scope)
    if(!valid())return
    background.current=null
    if('error' in result){onRetried?.();throw new Error(result.error.metadata?.code==='run_waiting_for_review'?waitingReview:result.error.message)}
    if(result.status!=='succeeded')throw new Error(t('workspace_ui.execution.approval_pending'))
    setSent('queued');onRetried?.()
    return
   }
   if(!command.current){
    const read=await queryOperation('workspace.integration.verification.get',{integration_id:integrationId!},scope)
    if(!valid())return
    if('error' in read)throw new Error(read.error.message)
    if(read.status!=='succeeded')throw new Error(t('workspace_ui.execution.approval_pending'))
    if(!read.data.can_retry){
     if(['queued','rebasing','resolving','verifying','waiting_local_changes'].includes(read.data.integration_status??'')){setSent('working');return}
     if(['merged','no_changes'].includes(read.data.integration_status??'')){setSent('done');return}
     throw new Error(t('workspace_ui.execution.agent_verify_unavailable'))
    }
    if(!read.data.conversation_id||!read.data.agent_id)throw new Error(t('workspace_ui.execution.agent_verify_unavailable'))
    command.current={conversation:read.data.conversation_id,room:read.data.room_id??null,agent:read.data.agent_id,key:crypto.randomUUID(),message:t('workspace_ui.execution.agent_verify_request',{folder:read.data.folder_name,commit:read.data.source_commit?.slice(0,8)??''})}
   }
   const pending=command.current,options={...scope,idempotencyKey:pending.key}
   const accepted=()=>{if(valid()){command.current=null;setSent('queued');onRetried?.()}}
   if(pending.room){await roomsApi.sendMessage(pending.room,pending.conversation,{content:pending.message,routing_mode:'direct',recipient_segments:[{recipient_agent_ids:[pending.agent],content:pending.message}],queue:true,backends:[]},options);accepted()}
   else await agentsApi.chat(pending.agent,{message:pending.message,session_id:pending.conversation},{...options,onAccepted:accepted})
  }catch(e){
   if(valid()){
    if(changeSetId&&e instanceof ApiRequestError&&e.status>=400&&e.status<500){background.current=null;onRetried?.()}
    setError(refusalCode(e)==='run_waiting_for_review'?waitingReview:errMsg(e))
   }
  }
  finally{if(valid())setBusy(false)}
 }
 return <div className="min-w-0 space-y-2">
  <div className="flex flex-wrap items-center gap-1.5">
  {options&&selected&&<Select size="sm" variant="ghost" className="w-auto" wrapLabels ariaLabel={t('workspace_ui.execution.merge_policy.this_merge')}
   disabled={busy||sent!==null||Boolean(background.current)} value={selected} onChange={v=>setMode(v==='inherit'?undefined:v as ConversationMergeMode)}
   options={[
    ...(inherited?[{value:'inherit',label:t('workspace_ui.execution.merge_policy.folder_default')}]:[]),
    {value:'quick',label:t('workspace_ui.execution.merge_policy.quick'),description:t('workspace_ui.execution.merge_policy.quick_hint')},
    ...(['affected','full'] as const).filter(v=>options[v]).map(value=>({value,label:t(`workspace_ui.execution.merge_policy.${value}`)})),
   ]}/>}
  <Button size="sm" variant="outline" disabled={busy||sent!==null} onClick={()=>void retry()}>{busy?t('workspace_ui.execution.agent_verify_busy'):label??t('workspace_ui.execution.agent_verify')}</Button>
  </div>
  {options?.after_merge&&selected!=='full'&&!sent&&<p className="text-xs text-muted-foreground">{t('workspace_ui.execution.merge_policy.after_hint')}</p>}
  {sent&&<p role="status" className="text-xs text-muted-foreground">{t(changeSetId&&sent!=='done'?'workspace_ui.execution.background_merge_queued':`workspace_ui.execution.agent_verify_${sent}`)}</p>}
  {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
 </div>
}
