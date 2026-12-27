import {readingGoalPath,readingGoalsPath} from '../sources/sourceGoalNavigation'
import {useEffect,useState} from 'react'
import {useNavigate} from 'react-router-dom'
import {useAppTranslation} from '../../i18n'
import {SpaceLink} from '../../core/spaceNav'
import {allSpacesApi,informationDigestsApi} from '../../api/client'
import {useSpace} from '../../contexts/SpaceContext'
import {ALL_SPACES,spacePath} from '../../core/spacePath'
import {CreateInSpace} from '../../components/AllSpaces'
import {Button} from '../../components/ui/button'
import {Card} from '../../components/ui/card'
import type {Way} from './addMaterial/AddMaterialDialog'
import {ReadingError} from './ReadingError'
/** Empty Reading retains server completion/material counts. Opening setup writes
 * nothing. Over all Spaces a topic names the Space it is followed in; an article
 * is saved to the Personal Space, as it is from any Space. `added` counts what
 * the page's own dialog added, which `onAdd` opens. */
export function ReadingStart({spaceId,projectId,view,added,onAdd}:{spaceId:string;projectId?:string;view:'pending'|'all';added:number;onAdd:(way:Way)=>void}){
 const {t}=useAppTranslation()
 const allSpaces=spaceId===ALL_SPACES
 const [counts,setCounts]=useState<{all:number;read:number}|null>(null)
 const [error,setError]=useState<unknown>(null)
 const [attempt,setAttempt]=useState(0)
 useEffect(()=>{
  const c=new AbortController();setCounts(null);setError(null)
  void Promise.all(['all','read'].map(v=>allSpaces?allSpacesApi.reading({view:v as 'all'|'read',limit:1},{signal:c.signal}):informationDigestsApi.reading(spaceId,{view:v as 'all'|'read',limit:1},projectId,{spaceId,signal:c.signal})))
   .then(([all,read])=>{if(!c.signal.aborted)setCounts({all:all.total,read:read.total})})
   .catch(e=>{if(!c.signal.aborted)setError(e)})
  return()=>c.abort()
 },[spaceId,allSpaces,projectId,attempt,added])
 if(error)return <ReadingError error={error} retry={()=>setAttempt(n=>n+1)}/>
 if(!counts)return <p role="status">{t('reading.loading')}</p>
 const phase=view==='pending'&&counts.read>0?'CaughtUp':counts.all>0?'HasMaterials':null
 return <Card className="space-y-4 p-6">
  <h2 className="text-xl font-semibold">{phase?t(`reading.start${phase}`):t('sourceGoals.question')}</h2>
  <p className="text-muted-foreground">{phase?t(`reading.start${phase}Hint`):t('sourceGoals.examples')}</p>
  {phase&&<h3 className="font-medium">{t('sourceGoals.question')}</h3>}
  {allSpaces?<AllSpacesStart onAdd={onAdd}/>:<div className="flex flex-wrap gap-2">
   <Button asChild><SpaceLink to={readingGoalPath(projectId,'new')}>{t('sourceGoals.begin')}</SpaceLink></Button>
   <Button variant="outline" onClick={()=>onAdd('link')}>{t('reading.startSaveArticle')}</Button>
   <Button variant="outline" asChild><SpaceLink to={readingGoalsPath(projectId)}>{t('sourceGoals.continue')}</SpaceLink></Button>
  </div>}
 </Card>
}

function AllSpacesStart({onAdd}:{onAdd:(way:Way)=>void}){
 const {t}=useAppTranslation();const {spaces}=useSpace();const navigate=useNavigate()
 const personal=spaces.find(space=>space.type==='personal')
 return <div className="flex flex-wrap gap-2">
  <CreateInSpace onChoose={space=>navigate(spacePath(space.id,readingGoalPath(undefined,'new')))}>{t('sourceGoals.begin')}</CreateInSpace>
  {personal&&<Button variant="outline" onClick={()=>onAdd('link')}>{t('reading.startSaveArticle')}</Button>}
  <Button variant="outline" asChild><SpaceLink to="/information?tab=follows">{t('sourceGoals.continue')}</SpaceLink></Button>
 </div>
}
