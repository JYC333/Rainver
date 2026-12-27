import { useEffect, useState } from 'react'
import type { NoteType } from '@rainver/protocol'
import { noteMetadataApi } from '../../api/noteMetadata'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '../../components/ui/dialog'
import { Select } from '../../components/ui/select'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import { noteFieldLabel, noteMetadataKey as key } from './NotePropertyValue'

export function NoteTemplateDialog({ spaceId, close, create, busy }: {
  spaceId: string; close: () => void; create: (type: string, template?: string) => void; busy: boolean
}) {
  const { t, locale } = useAppTranslation()
  const [items, setItems] = useState<NoteType[]>([])
  const [selected, setSelected] = useState('')
  const [templateId, setTemplateId] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void noteMetadataApi.types(spaceId, controller.signal).then(page => {
      if (!controller.signal.aborted) setItems(page.items.filter(item => item.active))
    }, failure => { if (!controller.signal.aborted) setError(errMsg(failure)) }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [spaceId])
  const type = items.find(item => item.id === selected)
  return <Dialog open onOpenChange={open => { if (!open && !busy) close() }}>
    <DialogContent>
      <DialogTitle>{t(key('createTypedNote'))}</DialogTitle>
      {(loading || (!error && !items.length)) && <p role="status" className="text-sm text-muted-foreground">{t(key(loading ? 'loading' : 'noTypes'))}</p>}
      <Select disabled={loading || !items.length} value={selected} ariaLabel={t(key('type'))} options={items.map(item => ({
        value: item.id, label: (locale.startsWith('zh') && item.name_zh) || item.name,
      }))} onChange={value => { setSelected(value); setTemplateId('') }} />
      {Boolean(type?.templates.length) && <Select value={templateId} ariaLabel={t(key('template'))} options={[
        { value: '', label: t(key('empty')) }, ...(type?.templates ?? []).map(item => ({ value: item.id, label: noteFieldLabel(item, locale) })),
      ]} onChange={setTemplateId} />}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={close}>{t(key('cancel'))}</Button>
        <Button disabled={!type || busy} onClick={() => create(selected, templateId || undefined)}>{t('knowledge_ui.workbench.newNote')}</Button>
      </div>
    </DialogContent>
  </Dialog>
}
