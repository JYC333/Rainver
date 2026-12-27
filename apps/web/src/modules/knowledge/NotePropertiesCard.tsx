import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ArrowDown, ArrowUp, CalendarDays, CheckSquare2, ChevronDown, ChevronUp, CircleDot, Hash, Link2, ListChecks, Plus, Settings2, Tag, Type, Shapes, Compass, X } from 'lucide-react'
import type { NoteMetadata, NoteMetadataChange, NoteType, StoredNoteProperty } from '@rainver/protocol'
import { noteMetadataApi } from '../../api/noteMetadata'
import { Button } from '../../components/ui/button'
import { ConfirmDialog, Dialog, DialogContent, DialogTitle } from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { useSpace } from '../../contexts/SpaceContext'
import { publishNoteChanged, subscribeNoteChanged } from '../../core/noteEvents'
import { spacePath } from '../../core/spacePath'
import { useAppTranslation } from '../../i18n'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { errMsg } from '../../lib/utils'
import { NotePropertyOptions, NoteTypeSettings, propertyKinds } from './NoteTypeSettings'
import { currentNoteProperty, noteFieldLabel, noteMetadataKey as key, NoteValueInput, renderNoteValue, type Definition } from './NotePropertyValue'

const icons = { text: Type, number: Hash, select: CircleDot, multi_select: ListChecks, date: CalendarDays, checkbox: CheckSquare2, url: Link2, note: Link2 }
const badge = 'inline-flex shrink-0 items-center rounded-md bg-background px-2 py-1 text-xs'
const tagLocation = (tag: string) => '/knowledge/notes?' + new URLSearchParams({ surface: 'tags', tag })

function foldPreference(accountId: string, noteId: string) {
  try { return window.localStorage.getItem('note-properties/' + accountId + '/' + noteId) }
  catch { return null }
}

export function NotePropertiesCard({ noteId, spaceId, active, editable, field, canApplyTemplate, onDefaultDisplay, onTemplateApplied }: {
  onTemplateApplied?: () => Promise<void>
  noteId: string; spaceId: string; active: boolean; editable: boolean; field?: ReactNode; canApplyTemplate: boolean; onDefaultDisplay?: (mode: NoteType['display_mode'] | undefined) => void
}) {
  const { t, locale } = useAppTranslation()
  const { spaces, userId } = useSpace()
  const [typePage, setTypes] = useState<{ items: NoteType[]; can_manage: boolean }>()
  const [meta, setMeta] = useState<NoteMetadata>()
  const [fold, setFold] = useState<string | null>(() => foldPreference(userId, noteId))
  const [settings, setSettings] = useState(false)
  const [editing, setEditing] = useState<{ definition: Definition; revision: number; initial: StoredNoteProperty['value'] }>()
  const [addTag, setAddTag] = useState(false)
  const [manageTypes, setManageTypes] = useState(false)
  const [confirmation, setConfirmation] = useState<{ change: NoteMetadataChange; title: string; description?: string }>()
  const [refreshError, setRefreshError] = useState('')
  const [tag, setTag] = useState('')
  const [suggestions, setSuggestions] = useState<string[]>([])
  const [local, setLocal] = useState<Definition>()
  const [dragged, setDragged] = useState<string>()
  const [template, setTemplate] = useState('')
  const [history, setHistory] = useState<Awaited<ReturnType<typeof noteMetadataApi.history>>>()
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const refresh = useCallback(async (signal: AbortSignal) => {
    try {
      const [types, metadata] = await Promise.all([noteMetadataApi.types(spaceId, signal), noteMetadataApi.get(spaceId, noteId, signal)])
      if (!signal.aborted) { setTypes(types); setMeta(metadata); setRefreshError('') }
    } catch (failure) {
      if (!signal.aborted) setRefreshError(errMsg(failure))
    }
  }, [noteId, spaceId])
  usePeriodicRefresh(refresh, 15_000, active)
  useEffect(() => {
    if (!active) return
    let read = new AbortController()
    void refresh(read.signal)
    const unsubscribe = subscribeNoteChanged(event => {
      if (event.noteId !== noteId && event.noteId !== null) return
      read.abort()
      read = new AbortController()
      void refresh(read.signal)
    })
    return () => { read.abort(); unsubscribe() }
  }, [active, noteId, refresh])
  useEffect(() => {
    if (!active || !tag) { setSuggestions([]); return }
    const read = new AbortController()
    const timer = setTimeout(() => {
      void noteMetadataApi.tags(spaceId, tag.replace(/^#/, ''), read.signal)
        .then(items => { if (!read.signal.aborted) setSuggestions(items) }, () => {})
    }, 130)
    return () => { clearTimeout(timer); read.abort() }
  }, [active, tag, spaceId])
  const tr = (value: string) => t(key(value))
  const current = typePage?.items.find(type => type.id === meta?.type_id)
  useEffect(() => { onDefaultDisplay?.(current?.display_mode) }, [current?.display_mode, onDefaultDisplay])
  const currentName = current && ((locale.startsWith('zh') && current.name_zh) || current.name)
  const collapsed = fold === null ? !current : fold === 'collapsed'
  const canEdit = Boolean(meta?.can_edit && editable)
  const propertyDefinitions = current?.properties ?? []
  const orderOf = (value: StoredNoteProperty) => value.definition.order ?? value.revision
  const extras = Object.values(meta?.values ?? {}).filter(value => !propertyDefinitions.some(def => def.id === value.definition.id))
    .sort((first, second) => orderOf(first) - orderOf(second) || first.definition.id.localeCompare(second.definition.id))
  const localFields = extras.filter(value => value.local)
  const shown = propertyDefinitions.filter(def => def.show !== 'hidden' && (def.show === 'always' || (meta?.values[def.id]?.value != null || meta?.values[def.id]?.target_unavailable) || editing?.definition.id === def.id))
  const chips = [...shown.flatMap(def => meta?.values[def.id] ? [currentNoteProperty(meta.values[def.id]!, def)] : []), ...extras]
    .filter(value => value.value != null && value.definition.show !== 'hidden')
  const showValue = (value: StoredNoteProperty | undefined) => value?.target_unavailable ? tr('unavailableLink') : value ? renderNoteValue(value, locale, tr('yes'), tr('no')) : ''
  function toggleFold() {
    const next = collapsed ? 'expanded' : 'collapsed'
    try { window.localStorage.setItem('note-properties/' + userId + '/' + noteId, next) } catch { /* session state still works */ }
    setFold(next)
  }
  async function commit(change: NoteMetadataChange) {
    if (!canEdit || working) return
    setWorking(true); setError('')
    try {
      setMeta(await noteMetadataApi.change(spaceId, noteId, change))
      setEditing(undefined)
      if (change.action === 'template') await onTemplateApplied?.()
      if (change.action === 'tag') { setTag(''); setAddTag(false) }
      if (history) void noteMetadataApi.history(spaceId, noteId).then(setHistory, failure => setError(errMsg(failure)))
      if (change.action === 'property') setLocal(undefined)
      publishNoteChanged({ noteId, projectId: null, reason: 'edit' })
    } catch (failure) { setError(errMsg(failure)) }
    finally { setWorking(false) }
  }
  function moveLocal(id: string, to: number) {
    const source = localFields.findIndex(field => field.definition.id === id)
    if (source < 0 || to < 0 || to >= localFields.length || source === to) return
    const field = localFields[source]!
    const remaining = localFields.filter(item => item !== field)
    const before = remaining[to - 1], after = remaining[to]
    const order = before && after ? (orderOf(before) + orderOf(after)) / 2 : before ? orderOf(before) + 1 : orderOf(after!) - 1
    void commit({ action: 'local_display', property_id: id, expected: field.revision, show: field.definition.show, order })
  }

  function renderProperty(definition: Definition) {
    const saved = meta?.values[definition.id]
    const label = noteFieldLabel(definition, locale)
    const Icon = icons[definition.kind]
    const displayed = saved && currentNoteProperty(saved, definition)
    const legacy = Boolean(saved && displayed === saved && saved.definition.kind !== definition.kind || saved && displayed === saved && saved.definition !== definition && (definition.kind === 'select' || definition.kind === 'multi_select'))
    const edit = editing?.definition.id === definition.id ? editing : undefined
    const stale = edit && edit.revision !== (saved?.revision ?? 0)
    const saveValue = (value: StoredNoteProperty['value']) => {
      if (!edit) return
      const change = { action: 'property' as const, property_id: definition.id, value, expected: edit.revision }
      if (saved?.target_unavailable && value === null) setConfirmation({ change, title: tr('clearUnavailable') })
      else void commit(change)
    }
    return <div className="contents" key={definition.id}>
      <span className="flex min-w-0 items-center gap-2 self-center break-words text-sm text-muted-foreground"><Icon className="size-4 shrink-0" />{label}</span>
      <div className="min-w-0 self-center">
        {edit && canEdit ? <>
          <NoteValueInput definition={edit.definition} initial={edit.initial} spaceId={spaceId}
            cancel={() => setEditing(undefined)} save={saveValue} />
          {stale && <p role="status" className="text-xs text-destructive">{tr('changedWhileEditing')}</p>}
        </>
          : canEdit ? <Button className="h-auto min-h-8 max-w-full justify-start whitespace-normal break-all px-2 text-left" size="sm" variant="ghost"
              onClick={() => setEditing({ definition, revision: saved?.revision ?? 0, initial: legacy ? null : saved?.value ?? null })} aria-label={label}>{showValue(displayed) || <span className="text-muted-foreground">{tr('empty')}</span>}</Button>
          : <span className="break-all text-sm">{showValue(displayed) || <span className="text-muted-foreground">{tr('empty')}</span>}</span>}
        {saved?.target_title && saved.value && <Link className="ms-2 inline-flex" aria-label={saved.target_title}
          to={spacePath(spaceId, '/knowledge/notes/' + encodeURIComponent(String(saved.value)))}><Link2 className="size-4" /></Link>}
        {legacy && <span className="block text-xs text-muted-foreground">{tr('legacy')}</span>}
      </div>
    </div>
  }

  function changeType(change: Extract<NoteMetadataChange, { action: 'type' | 'restore' }>, typeId: string | null) {
    const next = typePage?.items.find(type => type.id === typeId)
    if (Boolean(current?.agent_private) === Boolean(next?.agent_private)) { void commit(change); return }
    setConfirmation({ change: { ...change, confirm_private: true }, title: tr(next?.agent_private ? 'enterPrivate' : 'leavePrivate'),
      description: next?.agent_private ? tr('previousExcerpts') : undefined })
  }
  const tagged = meta?.tags.map(item => <span key={item.tag} className={badge + ' gap-1'}>
    <Link className="hover:underline" to={spacePath(spaceId, tagLocation(item.tag))} title={item.from_body ? tr('tagBody') : undefined}>#{item.tag}</Link>
    {!collapsed && canEdit && item.manual && <Button size="icon" variant="ghost" className="size-5"
      aria-label={tr('tagRemove') + ' #' + item.tag} onClick={() => void commit({ action: 'tag', tag: item.tag, present: false })}><X className="size-3" /></Button>}
  </span>)
  const controls = <div className="flex shrink-0 items-center gap-1">
    {canEdit && <Button size="icon" variant="ghost" aria-label={tr('settings')} onClick={() => { setManageTypes(false); setSettings(true) }}><Settings2 className="size-4" /></Button>}
    <Button size="icon" variant="ghost" aria-expanded={!collapsed} aria-label={tr(collapsed ? 'expand' : 'collapse')}
      onClick={toggleFold}>{collapsed ? <ChevronDown className="size-4" /> : <ChevronUp className="size-4" />}</Button>
  </div>
  return <section aria-label={t('knowledge_ui.desk.properties')} className="mt-3 rounded-lg bg-muted/70 p-2 sm:px-3" data-note-properties>
    {collapsed && <div className="flex min-w-0 items-center justify-between gap-1">
      <div className="flex min-w-0 items-center gap-1 overflow-x-auto px-1 py-1">
        <span className={badge}>{currentName ?? tr(meta ? 'typeNone' : 'loading')}</span>
        {tagged}
        {chips.map(value => <span className={badge} key={value.definition.id}>{noteFieldLabel(value.definition, locale)} · {showValue(value)}</span>)}
      </div>
      {controls}
    </div>}
    {!collapsed && <div className="grid grid-cols-[minmax(65px,1fr)_minmax(0,2fr)] gap-x-2 gap-y-1 px-1 pt-1 sm:grid-cols-[minmax(8rem,1fr)_minmax(0,3fr)]">
      <span className="flex items-center gap-2 text-sm text-muted-foreground"><Shapes className="size-4 shrink-0" />{tr('type')}</span>
      <div className="flex min-w-0 items-center justify-between gap-1">
        {canEdit ? <Select variant="ghost" size="sm" ariaLabel={tr('type')} value={meta?.type_id ?? ''}
          onChange={id => changeType({ action: 'type', type_id: id || null }, id || null)}
          options={[{ value: '', label: tr('typeNone') }, ...(typePage?.items ?? []).filter(type => type.active || type.id === current?.id)
            .map(type => ({ value: type.id, label: (locale.startsWith('zh') && type.name_zh) || type.name }))]} />
          : <span className="text-sm">{currentName ?? tr(meta ? 'typeNone' : 'loading')}</span>}
        {controls}
      </div>
      {field && <>
        <span className="flex items-center gap-2 text-sm text-muted-foreground"><Compass className="size-4 shrink-0" />{t('focus_area.label')}</span>
        <div className="min-w-0">{field}</div>
      </>}
      {shown.map(renderProperty)}
      {extras.some(value => value.definition.show !== 'hidden') && <span className="col-span-2 mt-1 text-xs text-muted-foreground">{tr('other')}</span>}
      {extras.filter(value => value.definition.show !== 'hidden').map(value => renderProperty(value.definition))}
      <span className="flex items-center gap-2 text-sm text-muted-foreground"><Tag className="size-4" />{tr('tags')}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {tagged}
        {canEdit && !addTag && <Button className="text-muted-foreground" variant="ghost" size="sm" onClick={() => setAddTag(true)}>{tr('tagAdd')}</Button>}
        {canEdit && addTag && <form className="flex min-w-0 flex-wrap gap-1" onSubmit={event => {
          event.preventDefault()
          if (tag.trim()) void commit({ action: 'tag', tag: tag.trim().replace(/^#/, ''), present: true })
        }}>
          <Input autoFocus className="w-32" maxLength={100} value={tag} placeholder={tr('tagAdd')} aria-label={tr('tagAdd')} onChange={event => setTag(event.target.value)} />
          <Button size="icon" variant="ghost" type="submit" aria-label={tr('tagAdd')} disabled={!tag.trim()}><Plus className="size-4" /></Button>
          {suggestions.map(value => <Button key={value} size="sm" variant="ghost" type="button" onClick={() => setTag(value)}>#{value}</Button>)}
        </form>}
      </div>
    </div>}
    {(error || refreshError) && <p className="px-2 text-sm text-destructive" role="alert">{error || refreshError}</p>}
    <Dialog open={settings} onOpenChange={setSettings}>
      <DialogContent className="grid max-h-[85dvh] gap-4 overflow-y-auto">
        <DialogTitle>{tr('settings')}</DialogTitle>
        {typePage?.can_manage && <div className="flex gap-2">
          <Button size="sm" variant={!manageTypes ? 'secondary' : 'ghost'} onClick={() => setManageTypes(false)}>{tr('thisNote')}</Button>
          <Button size="sm" variant={manageTypes ? 'secondary' : 'ghost'} onClick={() => setManageTypes(true)}>{tr('manageTypes')}</Button>
        </div>}
        {manageTypes && typePage?.can_manage && <NoteTypeSettings spaceId={spaceId} types={typePage.items} spaces={spaces} initialTypeId={current?.id}
          onChanged={() => publishNoteChanged({ noteId, projectId: null, reason: 'edit' })} />}
        {canEdit && !manageTypes && <>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => setLocal({ id: crypto.randomUUID(), label: '', kind: 'text', show: 'always' })}>{tr('newProperty')}</Button>
            <Button size="sm" variant="ghost" onClick={() => void noteMetadataApi.history(spaceId, noteId).then(setHistory, failure => setError(errMsg(failure)))}>{tr('history')}</Button>
          </div>
          {local && <div className="space-y-2">
            <Input value={local.label} aria-label={tr('name')} placeholder={tr('name')} maxLength={120} onChange={event => setLocal({ ...local, label: event.target.value })} />
            <Select value={local.kind} ariaLabel={tr('property')} options={propertyKinds.map(value => ({ value, label: tr(value) }))}
              onChange={value => setLocal({ ...local, kind: value as Definition['kind'], options: undefined })} />
            <Select value={local.show} ariaLabel={tr('display')} options={['always','nonempty','hidden'].map(value => ({ value, label: tr(value) }))}
              onChange={value => setLocal({ ...local, show: value as Definition['show'] })} />
            <NotePropertyOptions definition={local} onChange={setLocal} />
            {local.label.trim() && <NoteValueInput inDialog definition={local} initial={null} spaceId={spaceId} cancel={() => setLocal(undefined)}
              save={value => void commit({ action: 'property', property_id: local.id, definition: local, value, expected: 0 })} />}
          </div>}
          {!localFields.length && !local && <p className="text-sm text-muted-foreground">{tr('noLocalProperties')}</p>}
          {localFields.map((field, index) => <div className="flex flex-wrap items-center gap-1 rounded-md bg-muted p-2"
            key={field.definition.id} onDragOver={event => { if (dragged) event.preventDefault() }} onDrop={event => {
              event.preventDefault()
              if (dragged) moveLocal(dragged, index)
              setDragged(undefined)
            }}>
            <span className="min-w-20 flex-1 text-sm">{noteFieldLabel(field.definition, locale)}</span>
            <Select size="sm" value={field.definition.show} ariaLabel={noteFieldLabel(field.definition, locale) + ' · ' + tr('display')}
              options={['always', 'nonempty', 'hidden'].map(value => ({ value, label: tr(value) }))}
              onChange={value => void commit({ action: 'local_display', property_id: field.definition.id, expected: field.revision,
                show: value as Definition['show'], order: orderOf(field) })} />
            <Button size="icon" variant="ghost" aria-label={tr('up')} disabled={index === 0}
              draggable onDragStart={() => setDragged(field.definition.id)} onDragEnd={() => setDragged(undefined)}
              onClick={() => moveLocal(field.definition.id, index - 1)}><ArrowUp className="size-4" /></Button>
            <Button size="icon" variant="ghost" aria-label={tr('down')} disabled={index === localFields.length - 1}
              onClick={() => moveLocal(field.definition.id, index + 1)}><ArrowDown className="size-4" /></Button>
            <Button size="icon" variant="ghost" aria-label={tr('remove')} onClick={() => setConfirmation({
              title: tr('remove') + ' ' + noteFieldLabel(field.definition, locale), change: {
                action: 'remove_local', property_id: field.definition.id, expected: field.revision,
              },
            })}><X className="size-4" /></Button>
          </div>)}
          {history?.map(revision => <div key={revision.revision} className="flex items-center justify-between gap-2 text-sm">
            <div>
              <span>{new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(revision.created_at))}</span>
              <p className="text-xs text-muted-foreground">{[
                ...(revision.type_changed ? [tr('type')] : []), ...(revision.tags_changed ? [tr('tags')] : []),
                ...revision.changed_properties,
              ].join(' · ')}</p>
            </div>
            <Button size="sm" variant="outline" disabled={revision.revision === meta?.revision} onClick={() =>
              changeType({ action: 'restore', revision: revision.revision, expected: meta?.revision ?? 0 }, revision.type_id)}>{tr('restore')}</Button>
          </div>)}
          {Boolean(current?.templates.length) && <div className="flex flex-wrap gap-2">
            <Select value={template} ariaLabel={tr('template')} onChange={setTemplate}
              options={(current?.templates ?? []).map(item => ({ value: item.id, label: noteFieldLabel(item, locale) }))} />
            <Button size="sm" disabled={!template || !canApplyTemplate || working} onClick={() => void commit({ action: 'template', template_id: template })}>{tr('apply')}</Button>
          </div>}
          {meta?.can_manage_grants && <div className="space-y-2">
            <p className="text-sm font-medium">{tr('agentAccess')}</p>
            {meta.grants.map(grant => <label className="flex flex-wrap items-center justify-between gap-2" key={grant.agent_id}>
              {grant.agent_name}<Select ariaLabel={grant.agent_name} value={grant.mode}
                options={(grant.mode === 'off' ? ['off', 'read'] : ['off', 'read', 'write']).map(value => ({ value, label: tr(value) }))}
                onChange={mode => void commit({ action: 'grant', agent_id: grant.agent_id, mode: mode as typeof grant.mode })} />
            </label>)}
          </div>}

        </>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </DialogContent>
    </Dialog>
    <ConfirmDialog open={Boolean(confirmation)} onOpenChange={open => { if (!open) setConfirmation(undefined) }}
      title={confirmation?.title ?? ''} description={confirmation?.description} variant="default"
      onConfirm={() => { if (confirmation) void commit(confirmation.change) }} />
  </section>
}
