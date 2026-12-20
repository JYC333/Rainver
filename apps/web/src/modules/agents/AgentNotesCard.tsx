import { useEffect, useState } from 'react'
import { notesCollectionsApi } from '../../api/client'
import { Card, CardTitle } from '../../components/ui/card'
import { Select } from '../../components/ui/select'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'
import type { AgentOut, NoteCollection } from '../../types/api'

type Grant = NonNullable<AgentOut['note_grant']>
export function AgentNotesCard({ grant, disabled, save }: {
  grant: Grant; disabled: boolean; save: (value: Grant) => Promise<void>
}) {
  const { t } = useAppTranslation()
  const [draft, set] = useState(grant)
  const [folders, setFolders] = useState<NoteCollection[]>([])
  useEffect(() => {
    const controller = new AbortController()
    void notesCollectionsApi.list({ signal: controller.signal }).then(rows => {
      if (!controller.signal.aborted) setFolders(rows.filter(row => !row.project_id && !row.is_hidden))
    }).catch(() => {})
    return () => controller.abort()
  }, [])
  return <Card className="space-y-3 p-4">
    <CardTitle>{t('my_agents_ui.notes.title')}</CardTitle>
    <div className="grid gap-3 sm:grid-cols-2">
      <Select ariaLabel={t('my_agents_ui.notes.title')} disabled={disabled} value={draft.mode}
        options={(['off', 'read', 'write'] as const).map(value => ({ value, label: t(`my_agents_ui.notes.${value}`) }))}
        onChange={mode => set({ ...draft, mode: mode as Grant['mode'] })} />
      <Select ariaLabel={t('my_agents_ui.notes.folder')} disabled={disabled || draft.mode === 'off'}
        value={draft.folder_id ?? ''} onChange={id => set({ ...draft, folder_id: id || null })}
        options={[{ value: '', label: t('my_agents_ui.notes.all') },
          ...(draft.folder_id && !folders.some(f => f.id === draft.folder_id)
            ? [{ value: draft.folder_id, label: t('my_agents_ui.notes.restricted'), disabled: true }] : []),
          ...folders.map(row => ({ value: row.id, label: row.name }))]} />
    </div>
    <Button size="sm" disabled={disabled || draft.mode === grant.mode && draft.folder_id === grant.folder_id}
      onClick={() => void save(draft)}>{t('my_agents_ui.notes.save')}</Button>
  </Card>
}
