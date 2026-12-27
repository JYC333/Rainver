import { useRef, useState } from 'react'
import type { NoteType } from '@rainver/protocol'
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { RichTextEditor, type RichTextEditorHandle } from '../../components/editor'
import { ConfirmDialog } from '../../components/ui/dialog'
import { noteMetadataApi } from '../../api/noteMetadata'
import { errMsg } from '../../lib/utils'
import { noteFieldLabel, noteMetadataKey as key, NoteValueInput, type Definition } from './NotePropertyValue'

export const propertyKinds: Definition['kind'][] = ['text', 'number', 'select', 'multi_select', 'date', 'checkbox', 'url', 'note']
const newProperty = (): Definition => ({ id: crypto.randomUUID(), label: '', kind: 'text', show: 'always' })
type Template = NoteType['templates'][number]
const newTemplate = (): Template => ({ id: crypto.randomUUID(), label: '', body: { type: 'doc', content: [] }, values: {} })

function move<T>(items: T[], from: number, to: number) {
  if (to < 0 || to >= items.length) return items
  const next = [...items]
  next.splice(to, 0, next.splice(from, 1)[0]!)
  return next
}

export function NotePropertyOptions({ definition, onChange }: {
  definition: Definition; onChange: (definition: Definition) => void
}) {
  const { t } = useAppTranslation()
  if (definition.kind !== 'select' && definition.kind !== 'multi_select') return null
  const options = definition.options ?? []
  return <div className="space-y-1.5">
    {options.map(option => <div className="flex items-center gap-1" key={option.id}>
      <Input aria-label={t(key('option'))} placeholder={t(key('option'))} value={option.label} maxLength={120}
        onChange={event => onChange({ ...definition, options: options.map(item =>
          item.id === option.id ? { ...item, label: event.target.value } : item) })} />
      <Button variant="ghost" size="icon" aria-label={t(key('remove'))}
        onClick={() => onChange({ ...definition, options: options.filter(item => item.id !== option.id) })}><X className="size-4" /></Button>
    </div>)}
    <Button size="sm" variant="ghost" disabled={options.length >= 40} onClick={() => onChange({ ...definition,
      options: [...options, { id: crypto.randomUUID(), label: '' }],
    })}>{t(key('addOption'))}</Button>
  </div>
}

export function NoteTypeSettings({ spaceId, types, spaces, onChanged, initialTypeId }: {
  initialTypeId?: string; spaceId: string; types: NoteType[]; spaces: { id: string; name: string }[]; onChanged: () => void
}) {
  const { t, locale } = useAppTranslation()
  const [draft, setDraft] = useState<NoteType | null>(() => types.find(type => type.id === initialTypeId) ?? null)
  const templateEditors = useRef(new Map<string, RichTextEditorHandle>())
  const [confirm, setConfirm] = useState<NoteType>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState('')
  const [dragged, setDragged] = useState<number | null>(null)
  const [templateField, setTemplateField] = useState<{ template: string; property: string } | null>(null)
  const tr = (value: string) => t(key(value))
  function setProperty(index: number, property: Definition) {
    setDraft(previous => previous && { ...previous, properties: previous.properties.map((item, i) => i === index ? property : item) })
  }
  function setTemplate(template: Template) {
    setDraft(previous => previous && { ...previous, templates: previous.templates.map(item => item.id === template.id ? template : item) })
  }
  async function save(current: NoteType, confirmed = false) {
    const { id, space_id: _space, builtin: _builtin, revision, ...body } = current
    body.templates = body.templates.map(template => ({
      ...template, body: templateEditors.current.get(template.id)?.getSnapshot().content_json ?? template.body,
    }))
    const old = types.find(type => type.id === id)
    const privacyChange = Boolean(old && old.agent_private !== body.agent_private)
    if (privacyChange && !confirmed) { setConfirm(current); return }
    setBusy(true); setError('')
    try {
      setDraft(await noteMetadataApi.saveType(spaceId, { ...body, expected_revision: revision || undefined, confirm_private: privacyChange }, id || undefined))
      onChanged()
    } catch (failure) { setError(errMsg(failure)) }
    finally { setBusy(false) }
  }
  return <div className="space-y-3">
    <ConfirmDialog open={Boolean(confirm)} onOpenChange={open => { if (!open) setConfirm(undefined) }}
      title={tr('confirmPrivate')} description={confirm?.agent_private ? tr('previousExcerpts') : undefined}
      variant="default" onConfirm={() => { if (confirm) void save(confirm, true) }} />
    {!types.length && <p className="text-sm text-muted-foreground">{tr('noTypes')}</p>}
    <Select value={draft?.id ?? ''} ariaLabel={tr('manageTypes')} onChange={id => setDraft(types.find(type => type.id === id) ?? null)}
      options={[{ value: '', label: tr('typeNone') }, ...types.map(type => ({ value: type.id, label: (locale.startsWith('zh') && type.name_zh) || type.name }))]} />
    <Button variant="outline" size="sm" onClick={() => setDraft({ id: '', space_id: spaceId, builtin: null, revision: 0,
      name: '', display_mode: 'document', agent_private: false, active: true, properties: [], templates: [] })}>
      <Plus className="size-4" />{tr('newType')}
    </Button>
    {draft && <>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">{tr('name')}<Input value={draft.name} maxLength={120}
          onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <label className="grid gap-1 text-sm">{tr('languageZh')}<Input value={draft.name_zh ?? ''} maxLength={120}
          onChange={event => setDraft({ ...draft, name_zh: event.target.value || null })} /></label>
        <div className="grid gap-1 text-sm"><span>{tr('display')}</span><Select ariaLabel={tr('display')} value={draft.display_mode}
          options={['document', 'outline'].map(value => ({ value, label: tr(value) }))}
          onChange={value => setDraft({ ...draft, display_mode: value as NoteType['display_mode'] })} /></div>
      </div>
      <label className="flex min-h-8 items-center gap-2"><input type="checkbox" checked={draft.active} onChange={event => setDraft({ ...draft, active: event.target.checked })} />{tr('active')}</label>
      <label className="flex min-h-8 items-center gap-2"><input type="checkbox" checked={draft.agent_private} onChange={event => setDraft({ ...draft, agent_private: event.target.checked })} />{tr('private')}</label>
      <p className="text-sm text-muted-foreground">{tr('privacyHelp')}</p>
      {draft.properties.map((property, index) => <div className="space-y-2 rounded-lg bg-muted p-3" key={property.id}
        onDragOver={event => { if (dragged !== null) event.preventDefault() }} onDrop={event => {
          event.preventDefault()
          if (dragged !== null) setDraft({ ...draft, properties: move(draft.properties, dragged, index) })
          setDragged(null)
        }}>
        <div className="flex flex-wrap items-center gap-1.5">
          <Input className="min-w-20 flex-1" value={property.label} aria-label={tr('name')} placeholder={tr('name')} maxLength={120}
            onChange={event => setProperty(index, { ...property, label: event.target.value })} />
          <Button variant="ghost" size="icon" aria-label={tr('up')} disabled={index === 0}
            draggable onDragStart={() => setDragged(index)} onDragEnd={() => setDragged(null)}
            onClick={() => setDraft({ ...draft, properties: move(draft.properties, index, index - 1) })}><ArrowUp /></Button>
          <Button variant="ghost" size="icon" aria-label={tr('down')} disabled={index === draft.properties.length - 1}
            onClick={() => setDraft({ ...draft, properties: move(draft.properties, index, index + 1) })}><ArrowDown /></Button>
          <Button variant="ghost" size="icon" aria-label={tr('remove')}
            onClick={() => setDraft({ ...draft, properties: draft.properties.filter(item => item.id !== property.id),
              templates: draft.templates.map(item => ({ ...item, values: Object.fromEntries(Object.entries(item.values).filter(([id]) => id !== property.id)) })) })}><X /></Button>
        </div>
        <div className="flex flex-wrap gap-2">
          <Select size="sm" value={property.kind} ariaLabel={tr('property')} options={propertyKinds.map(value => ({ value, label: tr(value) }))}
            onChange={value => setProperty(index, { ...property, kind: value as Definition['kind'], options: undefined })} />
          <Select size="sm" value={property.show} ariaLabel={tr('display')} options={['always', 'nonempty', 'hidden'].map(value => ({ value, label: tr(value) }))}
            onChange={value => setProperty(index, { ...property, show: value as Definition['show'] })} />
        </div>
        <NotePropertyOptions definition={property} onChange={definition => setProperty(index, definition)} />
      </div>)}
      <Button size="sm" variant="outline" onClick={() => setDraft({ ...draft, properties: [...draft.properties, newProperty()] })}>{tr('newProperty')}</Button>
      {draft.templates.map(template => <div className="space-y-2 rounded-lg bg-muted p-3" key={template.id}>
        <div className="flex gap-2">
          <Input aria-label={tr('template')} placeholder={tr('template')} value={template.label} maxLength={120}
            onChange={event => setTemplate({ ...template, label: event.target.value })} />
          <Button variant="ghost" size="icon" aria-label={tr('remove')} onClick={() =>
            setDraft({ ...draft, templates: draft.templates.filter(item => item.id !== template.id) })}><X /></Button>
        </div>
        <div className="rounded-md bg-background p-2" aria-label={tr('templateBody')}>
          <RichTextEditor key={draft.id + '/' + template.id} initialContent={template.body}
            ref={editor => { if (editor) templateEditors.current.set(template.id, editor); else templateEditors.current.delete(template.id) }} />
        </div>
        {draft.properties.filter(property => property.kind !== 'note').map(property => <div className="flex flex-wrap gap-2" key={property.id}>
          <Button size="sm" variant="ghost" onClick={() => setTemplateField({ template: template.id, property: property.id })}>
            {noteFieldLabel(property, locale)} · {String(template.values[property.id] ?? tr('empty'))}
          </Button>
          {templateField?.template === template.id && templateField.property === property.id &&
            <NoteValueInput inDialog definition={property} initial={template.values[property.id] ?? null} spaceId={spaceId} cancel={() => setTemplateField(null)}
              save={value => { setTemplate({ ...template, values: { ...template.values, [property.id]: value } }); setTemplateField(null) }} />}
        </div>)}
      </div>)}
      <Button size="sm" variant="outline" onClick={() => setDraft({ ...draft, templates: [...draft.templates, newTemplate()] })}>{tr('newTemplate')}</Button>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!draft.name.trim() || busy} onClick={() => void save(draft)}>{tr('save')}</Button>
        {!!draft.id && spaces.some(space => space.id !== spaceId) && <>
          <Select size="sm" ariaLabel={tr('copy')} value={target} onChange={setTarget}
            options={spaces.filter(space => space.id !== spaceId).map(space => ({ value: space.id, label: space.name }))} />
          <Button size="sm" variant="outline" disabled={!target || busy} onClick={() => {
            setBusy(true); setError('')
            void noteMetadataApi.copyType(spaceId, draft.id, target).then(() => setTarget(''), failure => setError(errMsg(failure))).finally(() => setBusy(false))
          }}>{tr('copy')}</Button>
        </>}
      </div>
    </>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>
}
