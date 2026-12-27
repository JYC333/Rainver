import {useEffect,useRef,useState} from 'react'
import {WorkspaceQuarantineReviewSchema,type WorkspaceChangeView} from '@rainver/protocol'
import {callOperation} from '../../api/client'
import {Button} from '../../components/ui/button'
import {useAppTranslation} from '../../i18n'
import {formatDateTime} from '../../i18n/format'
import {errMsg} from '../../lib/utils'
import {useConversationScope} from '../conversation/ConversationScope'

type Action='recover'|'restore_quarantine'|'cleanup_quarantine'
export function checkpointPaused(change:WorkspaceChangeView){
 return (change.integration_detail?.checkpoint_recovery as {proof_paused?:boolean}|undefined)?.proof_paused===true
}

export function WorkspaceRecoveryControls({change,paused,showFolder,onChanged}:{
 change:WorkspaceChangeView;paused:boolean;showFolder:boolean;onChanged:()=>void
}){
 const {t}=useAppTranslation(),scope=useConversationScope()
 const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('')
 const [confirm,setConfirm]=useState<{action:Action;token:string;revision:number}|null>(null)
 const command=useRef<{fingerprint:string;key:string}|null>(null)
 const review=WorkspaceQuarantineReviewSchema.safeParse(change.inventory?.quarantine_review).data
 const op=change.inventory?.quarantine_operation as {state?:string;action?:string;token?:string;generation?:number}|undefined
 const operation=op?.generation===change.generation?op:undefined
 const waiting=operation?.state==='pending'
 const refresh=useRef(onChanged)
 refresh.current=onChanged
 useEffect(()=>{
  if(!waiting||!showFolder)return
  const timer=setInterval(()=>refresh.current(),3000)
  return ()=>clearInterval(timer)
 },[waiting,showFolder])
 const folder=showFolder&&review&&Number(change.inventory?.quarantined_whole)>0?review:null
 const restored=showFolder&&operation?.state==='done'&&operation.action==='restore_quarantine'
 if(!paused&&!folder&&!restored&&!(showFolder&&waiting))return null
 const pending=confirm&&confirm.token===folder?.token&&confirm.revision===change.revision?confirm.action:null
 async function run(action:Action){
  if(!change.can_manage||busy||waiting||action!=='recover'&&(!folder||pending!==action))return
  setBusy(true);setError('')
  const input={change_set_id:change.change_set_id,action,expected_revision:change.revision,
   ...(action!=='recover'?{quarantine_token:folder!.token}:{})}
  const fingerprint=JSON.stringify(input)
  if(command.current?.fingerprint!==fingerprint)command.current={fingerprint,key:crypto.randomUUID()}
  try{
   const result=await callOperation('workspace.retention.update',input,command.current.key,scope)
   if(scope.signal?.aborted)return
   if('error' in result)throw new Error(result.error.message)
   command.current=null;setConfirm(null);setOpen(false);onChanged()
  }catch(e){if(!scope.signal?.aborted){setError(errMsg(e));setConfirm(null);onChanged()}}
  finally{setBusy(false)}
 }
 return <div className="min-w-0 space-y-2 text-sm">
  {paused&&<p role="status">{t(folder?'workspace_ui.execution.retention.proof_paused':'workspace_ui.execution.retention.proof_retry')}</p>}
  {waiting&&<p role="status">{t('workspace_ui.execution.retention.review_pending')}</p>}
  {restored&&<p role="status" className="break-words">{t('workspace_ui.execution.retention.review_restored',{id:operation.token?.slice(0,12)})}</p>}
  {folder&&operation?.state==='failed'&&<p role="alert">{t('workspace_ui.execution.retention.review_failed')}</p>}
  {error&&<p role="alert" className="break-words text-destructive">{error}</p>}
  <div className="flex flex-wrap gap-2">
   {folder&&<Button variant="outline" size="default" aria-expanded={open} onClick={()=>{setOpen(!open);setConfirm(null)}}>{t('workspace_ui.execution.retention.inspect_folder')}</Button>}
   {paused&&change.can_manage&&<Button variant="outline" size="default" disabled={busy||waiting} onClick={()=>void run('recover')}>{t('workspace_ui.execution.retention.retry_checkpoint')}</Button>}
  </div>
  {open&&folder&&<div className="space-y-2 border-l-2 border-border pl-3">
   <p className="text-xs text-muted-foreground">{t('workspace_ui.execution.retention.folder_info',{time:formatDateTime(folder.created_at),files:folder.verified_files})}</p>
   <p>{t(folder.status==='duplicate'?'workspace_ui.execution.retention.verified_folder':'workspace_ui.execution.retention.unknown_folder')}</p>
   {pending&&<p role="status">{t(pending==='cleanup_quarantine'?'workspace_ui.execution.retention.confirm_clean':'workspace_ui.execution.retention.confirm_restore')}</p>}
   {change.can_manage&&<div className="flex flex-wrap gap-2">
    {pending?<><Button size="default" variant={pending==='cleanup_quarantine'?'destructive':'default'} disabled={busy||waiting} onClick={()=>void run(pending)}>{t(pending==='cleanup_quarantine'?'workspace_ui.execution.retention.delete_folder':'workspace_ui.execution.retention.restore_folder')}</Button>
     <Button size="default" variant="ghost" disabled={busy} onClick={()=>setConfirm(null)}>{t('workspace_ui.execution.cancel')}</Button></>:
     (folder.status==='duplicate'?['cleanup_quarantine','restore_quarantine'] as const:['restore_quarantine'] as const).map(action=>
      <Button key={action} variant="outline" size="default" disabled={busy||waiting} onClick={()=>setConfirm({action,token:folder.token,revision:change.revision})}>{t(action==='cleanup_quarantine'?'workspace_ui.execution.retention.clean_copy':'workspace_ui.execution.retention.recover_copy')}</Button>)}
   </div>}
  </div>}
 </div>
}
