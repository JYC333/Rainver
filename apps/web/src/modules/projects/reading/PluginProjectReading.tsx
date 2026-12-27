import {useState} from 'react'
import {useNavigate} from 'react-router-dom'
import {sourceGoalsApi} from '../../../api/client'
import {useSpace} from '../../../contexts/SpaceContext'
import {spacePath} from '../../../core/navigation'
import {AddMaterialButton} from '../../library/addMaterial/AddMaterialButton'
import {ProjectMaterials} from './ProjectMaterials'
import {ReadingFeedback} from './ReadingFeedback'
import {useProjectRight} from './useProjectRight'
import {useReadingResource} from './useReadingResource'

/**
 * The Project's one material list (Project Reading → Materials) for a Project-level package's Materials entry, in the
 * Project and in its standalone entry. It is the core component over the core Reading API, read as the signed-in
 * person with their own gates; the package supplies no data and reads nothing through it. Its read filter uses `read`
 * so the package's own `view` tab parameter stays its own; a started deep read opens the Project's Reading.
 */
export function PluginProjectReading({spaceId,projectId}:{spaceId:string;projectId:string}){
 const {activeSpaceId,userId}=useSpace();const navigate=useNavigate();const [added,setAdded]=useState(0)
 const goals=useReadingResource(`${spaceId}:${projectId}:plugin-reading-topics`,signal=>sourceGoalsApi.list({projectId,spaceId,signal}))
 const {canWrite,addTo}=useProjectRight(spaceId,projectId)
 if(!userId||activeSpaceId!==spaceId)return null
 const scoped=goals.data?.goals.filter(goal=>goal.project_id===projectId&&goal.status!=='deleted')??[]
 return <div className="reading-touch min-w-0 space-y-3" data-plugin-project-reading><ReadingFeedback error={goals.error} retry={goals.reload}/>
  <AddMaterialButton size="sm" project={addTo} onAdded={()=>setAdded(count=>count+1)}/>
  <ProjectMaterials key={`${spaceId}:${userId}:${projectId}`} space={spaceId} project={projectId} user={userId} goals={scoped} readParam="read" canWrite={canWrite} added={added}
   onDeepStarted={()=>navigate(spacePath(spaceId,`/projects/${encodeURIComponent(projectId)}/sources?tab=deep`))}/></div>
}
