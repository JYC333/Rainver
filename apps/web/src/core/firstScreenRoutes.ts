/**
 * The addresses people reload or open from a link, with the lazy modules their
 * first screen otherwise loads one after another. The first match wins. A page
 * of the module registry needs no entry for itself, only for what it loads.
 *
 * Data only; `loadFirstScreen.ts` starts them together.
 */
const PROJECT = '^/spaces/[^/]+/projects/[^/]+'

export type FirstScreenModule =
  | 'agent_groups/AgentGroupsPage.tsx' | 'agent_groups/RoomMessageComposer.tsx' | 'agent_work/AgentWorkPage.tsx'
  | 'home/HomePage.tsx' | 'library/LibraryItemReaderPage.tsx' | 'library/LibraryPage.tsx' | 'library/ReadingWorkspace.tsx'
  | 'plugins/PluginSlot.tsx' | 'project_files/ProjectFilesPage.tsx' | 'projects/ProjectAreaLayout.tsx'
  | 'projects/ProjectConversationsPage.tsx' | 'projects/ProjectsModule.tsx' | 'projects/ProjectsPage.tsx'
  | 'projects/SourcesAreaPage.tsx' | 'projects/board/ProjectBoardPage.tsx' | 'projects/notes/ProjectNotesPage.tsx'
  | 'sources/SourceChannelsPage.tsx' | 'tasks/TaskDetailPage.tsx' | 'tasks/TasksModule.tsx'

const PROJECT_AREA: FirstScreenModule[] = ['projects/ProjectsModule.tsx', 'projects/ProjectAreaLayout.tsx']

/** The Project and task lists also open over all Spaces, without a Space in the address (`isAllSpacesPath`). */
export const FIRST_SCREEN_ROUTES: [pattern: string, modules: FirstScreenModule[]][] = [
  [PROJECT + '/rooms/?$', [...PROJECT_AREA, 'agent_groups/AgentGroupsPage.tsx', 'agent_groups/RoomMessageComposer.tsx']],
  [PROJECT + '/board/?$', [...PROJECT_AREA, 'projects/board/ProjectBoardPage.tsx']],
  [PROJECT + '/tasks/', [...PROJECT_AREA, 'tasks/TaskDetailPage.tsx']],
  [PROJECT + '/conversations/?$', [...PROJECT_AREA, 'projects/ProjectConversationsPage.tsx']],
  [PROJECT + '/notes(/|$)', [...PROJECT_AREA, 'projects/notes/ProjectNotesPage.tsx']],
  [PROJECT + '/sources/?$', [...PROJECT_AREA, 'projects/SourcesAreaPage.tsx']],
  [PROJECT + '/files/?$', [...PROJECT_AREA, 'project_files/ProjectFilesPage.tsx']],
  [PROJECT + '/plugins/', [...PROJECT_AREA, 'plugins/PluginSlot.tsx']],
  [PROJECT, PROJECT_AREA],
  ['^(/spaces/[^/]+)?/projects/?$', ['projects/ProjectsModule.tsx', 'projects/ProjectsPage.tsx']],
  ['^/spaces/[^/]+/tasks(/|$)|^/tasks/?$', ['tasks/TasksModule.tsx']],
  ['^(/spaces/[^/]+)?/library(/reading)?/?$', ['library/LibraryPage.tsx', 'library/ReadingWorkspace.tsx']],
  ['^/spaces/[^/]+/library/items/(?!(articles|emails|videos|podcasts|pdfs)/?$)[^/]+/?$', ['library/LibraryItemReaderPage.tsx']],
  ['^/spaces/[^/]+/sources/?$', ['sources/SourceChannelsPage.tsx']],
  ['^/agent-work/?$', ['agent_work/AgentWorkPage.tsx']],
  ['^/(home/?)?$', ['home/HomePage.tsx']],
]
