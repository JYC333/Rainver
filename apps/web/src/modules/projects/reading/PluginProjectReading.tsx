import {useNavigate} from 'react-router-dom'
import {sourceGoalsApi} from '../../../api/client'
import {useSpace} from '../../../contexts/SpaceContext'
import {spacePath} from '../../../core/navigation'
import {ProjectMaterials} from './ProjectMaterials'
import {ReadingFeedback} from './ReadingFeedback'
import {useReadingResource} from './useReadingResource'

/**
 * The Project's one material list (Project Reading → Materials) for a Project-level package's Materials entry, in the
 * Project and in its standalone entry. It is the core component over the core Reading API, read as the signed-in
 * person with their own gates; the package supplies no data and reads nothing through it. Its read filter uses `read`
 * so the package's own `view` tab parameter stays its own; a started deep read opens the Project's Reading.
 */
export function PluginProjectReading({spaceId,projectId}:{spaceId:string;projectId:string}){
 const {activeSpaceId,userId}=useSpace();const navigate=useNavigate()
 const goals=useReadingResource(`${spaceId}:${projectId}:plugin-reading-topics`,signal=>sourceGoalsApi.list({projectId,spaceId,signal}))
 if(!userId||activeSpaceId!==spaceId)return null
 const scoped=goals.data?.goals.filter(goal=>goal.project_id===projectId&&goal.status!=='deleted')??[]
 return <div className="reading-touch min-w-0 space-y-3" data-plugin-project-reading><ReadingFeedback error={goals.error} retry={goals.reload}/>
  <ProjectMaterials key={`${spaceId}:${userId}:${projectId}`} space={spaceId} project={projectId} user={userId} goals={scoped} readParam="read"
   onDeepStarted={()=>navigate(spacePath(spaceId,`/projects/${encodeURIComponent(projectId)}/sources?tab=deep`))}/></div>
}
