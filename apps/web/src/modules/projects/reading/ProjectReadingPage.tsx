import {useEffect,useState} from 'react'
import {registerInMemoryResidue} from '../../../lib/sessionResidue'
import {useParams,useSearchParams} from 'react-router-dom'
import {useSpace} from '../../../contexts/SpaceContext'
import {useAppTranslation} from '../../../i18n'
import {Tabs,TabsList,TabsTrigger,TabsContent} from '../../../components/ui/tabs'
import {Button} from '../../../components/ui/button'
import {SpaceLink} from '../../../core/spaceNav'
import {sourceGoalsApi} from '../../../api/client'
import {ProjectComposition} from './ProjectComposition'
import {ProjectMaterials} from './ProjectMaterials'
import type {DeepReadPurpose} from './DeepReadRequest'
import {DeepReadList} from './DeepReadList'
import SourceGoalsList from '../../sources/SourceGoalsList'
import {useReadingResource} from './useReadingResource'
import {ReadingFeedback} from './ReadingFeedback'
import {ProjectSupplySection} from '../../information_center/ProjectSupplySection'
import {InformationCenter} from '../../information_center/InformationCenterPage'
export default function ProjectReadingPage(){const {activeSpaceId,userId}=useSpace();const {projectId=''}=useParams();return activeSpaceId&&userId?<Scoped key={`${activeSpaceId}:${userId}:${projectId}`} space={activeSpaceId} user={userId} project={projectId}/>:null}
function Scoped({space,user,project}:{space:string;user:string;project:string}){
 const {t}=useAppTranslation();const [params,setParams]=useSearchParams();const requested=params.get('tab');const tab=requested==='materials'||requested==='following'||requested==='deep'||requested==='information'?requested:requested==='library'||requested==='all_sources'?'information':!requested&&params.has('view')?'materials':'overview'
 // Older links to the Project's My library and All Sources open the same views inside its Information tab.
 const legacyView=requested==='library'?'library' as const:requested==='all_sources'?'sources' as const:undefined
 const [deepOpened,setDeepOpened]=useState(tab==='deep')
 useEffect(()=>{if(tab==='deep')setDeepOpened(true)},[tab])
 const [refused,setRefused]=useState<ReadonlyMap<string, boolean>>(()=>new Map())
 const [missingCancel,setMissingCancel]=useState<ReadonlySet<string>>(()=>new Set())
 const [verified,setVerified]=useState<ReadonlyMap<string, DeepReadPurpose>>(()=>new Map())
 useEffect(()=>registerInMemoryResidue(()=>{setRefused(new Map());setVerified(new Map());setMissingCancel(new Set())}),[])
 const needsTopics=tab==='overview'||tab==='materials';
 const goals=useReadingResource(`${space}:${project}:${needsTopics}`,signal=>needsTopics?sourceGoalsApi.list({projectId:project,spaceId:space,signal}):Promise.resolve({goals:[]}));const scoped=goals.data?.goals.filter(g=>g.project_id===project&&g.status!=='deleted')??[]
 if([401,403,404].includes((goals.error as {status?:number})?.status??0))return <div className="p-4"><ReadingFeedback error={goals.error} retry={goals.reload}/></div>
 return <div className="reading-touch min-w-0 space-y-5 p-4 md:p-6"><header className="flex flex-wrap items-start justify-between gap-3"><h1 className="text-xl font-semibold">{t('nav.library')}</h1><Button variant="ghost" size="sm" asChild><SpaceLink to={`/projects/${project}/sources?tab=settings`}>{t('reading.sources')}</SpaceLink></Button></header><ReadingFeedback error={goals.error} retry={goals.reload}/>
 <Tabs value={tab} onValueChange={v=>{const next=new URLSearchParams(params);next.set('tab',v);next.delete('analysis');next.delete('analysisVersion');if(v!=='overview'){next.delete('archive');next.delete('briefing')}if(v!=='information'){next.delete('info');next.delete('detail')}setParams(next)}}><TabsList className="flex h-auto w-full flex-wrap gap-1">{['overview','materials','following','deep','information'].map(v=><TabsTrigger key={v} value={v} className="flex-1 basis-40 whitespace-normal">{t(`projectReading.${v}`)}</TabsTrigger>)}</TabsList>
 <TabsContent value="overview" className="space-y-5"><ProjectComposition key={params.get('composition')??'latest'} space={space} project={project} goals={scoped}/><ProjectSupplySection space={space} project={project}/></TabsContent>
 <TabsContent value="materials"><ProjectMaterials space={space} project={project} user={user} goals={scoped}/></TabsContent>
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
 }}/>}</TabsContent></Tabs>
 </div>
}
