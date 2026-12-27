import {TopicMaterialFeedback} from '../../sources/topics/TopicMaterialFeedback'
import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import {useSearchParams} from 'react-router-dom'
import type {SourceGoalDetail} from '@rainver/protocol'
import {notesApi,projectReadingApi} from '../../../api/client'
import {ApiRequestError} from '../../../api/transport'
import {useAppTranslation} from '../../../i18n'
import {Button} from '../../../components/ui/button'
import {Select} from '../../../components/ui/select'
import {ReadingItemCard,nextReadingStatus} from '../../library/ReadingItemCard'
import {DeleteItem,useRefreshAfterDeletion} from '../../library/ItemDeletion'
import {useReading} from '../../library/useReading'
import {useReadingAction} from './useReadingResource'
import {Badge} from '../../../components/ui/badge'
import {formatDateTime} from '../../../i18n/format'
import {ProjectSupplySection} from '../../information_center/ProjectSupplySection'
import {MATERIAL_ORIGINS,visibleReasons,type MaterialOrigin,type VisibleReason} from './materialOrigin'
import {DeepReadRequest} from './DeepReadRequest'
import {ReadingFeedback} from './ReadingFeedback'
import {projectReadingHref} from '../../library/readingLinks'
import {topicTitle} from '../../sources/topics/topicTitle'
import type {ReadingItem} from '@rainver/protocol'
const isConflict=(error:unknown)=>error instanceof ApiRequestError&&(error.payload?.error as {metadata?:{reason?:string}}|undefined)?.metadata?.reason==='project_material_unavailable'
/** `canWrite` is the page's answer to whether the person may change the Project. `readParam` names the address parameter of the read filter (default `view`), for a host page that uses `view` itself.
 * `added` counts what was added to the Project meanwhile; the list is read again when it grows. */
export function ProjectMaterials({space,project,user,goals,canWrite,readParam='view',added=0,onDeepStarted}:{space:string;project:string;user:string;goals:SourceGoalDetail['goal'][];canWrite:boolean;readParam?:string;added?:number;onDeepStarted?:()=>void}){
 const {t}=useAppTranslation();const [params,setParams]=useSearchParams();const [deep,setDeep]=useState<string|null>(null);const action=useReadingAction();const view=params.get(readParam)==='read'?'read':params.get(readParam)==='pending'?'pending':'all',topic=params.get('topic')??'',favorite=params.get('favorite')==='only'
 const originParam=params.get('origin'),origin=(MATERIAL_ORIGINS as readonly string[]).includes(originParam??'')?originParam as MaterialOrigin:undefined
 const feed=useReading(space,project,view,'',30,topic?{id:topic,selection:'all'}:undefined,'newest',favorite?'only':undefined,origin)
 const latestFeed=useRef(feed)
 useLayoutEffect(()=>{latestFeed.current=feed},[feed])
 useEffect(()=>{if(added)void latestFeed.current.refresh({retainOnTransientFailure:true})},[added])
 useRefreshAfterDeletion(()=>latestFeed.current.refresh({retainOnTransientFailure:true}))
 // Person-triggered note: one key per prepared selection, so a retry after a lost answer never writes twice. Only references
 // are kept (each row's copy ids); the server re-checks them in the write and writes title, address and why itself.
 const [chosen,setChosen]=useState<ReadonlyMap<string,readonly string[]>>(()=>new Map())
 const [noteState,setNoteState]=useState<'saving'|'saved'|'failed'|'stale'|null>(null)
 const noteKey=useRef(crypto.randomUUID())
 const shareable=(item:ReadingItem)=>visibleReasons(item,project).some(r=>r.key!=='private_link')
 const toggleNote=(item:ReadingItem)=>{noteKey.current=crypto.randomUUID();setNoteState(null);setChosen(current=>{const next=new Map(current);if(next.has(item.key))next.delete(item.key);else next.set(item.key,item.source_item_ids);return next})}
 // A refreshed list drops choices whose row left it or lost every shared reason; a row still listed keeps its current ids.
 const items=feed.page?.items
 useLayoutEffect(()=>{if(!items)return;setChosen(current=>{if(!current.size)return current;const live=new Map(items.filter(shareable).map(item=>[item.key,item.source_item_ids] as const));const next=new Map([...current].flatMap(([key])=>live.has(key)?[[key,live.get(key)!] as const]:[]));if(next.size!==current.size)noteKey.current=crypto.randomUUID();return next})},[items])// eslint-disable-line react-hooks/exhaustive-deps
 const reasonText=(reason:VisibleReason)=>t(`projectReading.why.${reason.key}`,{by:reason.by})
 const saveNote=async()=>{
  const refs=[...chosen.values()];if(!refs.length)return
  setNoteState('saving')
  try{
   await notesApi.jot({project_id:project,text:t('projectReading.note.heading'),link_type:'references',reading_materials:{items:refs.map(ids=>({source_item_ids:[...ids]})),
    labels:{project_material:t('projectReading.why.project_material'),project_topic:t('projectReading.why.project_topic'),project_digest:t('projectReading.why.project_digest'),supplied:t('projectReading.why.supplied',{by:'{by}'})}}},noteKey.current,{spaceId:space})
   setNoteState('saved');setChosen(new Map());noteKey.current=crypto.randomUUID()
  }catch(error){
   // A choice that is no longer shareable refuses the whole save: reload the list, which clears what left it.
   if(isConflict(error)){setNoteState('stale');noteKey.current=crypto.randomUUID();void latestFeed.current.refresh()}
   else setNoteState('failed')
  }
 }
 const topicGoal=topic?goals.find(g=>g.id===topic):undefined,topicResults=topicGoal?.follow_state?.results
 const change=(key:string,value:string)=>{const next=new URLSearchParams(params);if(value)next.set(key,value);else next.delete(key);setParams(next)}
 const setFavorite = (itemId: string, favorite: boolean) => action.run(
   () => projectReadingApi.favorite(space, project, itemId, favorite),
   () => latestFeed.current.refresh(),
   {onDenied: () => latestFeed.current.revalidateRejectedItem(itemId)},
 )
 const revalidate = (read: () => Promise<void>) => {
   action.clearError()
   void read()
 }
 const backParams = new URLSearchParams({ tab: 'materials' })
 if (view !== 'all') backParams.set('view', view)
 if (topic) backParams.set('topic', topic)
 if (favorite) backParams.set('favorite', 'only')
 if (origin) backParams.set('origin', origin)
 const back = `/projects/${project}/sources?${backParams}`
 return <section className="space-y-4" aria-label={t('projectReading.materials')}><div className="flex flex-wrap gap-2"><Select ariaLabel={t('projectReading.filterTopic')} value={topic} onChange={v=>change('topic',v)} options={[{value:'',label:t('projectReading.allTopics')},...goals.map(g=>({value:g.id,label:topicTitle(g,t('topics.untitled'))}))]}/><Select ariaLabel={t('projectReading.filterRead')} value={view} onChange={v=>change(readParam,v)} options={['all','pending','read'].map(v=>({value:v,label:t(`reading.${v}`)}))}/><Select ariaLabel={t('projectReading.filterOrigin')} value={origin??''} onChange={v=>change('origin',v)} options={[{value:'',label:t('projectReading.origin.all')},...MATERIAL_ORIGINS.map(v=>({value:v,label:t(`projectReading.origin.${v}`)}))]}/><Button size="sm" variant={favorite?'secondary':'outline'} aria-pressed={favorite} onClick={()=>change('favorite',favorite?'':'only')}>{t('projectReading.favorites')}</Button><Button size="sm" variant="ghost" disabled={action.busy} onClick={()=>revalidate(feed.refresh)}>{t('reading.refresh')}</Button></div>
 <p className="text-sm text-muted-foreground">{t('projectReading.materialHint')}</p>
 {/* A topic's last check says whether nothing new arrived or the check failed; an empty list alone never claims either. */}
 {topicResults&&<p className="text-sm" data-topic-outcome>{topicResults.last_checked_at?t('projectReading.topicOutcome',{outcome:t(`topics.lastOutcome.${topicResults.last_outcome}`,{count:topicResults.last_new_items??0}),time:formatDateTime(topicResults.last_checked_at)}):t('topics.lastOutcome.never')}</p>}
 {origin==='supply'&&<ProjectSupplySection space={space} project={project} showMaterialsLink={false}/>}
 {canWrite&&(chosen.size>0||noteState)&&<div className="flex flex-wrap items-center gap-2" data-note-bar><Button size="sm" variant="outline" disabled={noteState==='saving'||!chosen.size} onClick={()=>void saveNote()}>{t('projectReading.note.save',{count:chosen.size})}</Button>{noteState==='saved'&&<p role="status" className="text-sm text-muted-foreground">{t('projectReading.note.saved')}</p>}{noteState==='failed'&&<p role="alert" className="text-sm text-destructive">{t('projectReading.note.failed')}</p>}{noteState==='stale'&&<p role="alert" className="text-sm text-destructive">{t('projectReading.note.stale')}</p>}</div>}<ReadingFeedback error={feed.error??action.error} loading={feed.loading} retry={action.busy?undefined:()=>revalidate(feed.retry)}/>
 {!feed.loading&&feed.page?.items.length===0&&<p className="text-sm">{t('projectReading.noMaterials')}</p>}
 <ul className="space-y-3">{feed.page?.items.map(item=><li key={item.key}><ReadingItemCard item={item} href={projectReadingHref(project,item,back)} visibleBecause={<WhyHere reasons={visibleReasons(item,project)} label={t('projectReading.why.label')} text={reasonText}/>} busy={feed.busy||action.busy} onStateChange={field=>void feed.change(item.source_item_id,{...(item.topic_change?{topic_change_id:item.topic_change.id}:{}),[field]:field==='dismissed'?!item.dismissed:nextReadingStatus(item.read_status)})} topicId={topic||undefined} lastAction={<DeleteItem id={item.source_item_id} title={item.title} spaceId={space} deletion={item.deletion}/>} extraDetails={topic&&goals.some(g=>g.id===topic&&g.owner_user_id===user)&&<TopicMaterialFeedback key={`${space}:${user}:${topic}:${item.key}`} spaceId={space} goalId={topic} item={item} onSaved={()=>latestFeed.current.refresh({retainOnTransientFailure:true})}/>} extraActions={<>{canWrite&&shareable(item)&&<Button size="sm" variant="ghost" aria-pressed={chosen.has(item.key)} disabled={noteState==='saving'} onClick={()=>toggleNote(item)}>{t(chosen.has(item.key)?'projectReading.note.remove':'projectReading.note.add')}</Button>}{item.access_level==='full'&&<><Button size="sm" variant="ghost" aria-pressed={!!item.favorite} disabled={action.busy||feed.loading} onClick={()=>void setFavorite(item.source_item_id,!item.favorite)}>{t(item.favorite?'projectReading.unfavorite':'projectReading.favorite')}</Button><Button size="sm" variant="outline" disabled={action.busy} onClick={()=>setDeep(item.source_item_id)}>{t('projectReading.request')}</Button></>}</>}/></li>)}</ul>
 {feed.page?.next_cursor&&<Button variant="outline" disabled={feed.loading} onClick={()=>void feed.more()}>{t('reading.moreVersions')}</Button>}
 {deep&&<DeepReadRequest space={space} project={project} user={user} item={deep} onClose={()=>setDeep(null)} onStarted={()=>{setDeep(null);if(onDeepStarted)onDeepStarted();else change('tab','deep')}}/>}
 </section>
}

function WhyHere({reasons,label,text}:{reasons:VisibleReason[];label:string;text:(reason:VisibleReason)=>string}){
 if(!reasons.length)return null
 return <span className="inline-flex flex-wrap items-center gap-1" data-why-here><span className="sr-only">{label}:</span>{reasons.map(reason=><Badge key={`${reason.key}:${reason.by??''}`} variant="outline">{text(reason)}</Badge>)}</span>
}
