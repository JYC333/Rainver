import { expect, it } from 'vitest'
import { FIRST_SCREEN_ROUTES } from './firstScreenRoutes'

it('names each address by the page it opens', () => {
  const last = (path: string) => FIRST_SCREEN_ROUTES.find(([pattern]) => new RegExp(pattern).test(path))?.[1].at(-1)
  expect(['/', '/home', '/agent-work', '/spaces/s/tasks', '/spaces/s/tasks/t', '/spaces/s/projects', '/spaces/s/projects/p',
    '/spaces/s/projects/p/rooms', '/spaces/s/projects/p/board', '/spaces/s/projects/p/tasks/t', '/spaces/s/projects/p/files', '/spaces/s/projects/p/notes/n',
    '/spaces/s/projects/p/sources', '/spaces/s/projects/p/plugins/phd_application/board', '/spaces/s/projects/p/updates',
    '/library', '/spaces/s/library/reading', '/spaces/s/library/items/i', '/spaces/s/library/items/pdfs', '/spaces/s/sources',
    '/login', '/spaces/s/knowledge',
    '/projects', '/tasks', '/tasks/', '/projects/p', '/tasks/t'].map(last)).toEqual([
    'home/HomePage.tsx', 'home/HomePage.tsx', 'agent_work/AgentWorkPage.tsx', 'tasks/TasksModule.tsx', 'tasks/TasksModule.tsx',
    'projects/ProjectsPage.tsx', 'projects/ProjectAreaLayout.tsx', 'agent_groups/RoomMessageComposer.tsx', 'projects/board/ProjectBoardPage.tsx', 'tasks/TaskDetailPage.tsx',
    'project_files/ProjectFilesPage.tsx', 'projects/notes/ProjectNotesPage.tsx',
    'projects/SourcesAreaPage.tsx', 'plugins/PluginSlot.tsx', 'projects/ProjectAreaLayout.tsx',
    'library/ReadingWorkspace.tsx', 'library/ReadingWorkspace.tsx', 'library/LibraryItemReaderPage.tsx', undefined, 'sources/SourceChannelsPage.tsx',
    undefined, undefined,
    // Over all Spaces there are only the lists; an object's own address names its Space.
    'projects/ProjectsPage.tsx', 'tasks/TasksModule.tsx', 'tasks/TasksModule.tsx', undefined, undefined])
})
