import {Badge} from '../../components/ui/badge'
import {useEffect,useState} from 'react'
import type {SourceGoalDetail} from '@rainver/protocol'
import {sourceGoalsApi} from '../../api/client'
import {SpaceLink} from '../../core/spaceNav'
import {Button} from '../../components/ui/button'
import {useAppTranslation} from '../../i18n'
import {readingGoalsPath} from '../sources/sourceGoalNavigation'
type Goal=SourceGoalDetail['goal']
type ScopedGoal=Goal&{space_id:string}
export type ScopeTopics={goals:ScopedGoal[]|null;error:boolean;retry:()=>void}
/** Topics of exactly this personal/Project Reading scope, refreshed while
 * background preparation or collection is in flight. Over all Spaces, the
 * personal topics of each; one that cannot answer leaves the others. */
export function useScopeTopics(spaceId:string|readonly string[],projectId?:string):ScopeTopics{
 const [goals,setGoals]=useState<ScopedGoal[]|null>(null);const [error,setError]=useState(false);const [attempt,setAttempt]=useState(0)
 const spaces=typeof spaceId==='string'?spaceId:spaceId.join(' ')
 useEffect(()=>{const c=new AbortController();setError(false);void Promise.allSettled((spaces?spaces.split(' '):[]).map(async id=>(await sourceGoalsApi.list({projectId:projectId??null,spaceId:id,signal:c.signal})).goals.filter(g=>g.status!=='deleted'&&g.project_id===(projectId??null)).map(g=>({...g,space_id:id})))).then(lists=>{if(c.signal.aborted)return;const read=lists.flatMap(list=>list.status==='fulfilled'?[list.value]:[]);if(read.length||!lists.length)setGoals(read.flat());setError(read.length<lists.length)});return()=>c.abort()},[spaces,projectId,attempt])
 const hasActiveGoals=goals?.some(g=>['preparing','first_collection','checking'].includes(g.follow_state?.phase??'')||g.status==='exploring'||['queued','working','waiting_for_approval'].includes(g.execution?.phase??''))??false
 useEffect(()=>{if(!hasActiveGoals)return;const timer=setInterval(()=>setAttempt(n=>n+1),5000);return()=>clearInterval(timer)},[hasActiveGoals])
 return {goals,error,retry:()=>setAttempt(n=>n+1)}
}
/** Scoped toolbar destination. The badge counts confirmed following
 * (including background preparation) — never drafts, paused topics or
 * manual-save-only goals. */
export function ReadingGoals({projectId,topics,to=readingGoalsPath(projectId)}:{projectId?:string;topics:ScopeTopics;to?:string}){
 const {t}=useAppTranslation();const {goals,error,retry}=topics
 const following=goals?.filter(g=>g.compatibility_json?.execution_mode!=='manual'&&(g.follow_state?g.follow_state.intent==='following':g.status==='running')).length??0
 return <><Button size="sm" variant="ghost" asChild><SpaceLink aria-label={goals?t('sourceGoals.followingCount',{count:following}):t('sourceGoals.following')} to={to}>{t('sourceGoals.following')}{goals&&<Badge aria-hidden="true" variant="muted" className="ml-1">{following}</Badge>}</SpaceLink></Button>{error&&<Button size="sm" variant="ghost" onClick={retry}>{t('sourceGoals.retry')}</Button>}</>
}
