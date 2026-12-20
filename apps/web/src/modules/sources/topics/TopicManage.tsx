import {useState} from 'react'
import {SpaceLink} from '../../../core/spaceNav'
import type {ScheduleSpec,SourceGoalDetail,SourceGoalFeedbackRequest} from '@rainver/protocol'
import {sourceGoalsApi} from '../../../api/client'
import {Button} from '../../../components/ui/button'
import {Input} from '../../../components/ui/input'
import {Select} from '../../../components/ui/select'
import {useAppTranslation} from '../../../i18n'
import {scheduleRuleText} from '../../../i18n/scheduleRuleText'
import {SourceGoalDeleteButton} from '../SourceGoalDeleteButton'
import {feedbackKey,FREQUENCIES,lifecycleAction} from './followOptions'
import {isChannelTopic} from './topicTitle'

/** Pause/resume/delete and feedback within what the owner confirmed: any check
 * frequency up to the confirmed rate (slowing down never lowers that limit, so
 * it can come back), a rule set in a conversation, excluded words. Faster checks
 * or a larger budget go through a new follow confirmation. A Channel topic has no
 * confirmed follow to tighten (feedback is refused without one): its times and
 * scope belong to its Source monitor, so it points there instead. */
export function TopicManage({goal,spaceId,canManage,canManageTiming=canManage,busy,act,onDeleted}:{goal:SourceGoalDetail['goal'];spaceId:string;canManage:boolean;canManageTiming?:boolean;busy:boolean;act:(action:()=>Promise<unknown>)=>Promise<void>;onDeleted:()=>void}){
 const {t}=useAppTranslation()
 const state=goal.follow_state
 const manual=goal.compatibility_json?.execution_mode==='manual'
 const interval=goal.budget_json.interval_seconds
 const approved=goal.follow_json?.interval_seconds??interval
 const rule=(goal.compatibility_json?.schedule??null) as ScheduleSpec|null
 const slower=FREQUENCIES.filter(s=>s>=approved&&(!!rule||s!==interval))
 const [slowTo,setSlowTo]=useState<number|null>(null)
 const [term,setTerm]=useState('')
 const rules=goal.follow_json?.rules
 const feedback=(body:SourceGoalFeedbackRequest)=>act(()=>sourceGoalsApi.feedback(goal.id,body,{spaceId}))
 const lifecycle=lifecycleAction(goal)
 const channel=isChannelTopic(goal)
 const channelSource=channel?state?.sources[0]?.source_connection_id:undefined
 const tunable=state?.intent==='following'&&!channel
 return <section aria-labelledby="topic-manage" className="space-y-3">
  <h2 id="topic-manage" className="text-sm font-semibold">{t('topics.manage')}</h2>
  {manual&&<p className="text-xs text-muted-foreground">{t('topics.manualOnly')}</p>}
  <div className="flex flex-wrap gap-2">
   {lifecycle&&<Button size="sm" variant="outline" disabled={!canManageTiming||busy} onClick={()=>void act(()=>sourceGoalsApi.action(goal.id,lifecycle,{version_id:goal.active_version_id},{spaceId}))}>{t(`sourceGoals.${lifecycle}`)}</Button>}
   <SourceGoalDeleteButton goalId={goal.id} spaceId={spaceId} disabled={!canManage||busy} onDeleted={onDeleted}/>
  </div>
  {channel&&<div data-testid="topic-channel-hint" className="space-y-1 text-xs text-muted-foreground max-md:pr-12"><p>{t('topics.channel.manageHint')}</p>{channelSource&&<SpaceLink className="underline" to={`/sources/${channelSource}`}>{t('topics.channel.manageLink')}</SpaceLink>}</div>}
  {rule&&<p data-testid="topic-rule" className="text-xs text-muted-foreground break-words">{t('topics.collectsOn',{rule:scheduleRuleText(rule,t)})}</p>}
  {tunable&&slower.length>0&&<div className="flex flex-wrap items-end gap-2"><div className="min-w-0 flex-1 space-y-1"><p className="text-xs text-muted-foreground">{t('topics.checkFrequency')}</p><Select size="sm" ariaLabel={t('topics.checkFrequency')} disabled={!canManageTiming||busy} value={String(slowTo??slower[0])} onChange={v=>setSlowTo(Number(v))} options={slower.map(s=>({value:String(s),label:t(`topics.frequencyOption.${s}`)}))}/></div><Button size="sm" variant="outline" disabled={!canManageTiming||busy} onClick={()=>{const seconds=slowTo??slower[0];void feedback(seconds>interval&&!rule?{kind:'slow_down',interval_seconds:seconds,idempotency_key:feedbackKey('slow_down',String(seconds))}:{kind:'schedule',schedule:{kind:'interval',every_minutes:seconds/60},idempotency_key:feedbackKey('schedule',String(seconds))})}}>{t('topics.slowDownApply')}</Button></div>}
  {tunable&&<form className="flex flex-wrap items-end gap-2" onSubmit={e=>{e.preventDefault();const value=term.trim();if(!value)return;void feedback({kind:'exclude_term',term:value,idempotency_key:feedbackKey('exclude_term',value)}).then(()=>setTerm(''))}}><div className="min-w-0 flex-1 space-y-1"><label htmlFor="topic-exclude-term" className="text-xs text-muted-foreground">{t('topics.excludeTerm')}</label><Input id="topic-exclude-term" maxLength={200} value={term} disabled={!canManage||busy} onChange={e=>setTerm(e.target.value)}/></div><Button size="sm" variant="outline" type="submit" disabled={!canManage||busy||!term.trim()}>{t('topics.excludeTermApply')}</Button></form>}
  {rules&&(rules.excluded_origins.length>0||rules.excluded_terms.length>0)&&<div className="space-y-1 text-xs text-muted-foreground"><p className="font-medium">{t('topics.exclusions')}</p><ul className="space-y-0.5 break-words">{[...rules.excluded_origins,...rules.excluded_terms].map(v=><li key={v}>{v}</li>)}</ul></div>}
 </section>
}
