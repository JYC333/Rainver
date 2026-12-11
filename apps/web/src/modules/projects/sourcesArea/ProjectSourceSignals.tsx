import { readingHref } from '../../library/readingLinks'
import { useEffect, useState, type ReactNode } from 'react'
import { CheckCircle, FileText, Target } from 'lucide-react'
import { readerApi, sourcesApi } from '../../../api/client'
import { SpaceLink as Link } from '../../../core/spaceNav'
import { Badge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import { Skeleton } from '../../../components/ui/skeleton'
import { useAppTranslation } from '../../../i18n'
import { errMsg } from '../../../lib/utils'
import { Card } from '../../../components/ui/card'
import type { SourceChannel } from '../../../types/api'

const fetchEvidence = async (projectId: string) =>
  (await sourcesApi.evidence({ project_id: projectId, status: 'active', limit: 5 })).items
const fetchRecommendations = async (projectId: string) =>
  (await sourcesApi.postProcessingDecisions({ project_id: projectId, exclude_not_relevant: true, limit: 5 })).items
const fetchAnnotations = async (projectId: string) => (await readerApi.listByProject(projectId, 5)).items

function SignalRead<T>({ projectId, read, children }: {
  projectId: string
  read: (projectId: string) => Promise<T[]>
  children: (items: T[]) => ReactNode
}) {
  const { t } = useAppTranslation()
  const [result, setResult] = useState<{ items: T[] } | { error: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let current = true
    void read(projectId).then(items => {
      if (current) setResult({ items })
    }, error => {
      if (current) setResult({ error: errMsg(error) })
    })
    return () => { current = false }
  }, [projectId, read, attempt])

  if (result === null) return <Skeleton className="h-10 w-full" />
  if ('error' in result) return (
    <div role="alert" className="space-y-2 text-xs text-destructive">
      <p>{result.error}</p>
      <Button size="sm" variant="outline" onClick={() => { setResult(null); setAttempt(value => value + 1) }}>
        {t('pagination.retry')}
      </Button>
    </div>
  )
  return children(result.items)
}

/**
 * What the Project's bound sources have produced beyond the raw item list:
 * active evidence, post-processing relevance decisions, and shared reader
 * annotations.
 */
export function ProjectSourceSignals({
  projectId,
  channels,
}: {
  projectId: string
  channels: SourceChannel[]
}) {
  if (!projectId) return null

  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Derived from these sources</h2>
      <div className="grid gap-3 lg:grid-cols-3">
        <Card className="p-4">
          <div className="mb-3 flex items-center gap-2 text-muted-foreground">
            <CheckCircle className="size-3.5" />
            <span className="text-xs font-medium uppercase tracking-wide">Active evidence</span>
          </div>
          <SignalRead key={projectId} projectId={projectId} read={fetchEvidence}>
            {evidence => evidence.length === 0 ? (
              <p className="text-xs text-muted-foreground">No active evidence is linked to this project.</p>
            ) : (
              <div className="space-y-2">
                {evidence.map(row => (
                  <div key={row.id} className="min-w-0">
                    <p className="truncate text-sm font-medium">{row.title}</p>
                    <p className="line-clamp-2 text-xs text-muted-foreground">{row.content_excerpt ?? row.source_uri ?? row.evidence_type}</p>
                  </div>
                ))}
              </div>
            )}
          </SignalRead>
        </Card>

        <Card className="p-4">
          <div className="mb-3 flex items-center gap-2 text-muted-foreground">
            <Target className="size-3.5" />
            <span className="text-xs font-medium uppercase tracking-wide">Source recommendations</span>
          </div>
          <SignalRead key={projectId} projectId={projectId} read={fetchRecommendations}>
            {recommendations => recommendations.length === 0 ? (
              <p className="text-xs text-muted-foreground">No post-processing recommendations for this project yet.</p>
            ) : (
              <div className="space-y-2">
                {recommendations.map(decision => {
                  const channel = channels.find(item => item.id === decision.source_channel_id)
                  return (
                    <div key={decision.id} className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <Badge variant={decision.relevance === 'relevant' ? 'default' : decision.relevance === 'maybe' ? 'outline' : 'muted'}>
                          {decision.relevance}
                        </Badge>
                        {decision.confidence !== null && <Badge variant="muted">{Math.round(decision.confidence * 100)}%</Badge>}
                      </div>
                      <p className="mt-1 truncate text-sm font-medium">{decision.item.title ?? decision.source_item_id}</p>
                      <p className="line-clamp-2 text-xs text-muted-foreground">{decision.reason ?? decision.item.source_domain ?? decision.review_status}</p>
                      {channel && (
                        <Link to={`/sources/${channel.source_connection_id}`} className="mt-1 block text-xs text-accent-foreground hover:underline">
                          {channel.source_name}
                        </Link>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </SignalRead>
        </Card>

        <Card className="p-4">
          <div className="mb-3 flex items-center gap-2 text-muted-foreground">
            <FileText className="size-3.5" />
            <span className="text-xs font-medium uppercase tracking-wide">Reader annotations</span>
          </div>
          <SignalRead key={projectId} projectId={projectId} read={fetchAnnotations}>
            {annotations => annotations.length === 0 ? (
              <p className="text-xs text-muted-foreground">No shared reader annotations from sources bound to this project.</p>
            ) : (
              <div className="space-y-2">
                {annotations.map(annotation => (
                  annotation.document_type === 'source_item' ? (
                    <Link
                      key={annotation.id}
                      to={readingHref({ source_item_id: annotation.document_id, reader_origin: 'project' }, projectId, 'settings')}
                      className="-mx-1 block min-w-0 rounded px-1 py-0.5 transition-colors hover:bg-muted/50"
                    >
                      <p className="text-xs capitalize text-muted-foreground">{annotation.annotation_type}</p>
                      <p className="line-clamp-2 text-sm italic">{annotation.quote_text}</p>
                    </Link>
                  ) : (
                    <div key={annotation.id} className="min-w-0">
                      <p className="text-xs capitalize text-muted-foreground">{annotation.annotation_type}</p>
                      <p className="line-clamp-2 text-sm italic">{annotation.quote_text}</p>
                    </div>
                  )
                ))}
              </div>
            )}
          </SignalRead>
        </Card>
      </div>
    </section>
  )
}
