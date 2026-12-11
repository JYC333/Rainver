import {useEffect,useState} from 'react'
import type {ProjectDeepReadOperation,ProjectDeepReadPurposes} from '@rainver/protocol'
import {refusalCode} from '../../../api/transport'
import {projectReadingApi} from '../../../api/client'
import {AgentExecutionPicker,type AgentExecutionSelection} from '../../../components/agents/AgentExecutionPicker'
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription} from '../../../components/ui/dialog'
import {Button} from '../../../components/ui/button'
import {Select} from '../../../components/ui/select'
import {useAppTranslation} from '../../../i18n'
import {useReadingResource,useReadingAction} from './useReadingResource'
import {ReadingFeedback} from './ReadingFeedback'
export type DeepReadPurpose = ProjectDeepReadPurposes['choices'][number]
export type DeepOperation=ProjectDeepReadOperation
const isPurposeConflict = (error: unknown) => refusalCode(error) === 'deep_read_purpose_changed'
const isHistoricalRefusal = (error: unknown) =>
 [403,404].includes((error as {status?:number})?.status ?? 0) || refusalCode(error) === 'deep_read_inputs_changed'
const choiceKey=(c:{goal_id:string;version_id:string;connection_id:string})=>`${c.goal_id}:${c.version_id}:${c.connection_id}`
export function DeepReadRequest({space,project,user,item,previous:initialPrevious,rerun,onClose,onStarted,onHistoricalRefused,verifiedPurpose,allowNew=true,onMaterialMissing}:{space:string;project:string;user:string;item:string;previous?:DeepOperation;rerun?:boolean;onClose:()=>void;onStarted:()=>void;onHistoricalRefused?:(id:string, purposeConflict:boolean,status?:number)=>void;verifiedPurpose?:DeepReadPurpose;allowNew?:boolean;onMaterialMissing?:()=>void}){
 const {t}=useAppTranslation();const action=useReadingAction();const purposes=useReadingResource(`${space}:${project}:${item}`,signal=>projectReadingApi.purposes(space,project,item,{signal}))
 const [previous,setPrevious]=useState(initialPrevious)
 const [purpose,setPurpose]=useState(previous?.following?choiceKey(previous.following):previous?.purpose_version_id??'');const [custom,setCustom]=useState(!!previous?.execution);const [execution,setExecution]=useState<AgentExecutionSelection>(previous?.execution??{agent_id:'',runtime_profile_id:''})
 const [executionValid,setExecutionValid]=useState(false)
 const executionBlocked=custom&&(!execution.agent_id||!execution.runtime_profile_id||!executionValid)
 const [confirmPurpose, setConfirmPurpose] = useState(false)
 const purposeConflict = isPurposeConflict(action.error)
 const listed = purposes.data?.choices ?? []
 const choices = verifiedPurpose && previous && purposes.data?.truncated && !purposeConflict &&
  choiceKey(verifiedPurpose) === purpose && !listed.some(choice=>choiceKey(choice)===purpose)
  ? [...listed, verifiedPurpose] : listed
 const legacy = previous && !previous.following ? choices.filter(choice => choice.version_id === purpose) : []
 const chosen = choices.find(choice => choiceKey(choice) === purpose) ?? (legacy.length === 1 ? legacy[0] : undefined)
 const historicalDenied = !!previous && isHistoricalRefusal(action.error)
 const unavailablePrevious = !!(previous && purpose && (!chosen || purposeConflict || historicalDenied) && !purposes.loading && !purposes.error && purposes.data)
 const frozenFallback = purposes.data?.truncated && !purposeConflict && !historicalDenied ? previous?.following : undefined
 const following = chosen ?? frozenFallback
 const [reusedGeneration, setReusedGeneration] = useState<number | null>(null)
 const executionKey = custom ? JSON.stringify(execution) : null
 useEffect(() => setReusedGeneration(null), [purpose, executionKey])
 const canSubmit = (!!previous || allowNew) && !action.busy && !purposes.loading && !purposes.error && !executionBlocked && !confirmPurpose && !historicalDenied && !(previous && purposeConflict) && (!purpose || !!following)
 const submit = () => {
  if (!canSubmit) return
  let reused: number | undefined
  setReusedGeneration(null)
  void action.run(async()=>{
   const result=await projectReadingApi.start(space,project,item,{...(custom?execution:{}),following:following?{goal_id:following.goal_id,version_id:following.version_id,connection_id:following.connection_id}:null,...(previous?{[rerun?'rerun_of':'retry_of']:previous.id}:{})})

   if(result.status==='needs_consent')throw new Error(t('projectReading.needsConsent'))
   if(!result.processing_id)throw new Error(t('projectReading.setup'))
   reused = result.reused_generation
  },()=>{if(reused === undefined) onStarted();else setReusedGeneration(reused)}, {
   onFailure: error => {
    const conflict = isPurposeConflict(error)
    if (previous && (conflict || isHistoricalRefusal(error))) onHistoricalRefused?.(previous.id, conflict, (error as {status?:number})?.status)
    if (!previous && (error as {status?:number})?.status === 404) {
     onMaterialMissing?.()
     purposes.reload()
    }
    if (conflict) {
     if (!previous) setConfirmPurpose(true)
     purposes.reload()
    }
   },
  })
 }
 return <Dialog open onOpenChange={v=>{if(!v&&!action.busy)onClose()}}><DialogContent className="reading-touch max-h-[90dvh] overflow-y-auto"><DialogHeader><DialogTitle>{t('projectReading.request')}</DialogTitle><DialogDescription>{t('projectReading.privateHint')}</DialogDescription></DialogHeader>
  <ReadingFeedback error={purposes.error} loading={purposes.loading} retry={purposes.reload}/>
  <ReadingFeedback error={action.error} retry={canSubmit && !isPurposeConflict(action.error) ? submit : undefined}/>
  {reusedGeneration !== null && <p role="status" className="text-sm">{t(reusedGeneration >= 3 ? 'projectReading.reusedAtLimit' : 'projectReading.reusedRequest')}</p>}
  {allowNew && (unavailablePrevious || historicalDenied) && <div className="space-y-2">
   {!historicalDenied && <p className="text-sm">{t(purposes.data?.truncated && !isPurposeConflict(action.error) ? 'projectReading.previousPurposeUnconfirmed' : 'projectReading.previousPurposeUnavailable')}</p>}
   <Button variant="outline" disabled={action.busy} onClick={()=>{
    setPrevious(undefined)
    setPurpose('')
    setConfirmPurpose(true)
    action.clearError()
   }}>{t('projectReading.newRequest')}</Button>
  </div>}
  <label className="space-y-2 text-sm"><span>{t('projectReading.purpose')}</span><Select disabled={action.busy||purposes.loading||!!purposes.error||!!previous} value={confirmPurpose || unavailablePrevious ? '__confirm__' : purpose} onChange={value=>{setPurpose(value);setConfirmPurpose(false);action.clearError()}} ariaLabel={t('projectReading.purpose')} options={[...(confirmPurpose||unavailablePrevious?[{value:'__confirm__',label:t(unavailablePrevious ? 'projectReading.purposeNotListed' : 'projectReading.purposeChanged'),disabled:true}]:[]),{value:'',label:t('projectReading.ordinaryPurpose')},...choices.map(c=>({value:choiceKey(c),label:c.label}))]}/></label>
  {purposes.data?.truncated&&<p className="text-xs text-muted-foreground">{t('projectReading.purposeBound')}</p>}
  <p className="text-xs text-muted-foreground">{t('projectReading.cost')}</p>
  <details open={custom} onToggle={e=>{if(!action.busy)setCustom(e.currentTarget.open)}}><summary className="cursor-pointer text-sm font-medium">{t('reading.executionSettings')}</summary>{custom&&<div className="mt-3"><AgentExecutionPicker spaceId={space} userId={user} value={execution} onChange={setExecution} onSelectionValidity={setExecutionValid} disabled={action.busy}/></div>}</details>
  <Button disabled={!canSubmit} onClick={submit}>{t(previous?rerun?'projectReading.rerun':'reading.retry':'projectReading.request')}</Button>
 </DialogContent></Dialog>
}
