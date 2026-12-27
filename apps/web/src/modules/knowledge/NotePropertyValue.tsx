import { useEffect, useState } from 'react'
import type { NoteType, StoredNoteProperty } from '@rainver/protocol'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'
import { DatePicker } from '../../components/ui/date-picker'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { notesApi } from '../../api/knowledge'

export type Definition = NoteType['properties'][number]
type Value = StoredNoteProperty['value']
export const noteMetadataKey = (key: string) => 'knowledge_ui.metadata.' + key
export function noteFieldLabel(field: { label: string; label_zh?: string }, language: string) {
  return (language.startsWith('zh') && field.label_zh) || field.label
}
export function renderNoteValue(stored: StoredNoteProperty, language: string, yes: string, no: string) {
  const { value, definition } = stored
  if (value === null) return stored.target_title ?? ''
  if (definition.kind === 'date' && typeof value === 'string') {
    const day = new Date(value + 'T00:00:00Z')
    if (Number.isFinite(day.valueOf())) return new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeZone: 'UTC' }).format(day)
  }
  if (typeof value === 'boolean') return value ? yes : no
  if (definition.kind === 'note') return stored.target_title ?? ''
  if (definition.kind === 'select' || definition.kind === 'multi_select') {
    return (Array.isArray(value) ? value : [value]).map(id => {
      const option = definition.options?.find(item => item.id === id)
      return option ? noteFieldLabel(option, language) : String(id)
    }).join(', ')
  }
  return String(value)
}

export function currentNoteProperty(saved: StoredNoteProperty, definition?: Definition) {
  if (!definition || definition.kind !== saved.definition.kind) return saved
  if ((definition.kind === 'select' || definition.kind === 'multi_select') &&
      (Array.isArray(saved.value) ? saved.value : [saved.value]).some(value =>
        value != null && !definition.options?.some(option => option.id === value))) return saved
  return { ...saved, definition }
}

export function NoteValueInput({ definition, initial, spaceId, save, cancel, inDialog }: {
  definition: Definition; initial: Value; inDialog?: boolean; spaceId: string; save: (value: Value) => void; cancel: () => void
}) {
  const { t, locale } = useAppTranslation()
  const [draft, setDraft] = useState<Value>(initial)
  const [search, setSearch] = useState('')
  const [matches, setMatches] = useState<{ id: string; title: string }[]>([])
  const label = noteFieldLabel(definition, locale)
  const optionList = (definition.options ?? []).map(option => ({ value: option.id, label: noteFieldLabel(option, locale) }))
  useEffect(() => {
    if (definition.kind !== 'note' || !search.trim()) { setMatches([]); return }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void notesApi.list({ q: search, status: 'active', limit: 12 }, { spaceId, signal: controller.signal })
        .then(page => { if (!controller.signal.aborted) setMatches(page.items) }, () => { if (!controller.signal.aborted) setMatches([]) })
    }, 180)
    return () => { clearTimeout(timer); controller.abort() }
  }, [definition.kind, search, spaceId])
  const finish = () => {
    if (definition.kind === 'number') save(draft === '' || draft === null ? null : Number(draft))
    else save(draft === '' ? null : draft)
  }
  return <div className="flex min-w-0 flex-wrap items-center gap-1.5" onKeyDown={event => {
    if (event.key === 'Escape' && !event.defaultPrevented) cancel()
  }}>
    {definition.kind === 'select' ? <Select size="sm" value={String(draft ?? '')} ariaLabel={label}
      options={[{ value: '', label: t(noteMetadataKey('empty')) }, ...optionList]} onChange={setDraft} />
    : definition.kind === 'multi_select' ? <div className="flex flex-wrap gap-2" aria-label={label}>
      {optionList.map(option => {
        const selected = Array.isArray(draft) ? draft : []
        return <label key={option.value} className="flex min-h-8 items-center gap-1.5">
          <input type="checkbox" checked={selected.includes(option.value)} onChange={event =>
            setDraft(event.target.checked ? [...selected, option.value] : selected.filter(value => value !== option.value))} />{option.label}
        </label>
      })}
    </div>
    : definition.kind === 'checkbox' ? <Select size="sm" value={draft === null ? '' : String(draft)} ariaLabel={label}
      options={['', 'true', 'false'].map(value => ({ value, label: t(noteMetadataKey(value === '' ? 'empty' : value === 'true' ? 'yes' : 'no')) }))}
      onChange={value => setDraft(value === '' ? null : value === 'true')} />
    : definition.kind === 'date' ? <DatePicker value={String(draft ?? '')} ariaLabel={label} onChange={setDraft} portal={!inDialog} />
    : definition.kind === 'note' ? <>
      <Input type="search" aria-label={t(noteMetadataKey('noteSearch'))} autoFocus value={search} onChange={event => setSearch(event.target.value)} />
      <Select size="sm" value={String(draft ?? '')} ariaLabel={label} onChange={setDraft}
        options={[{ value: '', label: t(noteMetadataKey('empty')) }, ...matches.map(note => ({ value: note.id, label: note.title }))]} />
    </> : <Input aria-label={label} autoFocus value={String(draft ?? '')}
      className="min-w-24 flex-1" maxLength={definition.kind === 'url' ? 2048 : 4000}
      type={definition.kind === 'number' ? 'number' : definition.kind === 'url' ? 'url' : 'text'}
      onChange={event => setDraft(event.target.value)} onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); finish() }
      }} />}
    <Button size="sm" variant="outline" onClick={finish}>{t(noteMetadataKey('save'))}</Button>
    <Button size="sm" variant="ghost" onClick={() => save(null)}>{t(noteMetadataKey('clear'))}</Button>
    <Button size="sm" variant="ghost" onClick={cancel}>{t(noteMetadataKey('cancel'))}</Button>
  </div>
}
