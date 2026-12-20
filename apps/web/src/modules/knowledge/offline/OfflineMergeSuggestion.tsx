import { useEffect, useState } from 'react'
import { offlineMergeBlockText, type OfflineBody, type OfflineNote } from '@rainver/protocol'
import { Button } from '../../../components/ui/button'
import { Select } from '../../../components/ui/select'
import { useAppTranslation } from '../../../i18n'
import type { OfflineNotes } from './engine'

function mergeBlock(original: OfflineBody, local: OfflineBody, cloud: OfflineBody) {
  const candidates = local.content.flatMap((block, index) => {
    const id = (block.attrs as { blockId?: string } | undefined)?.blockId
    if (!id) return []
    const match = (source: OfflineBody) => source.content.find(node => (node.attrs as { blockId?: string } | undefined)?.blockId === id)
    const a = offlineMergeBlockText(match(original))
    const b = offlineMergeBlockText(block)
    const c = offlineMergeBlockText(match(cloud))
    return a !== undefined && b !== undefined && c !== undefined && a !== b && a !== c && b !== c ? [{ id, index, text: b }] : []
  })
  return candidates.length === 1 ? candidates[0] : undefined
}

export function OfflineMergeSuggestion({ engine, local, original, cloud, onUse }: {
  engine: OfflineNotes; local: OfflineBody; original: OfflineNote; cloud: OfflineNote; onUse: (body: OfflineBody) => void
}) {
  const { t } = useAppTranslation()
  const [enabled, setEnabled] = useState(false)
  const [providers, setProviders] = useState<Awaited<ReturnType<OfflineNotes['mergeProviders']>>>([])
  const [provider, setProvider] = useState('')
  const [suggestion, setSuggestion] = useState('')
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [controller, setController] = useState<AbortController>()
  const candidate = mergeBlock(original.detail.content_json as OfflineBody, local, cloud.detail.content_json as OfflineBody)
  useEffect(() => {
    if (!enabled) return
    const request = new AbortController()
    setController(request)
    setFailed(false)
    void engine.mergeProviders(request.signal).then(rows => {
      if (!request.signal.aborted) { setProviders(rows); setFailed(!rows.length) }
    }, () => { if (!request.signal.aborted) setFailed(true) })
    return () => request.abort()
  }, [enabled, engine])
  if (!candidate) return null
  return <div className="space-y-2 rounded-md border border-border px-3 py-2">
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={enabled} onChange={event => {
        setEnabled(event.target.checked); setSuggestion(''); setBusy(false)
      }} />{t('knowledge_ui.offline.ai')}
    </label>
    {enabled && <>
      <p className="text-sm text-muted-foreground">{t('knowledge_ui.offline.aiPrivacy')}</p>
      {providers.length > 0 && <div className="flex flex-wrap gap-2">
        <Select overlay value={provider} onChange={setProvider} ariaLabel={t('knowledge_ui.offline.aiProvider')}
          options={[{ value: '', label: t('knowledge_ui.offline.aiProvider') }, ...providers.map(item => ({
            value: item.id, label: item.default_model ? item.name + ' · ' + item.default_model : item.name,
          }))]} />
        <Button size="sm" variant="outline" disabled={busy || !provider} onClick={() => {
          if (!controller) return
          setBusy(true)
          setFailed(false)
          setSuggestion('')
          void engine.suggestMerge({ provider, note: cloud.id, ancestor: original.base, head: cloud.base,
            block: candidate.id, text: candidate.text }, controller.signal)
            .then(text => { if (!controller.signal.aborted) setSuggestion(text) }, () => {
              if (!controller.signal.aborted) setFailed(true)
            }).finally(() => { if (!controller.signal.aborted) setBusy(false) })
        }}>{t('knowledge_ui.offline.aiRequest')}</Button>
      </div>}
      {failed && <p role="status" className="text-sm text-muted-foreground">{t('knowledge_ui.offline.aiFailed')}</p>}
      {suggestion && <>
        <p className="whitespace-pre-wrap break-words text-sm">{suggestion}</p>
        <Button size="sm" variant="outline" onClick={() => {
          const body = structuredClone(local)
          body.content[candidate.index].content = [{ type: 'text', text: suggestion }]
          onUse(body)
        }}>{t('knowledge_ui.offline.aiUse')}</Button>
      </>}
    </>}
  </div>
}
