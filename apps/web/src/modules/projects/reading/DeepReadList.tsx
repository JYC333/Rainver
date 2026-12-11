import {registerInMemoryResidue,sessionEpoch} from '../../../lib/sessionResidue'
import {useEffect,useRef,useState} from 'react'
import {useLocation,useSearchParams} from 'react-router-dom'
import {projectReadingApi} from '../../../api/client'
import {Button} from '../../../components/ui/button'
import {Card} from '../../../components/ui/card'
import {SpaceLink} from '../../../core/spaceNav'
import {useAppTranslation} from '../../../i18n'
import {formatDateTime,formatNumber} from '../../../i18n/format'
import {useReadingAction,useReadingResource} from './useReadingResource'
import {ReadingFeedback} from './ReadingFeedback'
import {DeepReadRequest,type DeepOperation,type DeepReadPurpose} from './DeepReadRequest'
import {projectReaderHref} from '../../library/readingLinks'
const ACTIVE=['pending','queued','running','cancelling','settling','waiting_for_dependency','waiting_for_review']
export function DeepReadList({active,space,project,user,refused,verified,missingCancel,onMissingCancel,onCancelRestored,onHistoricalRefused,onHistoricalRestored}:{active:boolean;space:string;project:string;user:string;refused:ReadonlyMap<string,boolean>;verified:ReadonlyMap<string,DeepReadPurpose>;missingCancel:ReadonlySet<string>;onMissingCancel:(id:string)=>void;onCancelRestored:(id:string)=>void;onHistoricalRefused:(id:string,conflict:boolean)=>void;onHistoricalRestored:(id:string,purpose:DeepReadPurpose)=>void}){
 const {t}=useAppTranslation();const {pathname,search}=useLocation();const back=pathname.replace(/^\/spaces\/[^/]+/,'')+search
 const [params,setParams]=useSearchParams();const raw=params.get('ops_offset')??'0';const offset=/^(?:[0-9]{1,4}|10000)$/.test(raw)?Number(raw):0
 const setOffset=(value:number|((n:number)=>number))=>{const next=new URLSearchParams(params),n=typeof value==='function'?value(offset):value;if(n)next.set('ops_offset',String(n));else next.delete('ops_offset');setParams(next)}
 const [request,setRequest]=useState<{op:DeepOperation;rerun?:boolean;fresh?:boolean}|null>(null)
 const visit=useRef({offset,active,generation:0})
 if(visit.current.offset!==offset||visit.current.active!==active)visit.current={offset,active,generation:visit.current.generation+1}
 const read=useReadingResource(active?`${space}:${project}:${visit.current.generation}`:null,signal=>projectReadingApi.operations(space,project,offset,{signal}),{pollWhile:data=>active&&data.items.some(op=>ACTIVE.includes(op.status))})
 const [unverified,setUnverified]=useState<ReadonlyMap<string,number>>(()=>new Map())
 const hidden=(id:string)=>read.readRevision<(unverified.get(id)??-1)
 const historicalRefused=(id:string,conflict:boolean,status?:number)=>{
  onHistoricalRefused(id,conflict)
  if(status===404){
   const revision=read.reloadWithRevision()
   setUnverified(previous=>new Map(previous).set(id,revision))
  }
 }
 const purposeCheck=useReadingAction()
 const checkPurpose=(op:DeepOperation)=>{
  let verifiedPurpose:DeepReadPurpose|undefined
  void purposeCheck.run(async()=>{
   const ref=op.following
   if(!ref)throw new Error(t('projectReading.previousPurposeUnavailable'))
   const purposes=await projectReadingApi.purposes(space,project,op.item_id,{following:ref})
   verifiedPurpose=purposes.choices.find(choice=>choice.goal_id===ref.goal_id&&choice.version_id===ref.version_id&&choice.connection_id===ref.connection_id)
   if(!verifiedPurpose)throw new Error(t(purposes.truncated?'projectReading.previousPurposeUnconfirmed':'projectReading.previousPurposeUnavailable'))
  },()=>{if(verifiedPurpose)onHistoricalRestored(op.id,verifiedPurpose)})
 }
 const [knownActive,setKnownActive]=useState<string[]>([])
 const hasHistory=useRef(false);hasHistory.current=!!read.data
 const references=useRef(new Map<string,number>())
 const pending=useRef(new Set<string>())
 const [cancelling,setCancelling]=useState<ReadonlySet<string>>(new Set())
 const [feedback,setFeedback]=useState<ReadonlyMap<string,{offset:number;reference?:number;error?:unknown;requested?:boolean}>>(new Map())
 useEffect(()=>{
  const clear=()=>{references.current.clear();pending.current=new Set();setCancelling(new Set());setFeedback(new Map());setKnownActive([]);setUnverified(new Map())}
  const unregister=registerInMemoryResidue(clear)
  return()=>{unregister();pending.current=new Set()}
 },[])
 useEffect(()=>{
  if(!read.data)return
  const ids=read.data.items.filter(op=>ACTIVE.includes(op.status)).map(op=>op.id)
  for(const id of ids)if(!references.current.has(id))references.current.set(id,references.current.size+1)
  setKnownActive(ids)
 },[read.data])
 useEffect(()=>{setKnownActive([]);setRequest(null);setUnverified(new Map());setFeedback(new Map())},[offset])
 useEffect(()=>{if(!active){setKnownActive([]);setRequest(null);setFeedback(new Map())}},[active])
 const cancel=async(id:string,fallback:boolean)=>{
  const requests=pending.current,epoch=sessionEpoch()
  const origin=visit.current
  const reference=fallback?references.current.get(id):undefined
  if(requests.has(id)||missingCancel.has(id))return
  const active=()=>pending.current===requests&&sessionEpoch()===epoch
  requests.add(id)
  setCancelling(new Set(requests))
  setFeedback(current=>{const next=new Map(current);next.delete(id);return next})
  try{
   await projectReadingApi.cancel(space,project,id)
   if(!active())return
   if(fallback){
    setKnownActive(ids=>ids.filter(x=>x!==id))
    if(visit.current===origin)setFeedback(current=>new Map(current).set(id,{offset,reference,requested:true}))
   }
   if(!fallback||hasHistory.current)read.reload()
  }catch(error){
   if(!active())return
   const status=(error as {status?:number})?.status
   if(status===404){
    onMissingCancel(id)
   }
   if(visit.current===origin)setFeedback(current=>new Map(current).set(id,{offset,reference,error}))
   if(status===404||(!fallback&&(status===401||status===403)))read.reload()
  }finally{
   if(active()){
    requests.delete(id)
    setCancelling(new Set(requests))
   }
  }
 }
 const cancellationCheck=useReadingAction()
 const checkCancellation=(id:string,reference?:number)=>{
  const origin=visit.current
  void cancellationCheck.run(async()=>{
   const result=await projectReadingApi.cancelEligibility(space,project,id)
   if(!result.can_request_cancel)throw new Error(t('projectReading.cancellationUnavailable'))
  },()=>{
   onCancelRestored(id)
   if(visit.current===origin)setFeedback(current=>{const next=new Map(current);next.delete(id);return next})
  },{onFailure:error=>{
   if(visit.current===origin)setFeedback(current=>new Map(current).set(id,{offset,reference,error}))
  }})
 }

 return <section className="space-y-4" aria-label={t('projectReading.deep')}><p className="text-sm text-muted-foreground">{t('projectReading.privateHint')}</p>{read.data&&<p className="text-xs text-muted-foreground">{t('projectReading.deepLimits',{attempts:formatNumber(read.data.limits.attemptsPerInput),seconds:formatNumber(read.data.limits.runSeconds)})}</p>}<Button variant="ghost" size="sm" onClick={read.reload}>{t('reading.refresh')}</Button><ReadingFeedback error={read.error} loading={read.loading} retry={read.reload}/><ReadingFeedback error={purposeCheck.error}/>
 {[403,404].includes((read.error as {status?:number})?.status??0)&&knownActive.length>0&&<Card className="space-y-2 p-4 text-sm">
 {knownActive.some(id=>!missingCancel.has(id))&&<p>{t('projectReading.cancelWithoutContent')}</p>}
 {knownActive.map(id=>{
  const reference=references.current.get(id)!
  const number=formatNumber(reference)
  return <div key={id} role="group" aria-labelledby={`cancel-label-${id}`} className="flex items-center gap-2">
   <span id={`cancel-label-${id}`}>{t('projectReading.cancellationReference',{number})}</span>
   {missingCancel.has(id)
    ? <Button size="sm" variant="outline" aria-label={t('projectReading.checkNumberedCancellation',{number})} disabled={cancellationCheck.busy} onClick={()=>checkCancellation(id,reference)}>{t('projectReading.checkCancellation')}</Button>
    : <Button size="sm" variant="outline" aria-label={t('projectReading.cancelNumberedRequest',{number})} disabled={cancelling.has(id)} onClick={()=>void cancel(id,true)}>{t('briefing.cancel')}</Button>}
  </div>
 })}
 </Card>}
 {Array.from(feedback,([id,result])=>{
  if(result.offset!==offset)return null
  const label=result.reference===undefined?undefined:t('projectReading.cancellationReference',{number:formatNumber(result.reference)})
  return result.requested?<p key={id} role="status" className="text-sm text-muted-foreground">{label&&<strong className="mr-2">{label}{": "}</strong>}{t('projectReading.cancelRequested')}</p>:<ReadingFeedback key={id} label={label} error={result.error}/>
 })}
 {!read.loading&&read.data?.items.length===0&&<Card className="p-5 text-sm"><p>{t(offset ? 'projectReading.noDeepOnPage' : 'projectReading.noDeep')}</p>
 {offset > 0 && <Button variant="outline" size="sm" className="mt-3" onClick={() => setOffset(0)}>{t('projectReading.firstDeepPage')}</Button>}</Card>}
 {read.data?.items.filter(op=>!hidden(op.id)).map(op=><Card key={op.id} className="space-y-3 p-4"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-sm font-semibold">{!op.withheld&&op.title&&<span className="block break-words">{op.title}</span>}{t('projectReading.reportVersion',{version:op.generation})}</h2><time className="text-xs text-muted-foreground">{formatDateTime(op.created_at)}</time></div>{!op.withheld&&<p className="text-sm">{t('projectReading.purpose')}: {op.purpose_version_id?op.purpose_label??t('projectReading.frozenPurposeUnavailable'):t('projectReading.ordinaryPurpose')}</p>}<p className="text-sm" role="status">{t(`projectReading.status.${op.status}`,{defaultValue:op.status})}{op.withheld&&` · ${t('projectReading.withheld')}`}</p>{!op.withheld&&op.error&&<p className="text-sm text-muted-foreground">{t('projectReading.failedHint')}</p>}
 <div className="flex flex-wrap gap-2">{op.report&&!op.withheld&&<><Button variant="outline" size="sm" asChild><SpaceLink to={projectReaderHref(project,op.item_id,back,op.report.snapshot_id)}>{t('projectReading.openReport')}</SpaceLink></Button><Button variant="ghost" size="sm" asChild><SpaceLink to={projectReaderHref(project,op.item_id,back,op.original?.snapshot_id)}>{t(op.original?'projectReading.openOriginal':'projectReading.currentDocument')}</SpaceLink></Button></>}
 {ACTIVE.includes(op.status)&&!missingCancel.has(op.id)&&<Button variant="outline" size="sm" disabled={read.loading||cancelling.has(op.id)||op.status==='cancelling'||op.status==='settling'} onClick={()=>void cancel(op.id,false)}>{t('briefing.cancel')}</Button>}
 {ACTIVE.includes(op.status)&&op.status!=='cancelling'&&op.status!=='settling'&&missingCancel.has(op.id)&&<Button variant="outline" size="sm" disabled={read.loading||cancellationCheck.busy} onClick={()=>checkCancellation(op.id)}>{t('projectReading.checkCancellation')}</Button>}
 {!op.withheld&&['failed','cancelled','completed'].includes(op.status)&&op.generation<3&&!refused.has(op.id)&&<Button variant="ghost" size="sm" onClick={()=>setRequest({op,rerun:op.status==='completed'})}>{t(op.status==='completed'?'projectReading.rerun':'reading.retry')}</Button>}
 {!op.withheld&&['failed','cancelled','completed'].includes(op.status)&&(op.generation>=3||refused.has(op.id))&&<Button variant="ghost" size="sm" onClick={()=>setRequest({op,fresh:true})}>{t('projectReading.newRequest')}</Button>}
 {!op.withheld&&op.generation<3&&op.following&&refused.get(op.id)===true&&<Button variant="outline" size="sm" disabled={purposeCheck.busy} onClick={()=>checkPurpose(op)}>{t('projectReading.checkPreviousPurpose')}</Button>}
 </div>{!op.withheld&&!op.original&&<p className="text-xs text-muted-foreground">{t('projectReading.originalUnknown')}</p>}{!op.withheld&&op.effective_run_seconds&&<p className="text-xs text-muted-foreground">{t('projectReading.effectiveTime',{seconds:formatNumber(op.effective_run_seconds)})}</p>}{op.source_configuration_changed&&<p className="text-xs text-muted-foreground">{t('projectReading.configChanged')}</p>}</Card>)}
 <div className="flex gap-2"><Button variant="outline" size="sm" disabled={!offset||read.loading} onClick={()=>setOffset(n=>Math.max(0,n-25))}>{t('reading.previousItem')}</Button><Button variant="outline" size="sm" disabled={read.data?.next_offset==null||read.loading} onClick={()=>setOffset(read.data!.next_offset!)}>{t('reading.nextItem')}</Button></div>
 {request&&<DeepReadRequest space={space} project={project} user={user} item={request.op.item_id} previous={request.fresh?undefined:request.op} rerun={request.rerun} verifiedPurpose={request.fresh?undefined:verified.get(request.op.id)} allowNew={!hidden(request.op.id)&&!!read.data?.items.some(op=>op.id===request.op.id&&!op.withheld)} onHistoricalRefused={historicalRefused} onMaterialMissing={()=>historicalRefused(request.op.id,false,404)} onClose={()=>setRequest(null)} onStarted={()=>{setRequest(null);read.reload()}}/>}
 </section>
}
