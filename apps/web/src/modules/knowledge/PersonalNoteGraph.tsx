import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import type { MyNoteGraph, MyNotesOrganizer } from '@rainver/protocol'
import { notesApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '../../components/ui/dialog'
import { Select } from '../../components/ui/select'
import { useTheme } from '../../contexts/ThemeContext'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { useAppTranslation } from '../../i18n'
import { folderLabel } from './NotesWorkbenchResults'

const GraphView = lazy(() => import('../../components/graph/GraphView').then(module => ({ default: module.GraphView })))

function loadGraph(query: string, signal: AbortSignal) {
  return notesApi.personalGraph(new URLSearchParams(query), signal)
}

export function useNoteRelations<T>(query: string | undefined, read: (key: string, signal: AbortSignal) => Promise<T>) {
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState<{ query: string; data: T | null }>()
  const sequence = useRef(0)
  const refresh = useCallback(async (signal: AbortSignal) => {
    if (query === undefined) return
    const request = ++sequence.current
    const data = await read(query, signal).catch(() => null)
    if (!signal.aborted && request === sequence.current) setResult({ query, data })
  }, [query, read, retry])
  useEffect(() => {
    setResult(undefined)
    if (query === undefined) return
    const controller = new AbortController()
    const reload = () => void refresh(controller.signal)
    reload()
    const stop = subscribeNoteChanged(reload)
    window.addEventListener('focus', reload)
    return () => { controller.abort(); stop(); window.removeEventListener('focus', reload) }
  }, [refresh])
  usePeriodicRefresh(refresh, 15_000, query !== undefined)
  return { result: result && result.query === query ? result.data : undefined, retry: () => setRetry(n => n + 1) }
}

export function PersonalNoteGraph({ catalog, root, close, read = loadGraph }: {
  catalog: MyNotesOrganizer; root?: string; close: () => void
  read?: (query: string, signal: AbortSignal) => Promise<MyNoteGraph>
}) {
  const { t } = useAppTranslation()
  const { theme } = useTheme()
  const navigate = useNavigate()
  const [depth, setDepth] = useState(root ? 1 : 0)
  const [source, setSource] = useState('')
  const [project, setProject] = useState('')
  const [folder, setFolder] = useState('')
  const folders = [...catalog.folders, ...catalog.source_folders ?? []]
  const selected = folders.find(item => item.id === folder)
  const params = new URLSearchParams()
  if (root && depth) { params.set('root', root); params.set('depth', String(depth)) }
  if (source) params.set('source', source)
  if (project) params.set('project', project)
  if (folder) params.set(selected?.space_id === catalog.personal_space_id && !selected.project_id ? 'personal_folder' : 'folder', folder)
  const valid = (!source || catalog.spaces.some(row => row.id === source)) &&
    (!project || catalog.projects.some(row => row.id === project)) && (!folder || selected)
  const { result, retry } = useNoteRelations(valid ? params.toString() : undefined, read)
  const graph = result?.graph
  const open = (path: unknown) => {
    if (typeof path === 'string') { close(); navigate(path) }
  }
  return <Dialog open onOpenChange={value => { if (!value) close() }}>
    <DialogContent className="max-h-[90dvh] w-[calc(100%-1rem)] max-w-4xl space-y-3 overflow-y-auto" aria-describedby={undefined}>
      <DialogTitle>{t('knowledge_ui.workbench.graph')}</DialogTitle>
      {root && <div className="flex flex-wrap items-center gap-1">
        <Button size="sm" variant={!depth ? 'default' : 'outline'} onClick={() => setDepth(0)}>{t('knowledge_ui.workbench.globalGraph')}</Button>
        <span className="px-1 text-sm">{t('knowledge_ui.workbench.localGraph')} · {t('knowledge_ui.workbench.depth')}</span>
        {[1, 2, 3].map(n => <Button key={n} size="sm" variant={depth === n ? 'default' : 'outline'}
          aria-pressed={depth === n} onClick={() => setDepth(n)}>{n}</Button>)}
      </div>}
      <div className="grid min-w-0 gap-2 sm:grid-cols-3">
        <Select overlay value={source} onChange={setSource} ariaLabel={t('knowledge_ui.workbench.spaceFilter')}
          options={[{ value: '', label: t('knowledge_ui.workbench.spaceFilter') }, ...catalog.spaces.map(row => ({ value: row.id, label: row.name }))]} />
        <Select overlay value={project} onChange={setProject} ariaLabel={t('knowledge_ui.workbench.projectFilter')}
          options={[{ value: '', label: t('knowledge_ui.workbench.projectFilter') }, ...catalog.projects.map(row => ({ value: row.id, label: row.name }))]} />
        <Select overlay value={folder} onChange={setFolder} ariaLabel={t('knowledge_ui.workbench.folderFilter')}
          options={[{ value: '', label: t('knowledge_ui.workbench.folderFilter') }, ...folders.map(row => ({ value: row.id,
            label: (row.project_id || row.space_id === catalog.personal_space_id ? folderLabel(row.id, catalog) : row.name)
              + ' · ' + catalog.spaces.find(s => s.id === row.space_id)?.name }))]} />
      </div>
      {graph?.nodes.length ? <>
        <div className="h-[36dvh] min-w-0">
          <Suspense fallback={t('knowledge_ui.relation_graph.loading')}>
            <GraphView compact projection={graph} themeMode={theme} onNodeSelect={node => open(node?.metadata?.path)} />
          </Suspense>
        </div>
        {graph.view.truncated && <p>{t('knowledge_ui.relation_graph.truncated')}</p>}
        <ul className="max-h-32 divide-y divide-border overflow-y-auto text-sm">{graph.nodes.map(node => <li key={node.id}>
          <Link onClick={close} to={String(node.metadata?.path)} className="block break-words py-1.5 hover:underline">
            {node.label} <span className="text-xs text-muted-foreground">· {node.subtitle}</span>
          </Link>
        </li>)}</ul>
      </> : <p role="status">{t(!valid ? 'knowledge_ui.workbench.filterUnavailable' : result === null
        ? 'knowledge_ui.relation_graph.failed' : result ? 'knowledge_ui.relation_graph.empty' : 'knowledge_ui.relation_graph.loading')}</p>}
      {result === null && <Button variant="outline" size="sm" onClick={retry}>{t('knowledge_ui.mine.retry')}</Button>}
    </DialogContent>
  </Dialog>
}
