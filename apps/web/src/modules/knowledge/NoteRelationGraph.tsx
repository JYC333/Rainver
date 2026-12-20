import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import type { GraphProjection, GraphProjectionNode } from '@rainver/protocol'
import { SafeExternalLink } from '../../components/SafeExternalLink'
import { knowledgeApi, knowledgeSourcesApi, notesApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { useTheme } from '../../contexts/ThemeContext'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { SpaceLink, useSpaceNavigate } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'

const GraphView = lazy(() => import('../../components/graph/GraphView').then(module => ({ default: module.GraphView })))
const PREVIEW_EDGES = 12

export function NoteRelationGraph({ noteId, resolvePath, onNavigate, spaceId }: {
  noteId: string
  spaceId?: string
  resolvePath?: (path: string) => string
  onNavigate: () => void
}) {
  const destination = (node: GraphProjectionNode) => {
    const path = node.metadata?.path
    return typeof path === 'string' ? resolvePath?.(path) ?? path : null
  }
  const { t } = useAppTranslation()
  const { theme } = useTheme()
  const navigate = useSpaceNavigate()
  const [graph, setGraph] = useState<GraphProjection | 'failed' | null>(null)
  const [direction, setDirection] = useState<'all' | 'incoming' | 'outgoing'>('all')
  const [hover, setHover] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [selected, setSelected] = useState<GraphProjectionNode | null>(null)

  useEffect(() => {
    let active = true
    let controller: AbortController | undefined
    const load = () => {
      controller?.abort()
      controller = new AbortController()
      const { signal } = controller
      setGraph(null)
      setSelected(null)
      void notesApi.relationGraph(noteId, { signal, spaceId }).then(data => {
        if (active && !signal.aborted) setGraph(data)
      }, () => {
        if (active && !signal.aborted) setGraph('failed')
      })
    }
    load()
    const unsubscribe = subscribeNoteChanged(load)
    return () => {
      active = false
      controller?.abort()
      unsubscribe()
    }
  }, [noteId, spaceId])

  const visible = useMemo(() => {
    if (!graph || graph === 'failed') return null
    const matches = graph.edges.filter(edge => direction === 'all' || (direction === 'incoming' ? edge.target : edge.source) === noteId)
    const edges = expanded ? matches : matches.slice(0, PREVIEW_EDGES)
    const ids = new Set([graph.view.rootId, ...edges.flatMap(edge => [edge.source, edge.target])])
    return { ...graph, edges, nodes: graph.nodes.filter(node => ids.has(node.id)) }
  }, [graph, expanded, direction])

  if (!visible || !graph || graph === 'failed' || !graph.edges.length) {
    const key = graph === 'failed' ? 'failed' : !graph ? 'loading' : 'empty'
    return <p role="status" className="text-sm text-muted-foreground">{t(`knowledge_ui.relation_graph.${key}`)}</p>
  }

  const nodesById = new Map(visible.nodes.map(node => [node.id, node]))
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex flex-wrap gap-1">
        {(['all', 'incoming', 'outgoing'] as const).map(key => <Button key={key} size="sm" variant="ghost"
          aria-pressed={key === direction} disabled={key !== 'all' && !graph.edges.some(e => (key === 'incoming' ? e.target : e.source) === noteId)}
          onClick={() => { setDirection(key); setExpanded(false); setSelected(null); setHover(null) }}>
          {t(`knowledge_ui.desk.${key}`)}
        </Button>)}
      </div>
      <div className="h-48 sm:h-64">
        <Suspense fallback={<p role="status">{t('knowledge_ui.relation_graph.loading')}</p>}>
          <GraphView compact onViewStateChange={state => setHover(state.hoveredNodeId)} projection={visible} themeMode={theme} onNodeSelect={node => {
            const path = node && destination(node)
            if (path) {
              onNavigate()
              navigate(path)
            } else setSelected(node && node.id !== noteId ? node : null)
          }} />
        </Suspense>
      </div>
      {selected && <RelatedObject key={selected.id} node={selected} spaceId={spaceId} />}
      <ul className="max-h-36 space-y-1 overflow-y-auto text-sm">
        {visible.edges.map(edge => {
          const incoming = edge.target === noteId
          const node = nodesById.get(incoming ? edge.source : edge.target)
          if (!node) return null
          const path = destination(node)
          return <li key={edge.id} className={`break-words rounded px-1 hover:bg-accent focus-within:bg-accent ${hover === node.id ? 'bg-accent' : ''}`}>
            <span className="mr-2 text-xs text-muted-foreground">
              {t(incoming ? 'knowledge_ui.relation_graph.incoming' : 'knowledge_ui.relation_graph.outgoing')}
            </span>
            {path ? <SpaceLink to={path} onClick={onNavigate} className="underline underline-offset-2">{node.label}</SpaceLink>
              : <button type="button" onClick={() => setSelected(node)} className="text-left underline underline-offset-2">
                {node.label}
              </button>}
            {node.subtitle && <p className="line-clamp-2 text-xs text-muted-foreground">{node.subtitle}</p>}
          </li>
        })}
      </ul>
      {graph.edges.filter(e => direction === 'all' || (direction === 'incoming' ? e.target : e.source) === noteId).length > PREVIEW_EDGES && (
        <Button size="sm" variant="outline" aria-expanded={expanded} onClick={() => {
          setExpanded(!expanded)
          setSelected(null)
        }}>
          {t(expanded ? 'knowledge_ui.relation_graph.collapse' : 'knowledge_ui.relation_graph.expand')}
        </Button>
      )}
      {graph.view.truncated && <p className="text-xs text-muted-foreground">{t('knowledge_ui.relation_graph.truncated')}</p>}
    </div>
  )
}

function RelatedObject({ node, spaceId }: { node: GraphProjectionNode; spaceId?: string }) {
  const { t } = useAppTranslation()
  const [detail, setDetail] = useState<{ title: string; text?: string | null; uri?: string | null } | 'failed' | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const result = node.kind === 'source'
      ? knowledgeSourcesApi.get(node.id, { signal, spaceId }).then(source => ({ title: source.title, text: source.summary, uri: source.uri }))
      : knowledgeApi.getClaim(node.id, { signal, spaceId }).then(claim => ({ title: claim.title, text: claim.claim_text }))
    void result.then(value => {
      if (!signal.aborted) setDetail(value)
    }, () => {
      if (!signal.aborted) setDetail('failed')
    })
    return () => controller.abort()
  }, [node.id, node.kind])

  if (!detail || detail === 'failed') {
    return <p role="status" className="text-sm text-muted-foreground">
      {t(detail === 'failed' ? 'knowledge_ui.relation_graph.object_failed' : 'knowledge_ui.relation_graph.loading')}
    </p>
  }

  return <section className="max-h-32 space-y-1 overflow-y-auto rounded-md border border-border p-2 text-sm [overflow-wrap:anywhere]">
    <h3 className="font-medium">{detail.title}</h3>
    {detail.text && <p className="whitespace-pre-wrap">{detail.text}</p>}
    {detail.uri && <SafeExternalLink href={detail.uri} className="underline underline-offset-2">{detail.uri}</SafeExternalLink>}
  </section>
}
