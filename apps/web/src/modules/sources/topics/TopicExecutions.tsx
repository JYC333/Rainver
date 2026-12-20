import type {SourceGoalDetail} from '@rainver/protocol'
import {StatusBadge} from '../../../components/ui/badge'
import {useAppTranslation} from '../../../i18n'
import {formatDateTime} from '../../../i18n/format'
import {isChannelTopic} from './topicTitle'

/** A Channel topic has no collection audits: its checks are its Source's own scans, of which the server's follow
 * state reports only the latest finished one (`channelFollowState.ts`). That one is shown as it is, never a history. */
function ChannelLatestCheck({state}:{state:NonNullable<SourceGoalDetail['goal']['follow_state']>}){
 const {t}=useAppTranslation()
 const r=state.results
 const inFlight=(state.collections?.queued??0)+(state.collections?.running??0)>0
 const finished=r.last_outcome!=='never'&&!!r.last_checked_at
 return <section aria-labelledby="topic-executions" className="space-y-3"><h2 id="topic-executions" className="text-sm font-semibold">{t('topics.channel.latestCheck')}</h2>
  {inFlight&&<p className="text-sm text-muted-foreground">{t('topics.channel.checkingNow')}</p>}
  {finished?<div className="min-w-0 space-y-2 rounded-md border border-border p-3 text-sm">
   <div className="flex flex-wrap items-center justify-between gap-2"><span>{formatDateTime(r.last_checked_at!)}</span><StatusBadge status={r.last_outcome==='failed'?'failed':'succeeded'} label={t(`topics.auditStatus.${r.last_outcome==='failed'?'failed':'succeeded'}`)}/></div>
   <p className="break-words">{t(`topics.lastOutcome.${r.last_outcome}`,{count:r.last_new_items??0})}</p>
   {r.last_outcome==='failed'&&r.last_success_at&&<p className="text-xs text-muted-foreground">{t('topics.channel.lastSuccessAt',{time:formatDateTime(r.last_success_at)})}</p>}
  </div>:!inFlight&&<p className="text-sm text-muted-foreground">{t('topics.channel.noCheck')}</p>}
  <p className="text-xs text-muted-foreground">{t('topics.channel.latestOnly')}</p>
 </section>
}

/** Use the authorized collection audits, not planning turns or assumed results. */
export function TopicExecutions({detail}:{detail:SourceGoalDetail}){
 const {t}=useAppTranslation()
 const state=detail.goal.follow_state
 if(state&&isChannelTopic(detail.goal)&&!detail.runs.length)return <ChannelLatestCheck state={state}/>
 const entry=(r:SourceGoalDetail['runs'][number],i:number)=>{
   const binding=detail.bindings.find(b=>b.id===r.binding_id)
   const readable=binding&&!('unavailable'in binding)
   const result=readable&&r.result_json&&typeof r.result_json==='object'&&!Array.isArray(r.result_json)?r.result_json as Record<string,unknown>:null
   const time=typeof r.started_at==='string'?r.started_at:null
   return <li key={String(r.id??i)} className="min-w-0 space-y-2 rounded-md border border-border p-3 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2"><span>{time?formatDateTime(time):t('topics.never')}</span><StatusBadge status={String(r.status??'unknown')} label={t(`topics.auditStatus.${r.status}`,{defaultValue:t('topics.auditUnknown')})}/></div>
    <p className="break-words">{readable?binding.spec_json.reason:t('topics.unavailableSource')}</p>
    {typeof result?.goal_items_new==='number'&&<p className="text-xs text-muted-foreground">{t('topics.collectedNew',{count:result.goal_items_new})}</p>}
   </li>
 }
 return <section aria-labelledby="topic-executions" className="space-y-3"><h2 id="topic-executions" className="text-sm font-semibold">{t('topics.executions')}</h2>
  {!detail.runs.length?<p className="text-sm text-muted-foreground">{t('topics.noExecutions')}</p>:<ul className="space-y-2">{detail.runs.slice(0,5).map(entry)}</ul>}
  {detail.runs.length>5&&<details><summary className="cursor-pointer text-sm text-muted-foreground">{t('topics.olderChecks',{count:detail.runs.length-5})}</summary><ul className="mt-3 space-y-2">{detail.runs.slice(5).map(entry)}</ul></details>}

 </section>
}
