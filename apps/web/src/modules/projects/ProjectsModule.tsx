import { lazy, Suspense } from 'react'
import {spacePath} from '../../core/navigation'
import {useParams} from 'react-router-dom'
import {researchPageDestination} from './problemWorkspace/researchLinks'
import { Routes, Route, Navigate, useOutletContext, useSearchParams } from 'react-router-dom'
import type { ProjectAreaOutletContext } from './ProjectAreaLayout'
import { PageFallback } from '../../components/shell/PageFallback'
import { lazyPage } from '../../core/lazyPage'
import { ProjectPluginPage } from '../plugins/lazyPluginPages'

// Each project sub-route is its own page. The research Area pulls in a
// large tree — notebook, reading list, checklist, chat panel. Load each
// route on navigation. Do not import them eagerly: the project detail
// page would then fetch and parse every other sub-route before its own
// data requests.
const GoalPage=lazy(()=>import('../sources/SourceGoalPage'))
const GoalList=lazy(()=>import('../sources/SourceGoalsList'))
const ProjectsPage = lazyPage('projects/ProjectsPage.tsx', () => import('./ProjectsPage'))
const SourcesAreaPage = lazyPage('projects/SourcesAreaPage.tsx', () => import('./SourcesAreaPage'))
const ProjectFilesPage = lazyPage('project_files/ProjectFilesPage.tsx', () => import('../project_files/ProjectFilesPage'))
const ProjectFolderSettingsPage = lazy(() => import('../project_files/ProjectFolderSettingsPage'))
const ProjectAgentWorkspacesPage = lazy(() => import('../project_files/ProjectAgentWorkspacesPage'))
const InquiryAreaPage = lazy(() => import('./InquiryAreaPage'))
const QuestionAssessmentPage = lazy(() => import('./QuestionAssessmentPage'))
const DecisionAreaPage = lazy(() => import('./DecisionAreaPage'))
const ResearchReportPage = lazy(() => import('./ResearchReportPage'))
const ResearchRecordsPage=lazy(()=>import('./DeepResearchAreaPage'))
const ResearchAreaPage = lazy(() => import('./ResearchAreaPage'))
const ProjectAreaLayout = lazyPage('projects/ProjectAreaLayout.tsx', () => import('./ProjectAreaLayout'))
const ProjectBoardPage = lazyPage('projects/board/ProjectBoardPage.tsx', () => import('./board/ProjectBoardPage'))
const ProjectConversationsPage = lazyPage('projects/ProjectConversationsPage.tsx', () => import('./ProjectConversationsPage'))
const ImportedSessionView = lazy(() => import('./ImportedSessionView'))
const TaskDetailPage = lazyPage('tasks/TaskDetailPage.tsx', () => import('../tasks/TaskDetailPage'))
const ProjectUpdatesPage = lazy(() => import('./ProjectUpdatesPage'))
const ProjectRoomsPage = lazyPage('agent_groups/AgentGroupsPage.tsx', () => import('../agent_groups/AgentGroupsPage'))
const ProjectNotesPage = lazyPage('projects/notes/ProjectNotesPage.tsx', () => import('./notes/ProjectNotesPage'))
const ProjectAgentsPage = lazy(() => import('./agents/ProjectAgentsPage'))
const ProjectAgentChatPage = lazy(() => import('./agents/ProjectAgentChatPage'))

const ProjectAutomations = lazy(() => import('../automations/AutomationsPage').then(module => ({ default: module.ProjectAutomations })))

function ProjectAutomationsRoute() {
  const { spaceId = '', projectId = '' } = useParams()
  return <ProjectAutomations spaceId={spaceId} projectId={projectId} />
}

/** The Project's index page, already loaded by `ProjectAreaLayout`. */
function ProjectOverviewRoute() {
  const { OverviewPage } = useOutletContext<ProjectAreaOutletContext>()
  return <OverviewPage />
}

export default function ProjectsModule() {
  return (
    <Routes>
      <Route index element={<Suspense fallback={<PageFallback />}><ProjectsPage /></Suspense>} />
      <Route path=":projectId" element={<Suspense fallback={<PageFallback />}><ProjectAreaLayout /></Suspense>}>
        <Route index element={<ProjectOverviewRoute />} />
        <Route path="plugins/:pluginId/:entryId" element={<Suspense fallback={<PageFallback />}><ProjectPluginPage /></Suspense>} />
        <Route path="sources/goals" element={<Suspense fallback={<PageFallback />}><GoalList /></Suspense>} />
        <Route path="sources/goals/:goalId" element={<Suspense fallback={<PageFallback />}><GoalPage /></Suspense>} />
        <Route path="sources" element={<Suspense fallback={<PageFallback />}><SourcesAreaPage /></Suspense>} />
        {/* `digest` and `raw` redirect to Sources tabs. */}
        <Route path="digest" element={<ProjectDailyRedirect />} />
        <Route path="raw" element={<Navigate to="../sources?tab=raw" replace />} />
        <Route path="automations" element={<Suspense fallback={<PageFallback />}><ProjectAutomationsRoute /></Suspense>} />
        <Route path="files" element={<Suspense fallback={<PageFallback />}><ProjectFilesPage /></Suspense>} />
        <Route path="files/workspaces" element={<Suspense fallback={<PageFallback />}><ProjectAgentWorkspacesPage /></Suspense>} />
        <Route path="folders/:folderId" element={<Suspense fallback={<PageFallback />}><ProjectFolderSettingsPage /></Suspense>} />
        <Route path="inquiry" element={<Suspense fallback={<PageFallback />}><InquiryAreaPage /></Suspense>} />
        <Route path="inquiry/records" element={<Suspense fallback={<PageFallback />}><ResearchRecordsPage /></Suspense>} />
        <Route path="inquiry/:threadId/assess" element={<Suspense fallback={<PageFallback />}><QuestionAssessmentPage /></Suspense>} />
        {/* `experiments` redirects to the Inquiry experiments view. */}
        <Route path="experiments" element={<Navigate to="../inquiry?view=experiments" replace />} />
        <Route path="decisions" element={<Suspense fallback={<PageFallback />}><DecisionAreaPage /></Suspense>} />
        {/* Project learning redirects to Pulse. Operations rows for this
            Project are on Research's Runs tab. */}
        <Route path="learning" element={<Navigate to=".." replace />} />
        <Route path="knowledge-review" element={<Navigate to="../inquiry?view=review&tab=candidates" replace />} />
        <Route path="board" element={<Suspense fallback={<PageFallback />}><ProjectBoardPage /></Suspense>} />
        {/* A Task belonging to a Project opens inside the Project, so the
            Board, the Areas and the chat panel stay on the page. The
            top-level /tasks/:taskId route still resolves the same page for
            deep links and for the cross-Project Tasks list. */}
        <Route path="tasks/:taskId" element={<Suspense fallback={<PageFallback />}><TaskDetailPage /></Suspense>} />
        <Route path="updates" element={<Suspense fallback={<PageFallback />}><ProjectUpdatesPage /></Suspense>} />
        <Route path="conversations" element={<Suspense fallback={<PageFallback />}><ProjectConversationsPage /></Suspense>} />
        {/* An imported CLI session opens read-only beside the Project's own
            conversations; it is a transcript of work done elsewhere, never a
            conversation this app continues in place. */}
        <Route path="imported-sessions/:sessionId" element={<Suspense fallback={<PageFallback />}><ImportedSessionView /></Suspense>} />
        {/* `/delivery` redirects to Board. */}
        <Route path="delivery" element={<Navigate to="../board" replace />} />
        <Route path="operations" element={<OperationsRedirect />} />
        <Route path="rooms" element={<Suspense fallback={<PageFallback />}><ProjectRoomsPage /></Suspense>} />
        {/* The Project's Agents, beside its Rooms: a Project Agent is not a Room
            member, and independent use in the Project opens no Room. */}
        <Route path="agents" element={<Suspense fallback={<PageFallback />}><ProjectAgentsPage /></Suspense>} />
        <Route path="agents/:agentId/chat" element={<Suspense fallback={<PageFallback />}><ProjectAgentChatPage /></Suspense>} />
        {/* Splat, like /knowledge/notes: the open note changes the URL without
            remounting the surface, so its tree and tabs stay alive. */}
        <Route path="notes/*" element={<Suspense fallback={<PageFallback />}><ProjectNotesPage /></Suspense>} />
        <Route path="research/reports/:reportId" element={<Suspense fallback={<PageFallback />}><ResearchReportPage /></Suspense>} />
        <Route path="research" element={<Suspense fallback={<PageFallback />}><ResearchAreaPage /></Suspense>} />
      </Route>
    </Routes>
  )
}

/** Preserve dated bookmarks before the Sources entry canonicalizes the archive. */
function ProjectDailyRedirect(){
 const [params]=useSearchParams(),next=new URLSearchParams(params);next.set('tab','digest');
 return <Navigate to={`../sources?${next}`} replace/>;
}

function OperationsRedirect(){const {projectId='',spaceId}=useParams(),[params]=useSearchParams();return <Navigate to={spacePath(spaceId??null,researchPageDestination(projectId,params,true))} replace/>}
