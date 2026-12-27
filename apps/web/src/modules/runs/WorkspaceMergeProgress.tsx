import {useEffect,useState} from 'react'
import {Check,Circle,LoaderCircle,TriangleAlert} from 'lucide-react'
import type {WorkspaceChangeView,WorkspaceMergeProgress} from '@rainver/protocol'
import {useAppTranslation} from '../../i18n'
import {formatDateTime} from '../../i18n/format'

const KEY='workspace_ui.execution.merge_progress'
/** Without a newer read for this long the times stop: a running clock would claim the merge still moves. */
export const MERGE_CLOCK_STALE_MS=90_000
const branch=(c:WorkspaceChangeView)=>c.target_ref?.replace(/^refs\/heads\//,'')??''
export const mergeInProgress=(c:WorkspaceChangeView)=>Boolean(c.merge_progress&&!c.merge_progress.ended_at)

/** The server's clock, carried on from the last read. The reader's own clock may be wrong and is never compared with it. */
function useServerClock(progress:WorkspaceMergeProgress){
 const [read,setRead]=useState(()=>({as_of:progress.as_of,at:performance.now()})),[,tick]=useState(0)
 if(read.as_of!==progress.as_of)setRead({as_of:progress.as_of,at:performance.now()})
 const active=!progress.ended_at
 useEffect(()=>{
  if(!active)return
  const timer=setInterval(()=>tick(n=>n+1),1000)
  return()=>clearInterval(timer)
 },[active])
 const since=read.as_of===progress.as_of?performance.now()-read.at:0
 return {now:Date.parse(progress.as_of)+Math.min(since,MERGE_CLOCK_STALE_MS),stale:active&&since>=MERGE_CLOCK_STALE_MS}
}
function useDuration(){
 const {t}=useAppTranslation()
 return (from:string,to:string|number)=>{
  const seconds=Math.max(0,Math.round(((typeof to==='number'?to:Date.parse(to))-Date.parse(from))/1000)),h=Math.floor(seconds/3600),m=Math.floor(seconds/60)%60,s=seconds%60
  return h?t(`${KEY}.duration_hours`,{h,m}):m?t(`${KEY}.duration_minutes`,{m,s}):t(`${KEY}.duration_seconds`,{s})
 }
}

/** Beside the collapsed status: how far the checks are and how long it has taken. Kept out of live regions, which would read every second aloud. */
export function WorkspaceMergeElapsed({change}:{change:WorkspaceChangeView}){return change.merge_progress&&mergeInProgress(change)?<Elapsed progress={change.merge_progress}/>:null}
function Elapsed({progress}:{progress:WorkspaceMergeProgress}){
 const {t}=useAppTranslation(),{now,stale}=useServerClock(progress),duration=useDuration()
 const {checks}=progress,verifying=progress.steps.at(-1)?.step==='verify'
 return <span aria-live="off" className="tabular-nums text-muted-foreground" data-testid="merge-elapsed">
  {checks&&verifying&&<>· {t(`${KEY}.checks_short`,{passed:checks.passed,total:checks.kinds.length})} </>}· {stale?t(`${KEY}.stale_short`):duration(progress.clicked_at,now)}
 </span>
}

type StepState='done'|'current'|'stopped'|'next'
const ICON={done:Check,current:LoaderCircle,stopped:TriangleAlert,next:Circle}
const TINT={done:'text-success',current:'text-foreground motion-safe:animate-spin',stopped:'text-warning',next:'text-muted-foreground'}
const SYSTEM_STEPS=['prepare','verify','publish'] as const

/** The steps of the last clicked merge with their times, what it waits for, why it started over and what did not pass. */
export function WorkspaceMergeSteps({change}:{change:WorkspaceChangeView}){return change.merge_progress?<Steps change={change} progress={change.merge_progress}/>:null}
function Steps({change:c,progress}:{change:WorkspaceChangeView;progress:WorkspaceMergeProgress}){
 const {t}=useAppTranslation(),{now,stale}=useServerClock(progress),duration=useDuration()
 const {steps,checks,waiting,recovery,ended_at}=progress,active=!ended_at,current=steps.at(-1)
 const total=duration(progress.clicked_at,ended_at??now)
 if(c.state==='integrated'||c.state==='no_changes')return <p className="text-xs text-muted-foreground" data-testid="merge-steps">
  {t(`${KEY}.took`,{duration:total})}{checks&&c.state==='integrated'&&<> · {t(`${KEY}.checks_passed`,{count:checks.kinds.length})}{checks.reused?` ${t(`${KEY}.checks_reused`,{count:checks.reused})}`:''}</>}
 </p>
 const shown:{step:WorkspaceMergeProgress['steps'][number]['step'];at?:WorkspaceMergeProgress['steps'][number]}[]=steps.filter((s,i)=>s.step!=='queued'||i===steps.length-1).map(at=>({step:at.step,at}))
 // What still follows is known only while the program carries the merge out itself.
 if(active&&steps[0]?.step!=='agent')for(const step of SYSTEM_STEPS)if(!steps.some(s=>s.step===step))shown.push({step})
 const failed=!active&&Array.isArray(c.integration_detail?.checks)?failedCheck(c.integration_detail.checks):null
 return <div className="min-w-0 space-y-1.5 text-xs" data-testid="merge-steps">
  <p className="text-muted-foreground"><span aria-live="off" className="tabular-nums">{t(`${KEY}.${active?'elapsed':'stopped_after'}`,{duration:total})}</span></p>
  <ol className="space-y-1" aria-label={t(`${KEY}.steps_label`)}>
   {shown.map(({step,at})=>{
    const state:StepState=!at?'next':at!==current?'done':active?'current':'stopped',Icon=ICON[state]
    return <li key={step} className={`flex min-w-0 items-start gap-1.5 ${state==='next'?'text-muted-foreground':''}`} aria-current={state==='current'?'step':undefined}>
     <Icon className={`mt-0.5 size-3.5 shrink-0 ${TINT[state]}`} aria-hidden="true"/>
     <span className="min-w-0 flex-1 break-words">
      <span className="sr-only">{t(`${KEY}.step_state.${state}`)} </span>
      {step==='agent'?t(`${KEY}.agent.${progress.agent_reason??'merge'}`):t(`${KEY}.step.${step}`,{target:branch(c)})}
      {step==='verify'&&checks&&<span className="text-muted-foreground"> · {t(`${KEY}.checks_of`,{passed:checks.passed,total:checks.kinds.length})}
       {checks.running_since&&checks.passed<checks.kinds.length&&<> · {t(`${KEY}.check_running`,{position:checks.passed+1,kind:t(`${KEY}.kind.${checks.kinds[checks.passed]}`),duration:duration(checks.running_since,now)})}</>}</span>}
     </span>
     {at&&<span className="shrink-0 tabular-nums text-muted-foreground" aria-live="off">{duration(at.started_at,at.ended_at??ended_at??now)}</span>}
    </li>
   })}
  </ol>
  {waiting&&<p role="status" className="break-words text-warning">{t(`${KEY}.waiting.${waiting.reason}`)} · {t(`${KEY}.waiting_since`,{time:formatDateTime(waiting.since)})}</p>}
  {recovery&&<p role="status" className="break-words text-muted-foreground">{t(`${KEY}.recovery.${recovery.reason}`,{count:recovery.times})}</p>}
  {failed&&<p className="break-words text-warning">{t(`${KEY}.failed_check`,{position:failed.position,kind:t(`${KEY}.kind.${failed.kind}`)})}{failed.summary&&<span className="block break-words text-muted-foreground">{failed.summary}</span>}</p>}
  {stale&&<p role="status" className="break-words text-warning">{t(`${KEY}.stale`,{time:formatDateTime(progress.as_of)})}</p>}
 </div>
}
const KINDS=['command','test','lint','typecheck']
/** The declared command that ended the checks. Its summary is the server's redacted, bounded one. */
function failedCheck(checks:unknown[]):{position:number;kind:string;summary:string|null}|null{
 const commands=checks.filter((c):c is {verifier_type:string;status?:unknown;summary?:unknown}=>typeof c==='object'&&c!==null&&KINDS.includes(String((c as {verifier_type?:unknown}).verifier_type)))
 const at=commands.findIndex(c=>c.status==='failed'||c.status==='error')
 return at<0?null:{position:at+1,kind:commands[at].verifier_type,summary:typeof commands[at].summary==='string'?commands[at].summary:null}
}

/** Shown in the collapsed line too: a known conflict is worth opening the details for. */
export function WorkspaceConflictHint({change}:{change:WorkspaceChangeView}){
 const {t}=useAppTranslation()
 return change.state==='open'&&change.merge_check?.state==='conflict'?<span className="min-w-0 break-words font-medium text-warning">· {t('workspace_ui.execution.merge_check.hint',{target:branch(change)})}</span>:null
}
/** The early conflict check of saved work. It says when it looked and at what; it is never a verification. */
export function WorkspaceMergeCheckStatus({change:c}:{change:WorkspaceChangeView}){
 const {t}=useAppTranslation(),check=c.state==='open'?c.merge_check:null
 if(!check)return null
 const key='workspace_ui.execution.merge_check',known=check.state==='clean'||check.state==='conflict'||check.state==='already_in_target'
 return <div className="min-w-0 space-y-1 text-xs" data-testid="merge-check">
  <p role="status" className={`break-words ${check.state==='conflict'?'text-warning':'text-muted-foreground'}`}>
   <span className="font-medium">{t(`${key}.label`)}</span> {t(`${key}.state.${check.state==='unavailable'&&check.reason==='host_update_required'?'host_update_required':check.state}`,{target:check.target_ref.replace(/^refs\/heads\//,'')})}
   {check.checked_at&&<span className="text-muted-foreground"> · {t(`${key}.checked_at`,{time:formatDateTime(check.checked_at)})}</span>}
  </p>
  {check.conflicted_files.length>0&&<ul className="break-words pl-4 text-muted-foreground">{check.conflicted_files.map(path=><li key={path} className="break-all">{path}</li>)}{check.more_files&&<li>{t(`${key}.more_files`)}</li>}</ul>}
  {known&&<p className="break-words text-muted-foreground">{t(`${key}.note`)}</p>}
 </div>
}
