import {useEffect,useState} from 'react'
import {registerInMemoryResidue} from '../../../lib/sessionResidue'
import {useParams,useSearchParams} from 'react-router-dom'
import {useSpace} from '../../../contexts/SpaceContext'
import {useAppTranslation} from '../../../i18n'
import {Tabs,TabsList,TabsTrigger,TabsContent} from '../../../components/ui/tabs'
import {Button} from '../../../components/ui/button'
import {SpaceLink,useSpaceNavigate} from '../../../core/spaceNav'
import {sourceGoalsApi} from '../../../api/client'
import {ProjectComposition} from './ProjectComposition'
import {ProjectMaterials} from './ProjectMaterials'
import type {DeepReadPurpose} from './DeepReadRequest'
import {DeepReadList} from './DeepReadList'
import SourceGoalsList from '../../sources/SourceGoalsList'
import {useProjectRight} from './useProjectRight'
import {useReadingResource} from './useReadingResource'
import {ReadingFeedback} from './ReadingFeedback'
import {ProjectSupplySection} from '../../information_center/ProjectSupplySection'
import {MaterialsSearch} from '../materials/MaterialsSearch'
import {FolderRows,LocationSwitcher,ManageFolders,MaterialsSearchForm,READING_PLACE} from '../materials/MaterialsNavigation'
import {MaterialsRecent} from '../materials/MaterialsRecent'
import {listProjectFolders,useFolderLocations} from '../materials/folderPlaces'
import {ArrowLeft} from 'lucide-react'
import {cn} from '../../../lib/utils'
import {AddMaterialButton} from '../../library/addMaterial/AddMaterialButton'
import {InformationCenter} from '../../information_center/InformationCenterPage'
export default function ProjectReadingPage(){const {activeSpaceId,userId}=useSpace();const {projectId=''}=useParams();return activeSpaceId&&userId?<Scoped key={`${activeSpaceId}:${userId}:${projectId}`} space={activeSpaceId} user={userId} project={projectId}/>:null}
function Scoped({space,user,project}:{space:string;user:string;project:string}){
 const {t}=useAppTranslation();const [params,setParams]=useSearchParams();const requested=params.get('tab');const tab=requested==='materials'||requested==='recent'||requested==='search'||requested==='following'||requested==='deep'||requested==='information'?requested:requested==='library'||requested==='all_sources'?'information':!requested&&params.has('view')?'materials':'overview'
 // Older links to the Project's My library and All Sources open the same views inside its Information tab.
 const legacyView=requested==='library'?'library' as const:requested==='all_sources'?'sources' as const:undefined
 const [deepOpened,setDeepOpened]=useState(tab==='deep')
 useEffect(()=>{if(tab==='deep')setDeepOpened(true)},[tab])
 const [refused,setRefused]=useState<ReadonlyMap<string, boolean>>(()=>new Map())
 const [added,setAdded]=useState(0)
 const [missingCancel,setMissingCancel]=useState<ReadonlySet<string>>(()=>new Set())
 const [verified,setVerified]=useState<ReadonlyMap<string, DeepReadPurpose>>(()=>new Map())
 useEffect(()=>registerInMemoryResidue(()=>{setRefused(new Map());setVerified(new Map());setMissingCancel(new Set())}),[])
 const navigate=useSpaceNavigate()
 const folders=useReadingResource(`${space}:${project}:folders`,()=>listProjectFolders(project).then(items=>items??[])),places=folders.data??[],locations=useFolderLocations(project,places)
 // Until it is known what they may do here, nothing says they can.
 const {canWrite,addTo}=useProjectRight(space,project),onAdded=()=>setAdded(count=>count+1)
 const needsTopics=tab==='overview'||tab==='materials';
 const goals=useReadingResource(`${space}:${project}:${needsTopics}`,signal=>needsTopics?sourceGoalsApi.list({projectId:project,spaceId:space,signal}):Promise.resolve({goals:[]}));const scoped=goals.data?.goals.filter(g=>g.project_id===project&&g.status!=='deleted')??[]
 if([401,403,404].includes((goals.error as {status?:number})?.status??0))return <div className="p-4"><ReadingFeedback error={goals.error} retry={goals.reload}/></div>
 // On a phone the bare address is the list of places; choosing one adds its address, and Back takes it away again.
 const listLevel=!params.toString(),favorite=tab==='materials'&&params.get('favorite')==='only'
 const show=(v:string,favorite=false)=>{const next=new URLSearchParams(params);next.set('tab',v);next.delete('q');next.delete('in');if(favorite)next.set('favorite','only');else next.delete('favorite');next.delete('analysis');next.delete('analysisVersion');if(v!=='overview'){next.delete('archive');next.delete('briefing')}if(v!=='information'){next.delete('info');next.delete('detail')}setParams(next)}
 const entry='flex min-h-9 w-full items-center justify-start rounded-md px-2 py-1.5 text-left text-sm font-normal whitespace-normal hover:bg-accent max-md:min-h-[44px]'
 const current='data-[state=active]:bg-accent data-[state=active]:font-medium data-[state=active]:shadow-none'
 return <div className="reading-touch min-w-0"><h1 className="sr-only">{t('nav.library')}</h1>
 <Tabs orientation="vertical" value={favorite?'favorites':tab} onValueChange={v=>{if(v!=='favorites')show(v);else show('materials',true)}} className="flex min-h-full items-stretch">
 <aside aria-label={t('materials.browse')} data-testid="materials-sidebar" className={cn('w-60 shrink-0 border-r border-border bg-card/50 p-2 max-md:w-full max-md:border-r-0 max-md:p-3 md:min-h-[calc(100dvh-8rem)]',!listLevel&&'max-md:hidden')}><div className="space-y-2 md:sticky md:top-2">
  <div className="max-md:hidden"><LocationSwitcher className="w-full" value={READING_PLACE} folders={places} locations={locations} onChange={id=>{if(id!==READING_PLACE)navigate(`/projects/${project}/files?folder=${id}`)}}/></div>
  <AddMaterialButton className="w-full" project={addTo} onAdded={onAdded}/>
  <MaterialsSearchForm projectId={project}/>
  <TabsList aria-label={t('materials.reading')} className="flex h-auto w-full flex-col items-stretch gap-0.5 rounded-none bg-transparent p-0">{['overview','materials','recent','favorites','following','deep','information'].map(v=>
   // The bare address already means the overview, so tapping it on a phone changes no tab value.
   <TabsTrigger key={v} value={v} onClick={()=>{if(listLevel&&v==='overview')show(v)}} aria-label={v==='materials'?t('projectReading.materials'):undefined} className={cn(entry,current)}>{v==='favorites'||v==='recent'?t(v==='recent'?'materials.recent':'materials.favorites'):t(`projectReading.${v}`)}{v==='materials'&&<span className="ml-auto pl-2 text-xs font-normal text-muted-foreground">{t('materials.newest')}</span>}</TabsTrigger>)}</TabsList>
  <div className="border-t border-border pt-2"><SpaceLink className={entry} to={`/projects/${project}/sources?tab=raw`}>{t('materials.raw')}</SpaceLink><SpaceLink className={entry} to={`/projects/${project}/sources?tab=settings`}>{t('reading.sources')}</SpaceLink></div>
  {folders.data&&<><div className="md:hidden"><FolderRows projectId={project} folders={places} locations={locations} canWrite={canWrite}/></div>
  <div className="border-t border-border pt-2 max-md:hidden"><ManageFolders projectId={project} any={places.length>0} canWrite={canWrite}/></div></>}
  <ReadingFeedback error={folders.error} retry={folders.reload}/>
 </div></aside>
 <div className={cn('min-w-0 flex-1 space-y-4 p-4 md:p-6',listLevel&&'max-md:hidden')}><div className="flex flex-wrap items-center justify-between gap-2 md:hidden"><Button size="sm" variant="ghost" asChild className="-ml-2"><SpaceLink to={`/projects/${project}/sources`}><ArrowLeft className="size-4" aria-hidden/>{t('materials.back')}</SpaceLink></Button>{tab==='materials'&&<AddMaterialButton size="sm" project={addTo} onAdded={onAdded}/>}</div><ReadingFeedback error={goals.error} retry={goals.reload}/>
 {tab==='search'&&<MaterialsSearch space={space} projectId={project} folders={places} locations={locations}/>}
 <TabsContent value="overview" className="space-y-5"><ProjectComposition key={params.get('composition')??'latest'} space={space} project={project} goals={scoped}/><ProjectSupplySection space={space} project={project}/></TabsContent>
 <TabsContent value={favorite?'favorites':'materials'}><ProjectMaterials space={space} project={project} user={user} goals={scoped} canWrite={canWrite} added={added}/></TabsContent>
 <TabsContent value="recent"><MaterialsRecent space={space} user={user} projectId={project} folders={folders.data??null} locations={locations}/></TabsContent>
 <TabsContent value="following"><SourceGoalsList projectId={project} embedded/></TabsContent>
 {/* The Information Center's own interface (recommended, all results, follows, All Sources, library, details in place),
     every read restricted to this Project on the server (information-center guide, "Project side"). */}
 <TabsContent value="information">{tab==='information'&&<InformationCenter scope={{spaceId:space,projectId:project}} viewParam="info" legacyView={legacyView} onViewChange={next=>next.set('tab','information')}/>}</TabsContent>
 <TabsContent value="deep" forceMount hidden={tab!=='deep'}>{(deepOpened||tab==='deep')&&<DeepReadList active={tab==='deep'} space={space} project={project} user={user} refused={refused} verified={verified} missingCancel={missingCancel} onMissingCancel={id=>setMissingCancel(ids=>new Set([...ids,id]))} onCancelRestored={id=>setMissingCancel(ids=>{const next=new Set(ids);next.delete(id);return next})} onHistoricalRefused={(id,conflict)=>{
  setRefused(ids=>new Map(ids).set(id,conflict))
  setVerified(choices=>{const next=new Map(choices);next.delete(id);return next})
 }} onHistoricalRestored={(id,purpose)=>{
  setRefused(ids=>{const next=new Map(ids);next.delete(id);return next})
  setVerified(choices=>new Map(choices).set(id,purpose))
 }}/>}</TabsContent>
 </div></Tabs>
 </div>
}
