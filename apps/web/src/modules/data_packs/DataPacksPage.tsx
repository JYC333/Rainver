import { useAppTranslation } from '../../i18n'
import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { listSystemResources, type DataPack } from '../../api/systemResources'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Select } from '../../components/ui/select'
import { MarkdownReader } from '../../components/editor/MarkdownReader'
import { useSpace } from '../../contexts/SpaceContext'
import { SpaceLink } from '../../core/spaceNav'
import { errMsg } from '../../lib/utils'

export default function DataPacksPage() {
  const { t } = useAppTranslation()
  const { activeSpaceId } = useSpace()
  if (!activeSpaceId) return <p className="p-6">{t('autonomous_resources.pick_space')}</p>
  return <DataPackLibrary key={activeSpaceId} spaceId={activeSpaceId} />
}

function DataPackLibrary({ spaceId }: { spaceId: string }) {
  const { t } = useAppTranslation()
  const [packs, setPacks] = useState<DataPack[] | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [params, setParams] = useSearchParams()
  useEffect(() => {
    const controller = new AbortController()
    listSystemResources({ spaceId, signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setPacks(result.data_packs) })
      .catch(reason => { if (!controller.signal.aborted) setError(errMsg(reason)) })
    return () => controller.abort()
  }, [spaceId, attempt])
  const packId = params.get('pack')
  const pack = packId ? packs?.find(entry => entry.id === packId) : packs?.[0]
  const version = params.get('version') ?? pack?.current_version
  const release = pack?.releases.find(entry => entry.content_version === version)
  return <div className="mx-auto w-full max-w-6xl space-y-6 p-4 md:p-6">
    <h1 className="text-xl font-semibold tracking-tight">{t('autonomous_resources.packs')}</h1>
    {error ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
      <span>{error}</span>
      <Button size="sm" variant="outline" onClick={() => { setError(''); setAttempt(value => value + 1) }}>
        {t('pagination.retry')}
      </Button>
    </div>
      : !packs ? <p role="status" className="text-sm text-muted-foreground">{t('autonomous_resources.loading_packs')}</p>
      : packs.length === 0 ? <Card>{t('autonomous_resources.empty_packs')}</Card>
      : <div className="grid items-start gap-5 lg:grid-cols-[minmax(240px,300px)_minmax(0,1fr)]">
        <Card className="min-w-0 space-y-2">
          <h2 className="text-sm font-medium">{t('autonomous_resources.pack')}</h2>
          <Select ariaLabel={t('autonomous_resources.pack')} value={pack?.id ?? ''} onChange={id => setParams({ pack: id })}
            options={packs.map(entry => ({ value: entry.id, label: entry.title }))} />
        </Card>
        {!pack ? <Card>{t('autonomous_resources.pack_unavailable')}</Card> : <Card className="min-w-0 space-y-4">
          <h2 className="text-lg font-semibold">{pack.title}</h2>
          <dl className="grid gap-2 text-sm sm:grid-cols-2">
            <div><dt className="text-muted-foreground">{t('autonomous_resources.maintainer')}</dt><dd>{pack.maintainer}</dd></div>
            <div><dt className="text-muted-foreground">{t('autonomous_resources.current_version')}</dt><dd>{pack.current_version}</dd></div>
          </dl>
          <div className="space-y-2">
            <h3 className="text-sm font-medium">{t('autonomous_resources.history')}</h3>
            <Select ariaLabel={t('autonomous_resources.history')} value={release?.content_version ?? ''} onChange={version => setParams({ pack: pack.id, version })}
              options={pack.releases.map(entry => ({ value: entry.content_version, label: entry.content_version }))} />
            {!release && <p className="text-sm text-muted-foreground">{t('autonomous_resources.version_unavailable')}</p>}
          </div>
          <div>
            <h3 className="text-sm font-medium">{t('autonomous_resources.references')}</h3>
            {pack.references.length ? <ul className="space-y-1">{pack.references.map(agent =>
              <li key={agent.id}><SpaceLink className="text-sm underline" to={`/agents/${agent.id}`}>{agent.name}</SpaceLink></li>
            )}</ul> : <p className="text-sm text-muted-foreground">{t('autonomous_resources.empty_references')}</p>}
          </div>
          {release && <MarkdownReader markdown={release.content} />}
        </Card>}
      </div>}
  </div>
}
