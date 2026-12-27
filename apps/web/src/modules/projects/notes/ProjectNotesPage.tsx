import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useAppTranslation } from '../../../i18n'
import { useParams, useSearchParams } from 'react-router-dom'
import { sessionsApi, notesCollectionsApi, providersApi, type ModelProviderOut } from '../../../api/client'
import { useSpace } from '../../../contexts/SpaceContext'
import { EmptyState } from '../../../components/ui/empty-state'
import { Skeleton } from '../../../components/ui/skeleton'
import { errMsg } from '../../../lib/utils'
import NotesPage from '../../knowledge/NotesPage'
import type { NotesSurfaceScope } from '../../knowledge/notesPageModel'
import { NotebookChatPanel } from './NotebookChatPanel'
import { WorkDocsPanel } from './WorkDocsPanel'

/**
 * The Project's notes. Notes are a Project-level surface, reachable from
 * every Area — doing an experiment, weighing a decision or finishing a Task,
 * there is somewhere in the Project to write it down.
 *
 * It mounts the source collection tree and the shared editor in the Project's folder.
 * Do not keep a second notebook. Promote to knowledge, raise as a question,
 * and link to evidence live on this editor. One component, two scopes.
 *
 * Membership is by **placement**: the surface shows what is in the hoisted
 * subtree, not what matches `primary_project_id`.
 */
export default function ProjectNotesPage() {
  const { t } = useAppTranslation()
  const { projectId = '' } = useParams()
  const [params] = useSearchParams()
  const requested = params.get('notebookSession')
  const { activeSpaceId } = useSpace()
  const [rootCollectionId, setRootCollectionId] = useState<string | null>(null)
  const [providers, setProviders] = useState<ModelProviderOut[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!projectId) return
    let cancelled = false
    setLoading(true)
    setRootCollectionId(null)
    setProviders([])
    setError(null)
    // The folder is created on first visit rather than at project creation, so
    // opening a Project always has one.
    async function verifySession() {
      if (requested === null) return
      if (!activeSpaceId || !/^[a-zA-Z0-9_-]{1,36}$/.test(requested)) throw new Error(t('agent_work.project_unavailable'))
      const row = await sessionsApi.get(requested, { spaceId: activeSpaceId })
      if (!row.notebook_chat || row.space_id !== activeSpaceId || row.project_id !== projectId || row.id !== requested)
        throw new Error(t('agent_work.project_unavailable'))
    }
    void Promise.all([
      notesCollectionsApi.ensureForProject(projectId),
      providersApi.usable().catch(() => [] as ModelProviderOut[]),
      verifySession(),
    ])
      .then(([collection, nextProviders]) => {
        if (cancelled) return
        setRootCollectionId(collection.id)
        setProviders(nextProviders.filter(provider => provider.enabled))
      })
      .catch(caught => { if (!cancelled) setError(errMsg(caught)) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [activeSpaceId, projectId, requested, t])

  const scope = useMemo<NotesSurfaceScope | null>(() => {
    if (!rootCollectionId) return null
    return {
      basePath: `/projects/${projectId}/notes`,
      // Space and Project both, so one Project's open tabs never appear in
      // another's, and a space switch does not carry them either.
      tabsScopeKey: `${activeSpaceId ?? 'none'}:project:${projectId}`,
      pinnedRootCollectionId: rootCollectionId,
      renderHeader: (actions: ReactNode) => (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-lg font-semibold">{t('knowledge_ui.desk.notes')}</h1>
          {actions}
        </div>
      ),
      wrapWorkspace: (workspace, onNotesChanged) => (
        <WorkDocsPanel key={JSON.stringify([activeSpaceId, projectId])}
          projectId={projectId} providers={providers} onNotesChanged={onNotesChanged}>
          {workspace}
        </WorkDocsPanel>
      ),
      renderAside: ({ noteTitleById, onNotesChanged }) => (
        <NotebookChatPanel
          key={JSON.stringify([activeSpaceId, projectId, requested])}
          initialSession={requested ?? undefined}
          spaceId={activeSpaceId ?? undefined}
          projectId={projectId}
          providers={providers}
          noteTitleById={noteTitleById}
          onNotebookChanged={onNotesChanged}
        />
      ),
    }
  }, [activeSpaceId, projectId, providers, rootCollectionId, requested, t])

  if (loading) {
    return (
      <div className="space-y-4 p-6">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-64 w-full" />
      </div>
    )
  }

  if (!scope) {
    return (
      <div className="p-6">
        <EmptyState
          title={t('knowledge_ui.desk.project_unavailable')}
          description={error ?? t('knowledge_ui.desk.project_unavailable_help')}
        />
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <NotesPage scope={scope} />
      </div>
    </div>
  )
}
