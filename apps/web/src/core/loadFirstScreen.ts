import { pageEvaluated } from './lazyPage'
import { RoomMessageComposer } from '../modules/agent_groups/lazyRoomMessageComposer'
import { MODULE_REGISTRY } from '../modules/registry'
import { ProjectPluginPage, StandaloneProjects, StandaloneWorkspace } from '../modules/plugins/lazyPluginPages'
import { standaloneOperationPlugins } from '../modules/plugins/manifestCatalog'
import { FIRST_SCREEN_ROUTES, type FirstScreenModule } from './firstScreenRoutes'

const LOAD: Record<FirstScreenModule, () => Promise<unknown>> = {
  'agent_groups/AgentGroupsPage.tsx': () => import('../modules/agent_groups/AgentGroupsPage'),
  'agent_groups/RoomMessageComposer.tsx': () => RoomMessageComposer.preload(),
  'agent_work/AgentWorkPage.tsx': () => import('../modules/agent_work/AgentWorkPage'),
  'home/HomePage.tsx': () => import('../modules/home/HomePage'),
  'library/LibraryItemReaderPage.tsx': () => import('../modules/library/LibraryItemReaderPage'),
  'library/LibraryPage.tsx': () => import('../modules/library/LibraryPage'),
  'library/ReadingWorkspace.tsx': () => import('../modules/library/ReadingWorkspace'),
  'plugins/PluginSlot.tsx': () => ProjectPluginPage.preload(),
  'project_files/ProjectFilesPage.tsx': () => import('../modules/project_files/ProjectFilesPage'),
  'projects/ProjectAreaLayout.tsx': () => import('../modules/projects/ProjectAreaLayout'),
  'projects/ProjectConversationsPage.tsx': () => import('../modules/projects/ProjectConversationsPage'),
  'projects/ProjectsModule.tsx': () => import('../modules/projects/ProjectsModule'),
  'projects/ProjectsPage.tsx': () => import('../modules/projects/ProjectsPage'),
  'projects/SourcesAreaPage.tsx': () => import('../modules/projects/SourcesAreaPage'),
  'projects/board/ProjectBoardPage.tsx': () => import('../modules/projects/board/ProjectBoardPage'),
  'projects/notes/ProjectNotesPage.tsx': () => import('../modules/projects/notes/ProjectNotesPage'),
  'sources/SourceChannelsPage.tsx': () => import('../modules/sources/SourceChannelsPage'),
  'tasks/TaskDetailPage.tsx': () => import('../modules/tasks/TaskDetailPage'),
  'tasks/TasksModule.tsx': () => import('../modules/tasks/TasksModule'),
}

/** The page the module registry, or a package's own entry, renders at this address. */
function pageAt(pathname: string): { preload?: () => Promise<unknown> } | undefined {
  const inSpace = pathname.replace(/^\/spaces\/[^/]+(?=\/)/, '')
  const at = (path: string) => inSpace === path || inSpace.startsWith(`${path}/`)
  if (standaloneOperationPlugins.some(({ path }) => at(`/${path}`))) return inSpace === pathname ? StandaloneProjects : StandaloneWorkspace
  return MODULE_REGISTRY.find(module => at(module.path))?.component
}

/**
 * Starts every lazy layer of the current address at once, and settles when all
 * have run or failed.
 *
 * Each layer that renders before its module is ready shows a fallback, and
 * React then holds the next reveal for up to 300 ms. The page is about to
 * ask for the same modules, so a failure here is the one it reports itself.
 */
export function loadFirstScreen(pathname: string): Promise<unknown> {
  const route = FIRST_SCREEN_ROUTES.find(([pattern]) => new RegExp(pattern).test(pathname))
  return Promise.allSettled([
    pageAt(pathname)?.preload?.(),
    ...(route?.[1] ?? []).map(module => LOAD[module]().then(loaded => pageEvaluated(module, loaded as never))),
  ])
}
