import { transferKey, useNoteMarkdownExport } from './NoteMarkdownTransfer'
import { ConfirmDialog, Dialog, DialogContent, DialogTitle } from "../../components/ui/dialog"
import { NoteTypeSettings } from "./NoteTypeSettings"
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, Bookmark, Ellipsis, ListFilter, X } from 'lucide-react'
import { NoteViewDefinition, type MyNotesPlace, type NoteType, type NoteView, type StoredNoteProperty } from '@rainver/protocol'
import { noteMetadataApi, type NoteViewRow } from '../../api/noteMetadata'
import { noteBlockHash } from '../../components/editor/noteBlockReferenceLinks'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import { publishNoteChanged } from '../../core/noteEvents'
import { spacePath } from '../../core/spacePath'
import { NotesMore } from './NotesMore'
import { useNotePages } from './useNotePages'
import { useLocalDay } from '../../lib/useLocalDay'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { DatePicker } from '../../components/ui/date-picker'
import { useAppTranslation } from '../../i18n'
import { cn, errMsg } from '../../lib/utils'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { noteDate } from './noteDates'
import { NoteModeSwitch, ScopeHeading } from './NotesScopeHeader'
import { currentNoteProperty, noteFieldLabel, noteMetadataKey as key, NoteValueInput, renderNoteValue, type Definition } from './NotePropertyValue'
import { NoteTodoList } from './NoteTodoList'

const emptyView: NoteView = { mode: 'list', sort: 'recent' }
type Space = { id: string; name: string }
/** The part of the workbench a view stays within. */
export type NoteScope = Pick<NoteView, 'project' | 'folder' | 'personal_folder' | 'subfolders' | 'favorites'>
type Props = {
  spaceId?: string; spaces: Space[]
  scope: NoteScope
  /** A saved view names its own part. */
  setScope: (scope: NoteScope) => void
  /** Where the workbench is focused: tags and to-dos stay within it. */
  within?: MyNotesPlace
  title: string
  /** The way back up from the place. */
  path?: ReactNode
  /** Before the title: the way back to the navigation where it is folded. */
  leading?: ReactNode
  /** The page's own entries of the menu. */
  menu: ReactNode
  /** Creates a note in the same part. */
  create: ReactNode
  /** Back to the list with the note beside it. */
  close: () => void
}
const rowKey = (row: NoteViewRow) => row.space_id + "/" + row.id
const option = (value: string, label: string) => ({ value, label })
function notePath(row: Pick<NoteViewRow, 'id' | 'space_id'>, block?: string) {
  return spacePath(row.space_id, '/knowledge/notes/' + encodeURIComponent(row.id) + (block ? noteBlockHash(block) : ''))
}

export function NoteViews({ spaceId, spaces, scope, setScope, within, title, path, leading, menu, create, close }: Props) {
  const { t, locale } = useAppTranslation()
  const tr = (text: string) => t(key(text))
  const [params, setParams] = useSearchParams()
  const definition = useMemo(() => {
    const raw = Object.fromEntries([...params].filter(([field]) => Object.prototype.hasOwnProperty.call(NoteViewDefinition.shape, field)))
    const parsed = NoteViewDefinition.safeParse(raw)
    return parsed.success ? parsed.data : emptyView
  }, [params])
  const surface = params.get('surface') ?? 'views'
  const { project, folder, personal_folder, subfolders, favorites } = surface === 'views' ? scope : within ? { ...within, subfolders: 'true' as const, favorites: undefined } : {} as NoteScope
  const scoped = Boolean(project || folder || personal_folder)
  const requestedSpace = params.get('view_space')
  const selectedSpace = scoped ? undefined : requestedSpace === 'all' ? undefined : spaces.some(space => space.id === requestedSpace) ? requestedSpace! : spaceId
  const [types, setTypes] = useState<NoteType[]>([])
  const [manage, setManage] = useState(false)
  const [managerSpaces, setManagerSpaces] = useState<Set<string>>(new Set())
  const [typeReload, setTypeReload] = useState(0)
  const [saved, setSaved] = useState<{ name: string; definition: NoteView }[]>([])
  const [viewName, setViewName] = useState('')
  const [tags, setTags] = useState<string[]>([])
  const [tagCursor, setTagCursor] = useState<string | null>(null)
  const [tagBusy, setTagBusy] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [selectedDay, setSelectedDay] = useState('')
  const [confirmation, setConfirmation] = useState<() => void>()
  const today = useLocalDay()
  const markdown = useNoteMarkdownExport()
  const [tagName, setTagName] = useState('')
  const [renameResult, setRenameResult] = useState<{ changed: number; skipped: number }>()
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<{ row: string; field: Definition; revision: number; initial: StoredNoteProperty['value'] }>()
  const [drag, setDrag] = useState<NoteViewRow>()
  const month = useMemo(() => {
    if (definition.month) return new Date(definition.month + '-01T00:00:00Z')
    const now = new Date()
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1))
  }, [definition.month])
  const spaceKey = selectedSpace || spaces.map(space => space.id).join(',')
  const activeView = surface !== 'todos'
  const effective = useMemo(() => {
    const placed = { ...definition, project, folder, personal_folder, subfolders, favorites }
    if (definition.mode !== 'calendar' || !definition.group_by) return placed
    const first = month.toISOString().slice(0, 10)
    const next = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
    return { ...placed, date_from: first, date_before: next }
  }, [definition, month, project, folder, personal_folder, subfolders, favorites])
  const read = useCallback((offset: number, signal: AbortSignal, limit?: number) =>
    noteMetadataApi.view(selectedSpace, effective, offset, signal, limit), [effective, selectedSpace])
  const { rows, offset, loading, moreLoading, more, error: loadError } = useNotePages(read, rowKey, activeView)
  const readUnscheduled = useCallback((offset: number, signal: AbortSignal, limit?: number) =>
    noteMetadataApi.view(selectedSpace, { ...effective, date_from: undefined, date_before: undefined, unscheduled: 'true' }, offset, signal, limit),
  [effective, selectedSpace])
  const unscheduled = useNotePages(readUnscheduled, rowKey, activeView && definition.mode === 'calendar' && !!definition.group_by)
  useEffect(() => {
    if (!activeView) return
    const controller = new AbortController()
    const ids = spaceKey.split(',').filter(Boolean)
    void Promise.allSettled(ids.map(id => noteMetadataApi.types(id, controller.signal))).then(results => {
      if (!controller.signal.aborted) {
        setTypes(results.flatMap(result => result.status === 'fulfilled' ? result.value.items : []))
        setManagerSpaces(new Set(ids.filter((_id, i) => {
          const result = results[i]
          return result?.status === 'fulfilled' && result.value.can_manage
        })))
      }
    })
    void noteMetadataApi.tagPage(selectedSpace, undefined, controller.signal, within).then(page => {
      if (!controller.signal.aborted) { setTags(page.items); setTagCursor(page.next_tag) }
    }, failure => { if (!controller.signal.aborted) setError(errMsg(failure)) })
    void noteMetadataApi.views(controller.signal).then(values => {
      if (!controller.signal.aborted) setSaved(values)
    }, failure => { if (!controller.signal.aborted) setError(errMsg(failure)) })
    return () => controller.abort()
  }, [activeView, selectedSpace, spaceKey, typeReload, within])
  function apply(changes: Partial<NoteView>, target = surface) {
    const next = new URLSearchParams({ surface: target })
    for (const [field, value] of Object.entries({ ...definition, ...changes })) if (value) next.set(field, value)
    setParams(next, { replace: target === surface })
  }
  async function write(row: NoteViewRow, property: Definition, value: StoredNoteProperty['value'], expected = row.values[property.id]?.revision ?? 0) {
    if (!row.can_edit || working) return
    setWorking(true); setError('')
    try {
      await noteMetadataApi.change(row.space_id, row.id, { action: 'property', property_id: property.id,
        value, expected })
      setEditing(undefined)
      publishNoteChanged({ noteId: row.id, projectId: null, reason: 'edit' })
    } catch (failure) { setError(errMsg(failure)) }
    finally { setWorking(false) }
  }
  const chosenType = types.find(type => type.id === definition.type_id)
  const columns = [...new Map((chosenType ? chosenType.properties : [
    ...rows.flatMap(row => Object.values(row.values).map(value => value.definition)), ...types.flatMap(type => type.properties),
  ]).filter(field => field.show !== 'hidden').map(field => [field.id, field])).values()]
  // Without a type chosen, the table keeps to the properties of the notes in it.
  const tableColumns = chosenType ? columns : columns.filter(field => rows.some(row =>
    row.values[field.id] || types.some(type => type.id === row.type_id && type.properties.some(property => property.id === field.id))))
  const group = columns.find(column => column.id === definition.group_by)
  const isBoard = definition.mode === 'board'
  const isCalendar = definition.mode === 'calendar'
  const groupOptions = columns.filter(property => property.kind === (isCalendar ? 'date' : 'select'))
  // A board or a calendar needs something to go by: the first that fits, until the person picks another.
  // One that the notes here have comes before those of other types.
  const firstGroup = loading ? undefined : (groupOptions.find(property => tableColumns.includes(property)) ?? groupOptions[0])?.id
  useEffect(() => {
    if ((isBoard || isCalendar) && !definition.group_by && firstGroup) apply({ group_by: firstGroup })
  }, [isBoard, isCalendar, definition.group_by, firstGroup]) // eslint-disable-line react-hooks/exhaustive-deps -- only while nothing is picked
  const permitted = (row: NoteViewRow, field: Definition) => row.can_edit &&
    (Boolean(row.values[field.id]) || types.some(type => type.id === row.type_id && type.properties.some(property => property.id === field.id)))
  function renderEditor(row: NoteViewRow, field: Definition) {
    const stored = row.values[field.id]
    if (editing?.row === rowKey(row) && editing.field.id === field.id) return <>
      <NoteValueInput definition={editing.field} spaceId={row.space_id}
        initial={editing.initial} cancel={() => setEditing(undefined)} save={value => {
          const commit = () => void write(row, editing.field, value, editing.revision)
          if (stored?.target_unavailable && value === null) setConfirmation(() => commit)
          else commit()
        }} />
      {editing.revision !== (stored?.revision ?? 0) && <p role="status" className="text-xs text-destructive">{tr('changedWhileEditing')}</p>}
    </>
    const text = stored?.target_unavailable ? tr('unavailableLink') :
      stored && renderNoteValue(currentNoteProperty(stored, field), locale, tr('yes'), tr('no'))
    return permitted(row, field) ? <Button size="sm" variant="ghost" className="h-auto min-h-8 w-full justify-start whitespace-normal break-all text-start"
      onClick={() => setEditing({ row: rowKey(row), field, revision: stored?.revision ?? 0, initial: stored?.value ?? null })}>{text || tr('empty')}</Button>
      : <span className="text-muted-foreground">{text || '—'}</span>
  }
  function moreTags() {
    if (!tagCursor || tagBusy) return
    setTagBusy(true)
    void noteMetadataApi.tagPage(selectedSpace, tagCursor, undefined, within).then(page => {
      setTags(current => [...new Set([...current, ...page.items])]); setTagCursor(page.next_tag)
    }, failure => setError(errMsg(failure))).finally(() => setTagBusy(false))
  }
  const inLane = (lane: string) => rows.filter(row => {
    const value = group && row.values[group.id]?.value
    return lane ? value === lane : !(group?.options ?? []).some(item => item.id === value)
  })
  const activeField = columns.find(field => field.id === definition.property_id)
  const filterValue = definition.property_value ?? ''
  const day = selectedDay.startsWith(month.toISOString().slice(0, 7)) ? selectedDay :
    today.startsWith(month.toISOString().slice(0, 7)) ? today : month.toISOString().slice(0, 10)
  const weekStart = locale.startsWith('zh') || locale.endsWith('-GB') ? 1 : 0

  const card = (row: NoteViewRow, short = false) => <div key={rowKey(row)} className={cn('group relative min-w-0 border border-border bg-card', short ? 'rounded-md p-1.5' : 'rounded-lg p-3')}
    draggable={Boolean(group && permitted(row, group))}
    onDragStart={event => {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', rowKey(row))
      setDrag(row)
    }} onDragEnd={() => setDrag(undefined)}>
    <Link className={cn('block break-words hover:underline', short ? 'text-xs' : 'pe-6 text-sm font-semibold')} to={notePath(row)}>{row.title}</Link>
    {!short && row.excerpt && <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{row.excerpt}</p>}
    {!short && <p className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
      <span className="min-w-0 truncate">{typeLabel(row, locale, !selectedSpace && !scoped && spaces.length > 1)}</span>
      <span className="ms-auto shrink-0">{noteDate(row.updated_at, t('knowledge_ui.workbench.yesterday'))}</span>
    </p>}
    {group && isBoard && permitted(row, group) && <DropdownMenu>
      <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={t('knowledge_ui.workbench.moveCard', { title: row.title })}
        className="absolute end-1 top-1.5 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel className="normal-case tracking-normal">{noteFieldLabel(group, locale)}</DropdownMenuLabel>
        {[option('', tr('unassigned')), ...(group.options ?? []).map(item => option(item.id, noteFieldLabel(item, locale)))].map(lane =>
          <DropdownMenuItem key={lane.value} disabled={String(row.values[group.id]?.value ?? '') === lane.value}
            onSelect={() => void write(row, group, lane.value || null)}>{lane.label}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>}
    {!short && group && isCalendar && permitted(row, group) && <div className="mt-1">{renderEditor(row, group)}</div>}
  </div>

  async function rename() {
    if (!selectedSpace || !definition.tag || !tagName.trim() || working) return
    setWorking(true); setError(''); setRenameResult(undefined)
    try {
      let cursor: string | undefined
      const count = { changed: 0, skipped: 0 }
      do {
        const page = await noteMetadataApi.renameTag(selectedSpace, definition.tag, tagName.trim().replace(/^#/, ''), cursor)
        count.changed += page.changed; count.skipped += page.skipped
        cursor = page.next_id ?? undefined
        setRenameResult({ ...count })
      } while (cursor)
      apply({ tag: tagName.trim().replace(/^#/, '') }, 'tags')
      setTagName(''); setRenameOpen(false); setTypeReload(count => count + 1)
      publishNoteChanged({ noteId: null, projectId: null, reason: 'edit' })
    } catch (failure) { setError(errMsg(failure)) }
    finally { setWorking(false) }
  }
  const filtered = Boolean(definition.q || definition.type_id || definition.tag || definition.property_id)
  const spaceChoice = !scoped && spaces.length > 1 && <Select size="sm" ariaLabel={t('knowledge_ui.workbench.spaceFilter')} value={selectedSpace ?? 'all'} options={[
    option('all', t('knowledge_ui.mine.all')), ...spaces.map(space => option(space.id, space.name)),
  ]} onChange={value => {
    const next = new URLSearchParams(params)
    next.set('view_space', value)
    next.delete('type_id'); next.delete('group_by'); next.delete('property_id'); next.delete('property_value')
    setParams(next)
  }} />
  const modeSwitch = <NoteModeSwitch mode={definition.mode} change={mode => {
    // The list of a place has its notes beside it; a list by type or property is this one.
    if (mode === 'list' && surface === 'views' && !definition.type_id && !definition.property_id) close()
    else apply({ mode, group_by: undefined })
  }} />
  const groupChoice = (isBoard || isCalendar) && groupOptions.length > 0 && <Select size="sm" ariaLabel={tr('groupBy')} value={definition.group_by ?? ''}
    options={groupOptions.map(field => option(field.id, t('knowledge_ui.workbench.groupedBy', { name: noteFieldLabel(field, locale) })))}
    onChange={value => apply({ group_by: value })} />
  const filterMenu = <Popover>
          <PopoverTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={tr('filters')} title={tr('filters')} className={cn(filtered && 'bg-accent text-accent-foreground')}><ListFilter className="size-4" /></Button></PopoverTrigger>
          <PopoverContent align="end" className="max-h-[65dvh] space-y-3 overflow-auto">
            <Input type="search" aria-label={tr('search')} placeholder={tr('search')}
              maxLength={200} value={definition.q ?? ''} onChange={event => apply({ q: event.target.value })} />
            {spaceChoice}
            <label className="grid gap-1 text-sm">{tr('type')}<Select size="sm" ariaLabel={tr('type')} value={definition.type_id ?? ''}
              options={[option('', tr('all')), ...types.map(type => option(type.id,
                ((locale.startsWith('zh') && type.name_zh) || type.name) + ' · ' + (spaces.find(space => space.id === type.space_id)?.name ?? '')))]}
              onChange={value => apply({ type_id: value || undefined, group_by: undefined, property_id: undefined, property_value: undefined })} /></label>
            <div className="grid gap-1 text-sm"><span>{tr('tag')}</span><Select size="sm" ariaLabel={tr('tag')} value={definition.tag ?? ''}
              options={[option('', tr('all')), ...[...new Set([...(definition.tag ? [definition.tag] : []), ...tags])].map(tag => option(tag, '#' + tag))]}
              onChange={value => apply({ tag: value || undefined })} />
              {tagCursor && <Button size="sm" variant="ghost" disabled={tagBusy} onClick={moreTags}>{tr('loadMore')}</Button>}
            </div>
            <label className="grid gap-1 text-sm">{tr('sort')}<Select size="sm" ariaLabel={tr('sort')} value={definition.sort}
              options={['recent','title','property'].map(value => option(value, tr(value)))}
              onChange={value => apply({ sort: value as NoteView['sort'] })} /></label>
            <label className="grid gap-1 text-sm">{tr('filterProperty')}<Select size="sm" ariaLabel={tr('filterProperty')} value={definition.property_id ?? ''}
              options={[option('', tr('all')), ...columns.filter(field => field.kind !== 'note').map(field => option(field.id, noteFieldLabel(field, locale)))]}
              onChange={value => apply({ property_id: value || undefined, property_value: undefined })} /></label>
            {activeField && <div className="grid gap-1 text-sm"><span>{tr('filterValue')}</span>
              {activeField.kind === 'select' || activeField.kind === 'multi_select' || activeField.kind === 'checkbox'
                ? <Select size="sm" value={filterValue} ariaLabel={tr('filterValue')} options={[option('', tr('all')),
                  ...(activeField.kind === 'checkbox' ? [option('true', tr('yes')), option('false', tr('no'))] :
                    (activeField.options ?? []).map(item => option(item.id, noteFieldLabel(item, locale))))]}
                  onChange={value => apply({ property_value: value || undefined })} />
                : activeField.kind === 'date' ? <DatePicker value={filterValue} ariaLabel={tr('filterValue')}
                  onChange={value => apply({ property_value: value || undefined })} />
                : <Input type={activeField.kind === 'number' ? 'number' : 'text'} aria-label={tr('filterValue')} maxLength={200} value={filterValue}
                  onChange={event => apply({ property_value: event.target.value || undefined })} />}
            </div>}
          </PopoverContent>
        </Popover>
  const savedMenu = <Popover>
          <PopoverTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={tr('savedViews')} title={tr('savedViews')}><Bookmark className="size-4" /></Button></PopoverTrigger>
          <PopoverContent align="end" className="space-y-2">
            {saved.length ? <Select size="sm" ariaLabel={tr('savedViews')} value={saved.some(item => item.name === viewName) ? viewName : ''}
              options={[option('', tr('savedViews')), ...saved.map(item => option(item.name, item.name))]}
              onChange={name => {
                const view = saved.find(item => item.name === name)
                if (!view) return
                setViewName(name)
                const { project, folder, personal_folder, subfolders, favorites, ...rest } = view.definition
                setScope({ project, folder, personal_folder, subfolders, favorites })
                apply({ ...emptyView, type_id: undefined, q: undefined, tag: undefined, property_id: undefined,
                  property_value: undefined, group_by: undefined, month: undefined, view_space: undefined, ...rest }, 'views')
              }} /> : <p className="text-sm text-muted-foreground">{tr('noSavedViews')}</p>}
            <form className="flex flex-wrap gap-2" onSubmit={event => {
              event.preventDefault()
              const name = viewName.trim()
              if (!name) return
              const savedDefinition = { ...definition, project, folder, personal_folder, subfolders, favorites, view_space: selectedSpace ?? 'all', ...(isCalendar && { month: month.toISOString().slice(0, 7) }) }
              void noteMetadataApi.saveView(name, savedDefinition).then(() => {
                setSaved(items => [...items.filter(item => item.name !== name), { name, definition: savedDefinition }])
              }, failure => setError(errMsg(failure)))
            }}>
              <Input aria-label={tr('viewName')} placeholder={tr('viewName')} maxLength={120} value={viewName} onChange={event => setViewName(event.target.value)} />
              <Button size="sm" type="submit" disabled={!viewName.trim()}>{tr('saveView')}</Button>
              {saved.some(item => item.name === viewName) && <Button size="sm" variant="ghost" onClick={() => {
                void noteMetadataApi.deleteView(viewName).then(() => setSaved(items => items.filter(item => item.name !== viewName)), failure => setError(errMsg(failure)))
              }}>{tr('remove')}</Button>}
            </form>
          </PopoverContent>
        </Popover>
  const heading = surface === 'views' ? title : tr(surface === 'tags' ? 'tags' : 'todos')
  return <section className="flex h-full min-h-0 min-w-0 flex-col" aria-label={tr(surface === 'todos' ? 'todos' : 'views')}>
    <header className="shrink-0 space-y-2 px-3 pb-2 pt-3 sm:px-5">
      <ScopeHeading leading={leading} path={surface === 'views' ? path : undefined} title={heading} detail={surface === 'todos' || loading ? undefined : t('knowledge_ui.workbench.count', { count: rows.length + (isCalendar ? unscheduled.rows.length : 0) + (offset === null && (!isCalendar || unscheduled.offset === null) ? '' : '+') })}>
        {surface === 'todos' ? spaceChoice : <>
          <span className="max-lg:hidden">{modeSwitch}</span>
          {groupChoice && <span className="max-lg:hidden">{groupChoice}</span>}
          {filterMenu}{savedMenu}
        </>}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={t(transferKey('more'))} title={t(transferKey('more'))}><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {surface !== 'todos' && <DropdownMenuItem disabled={loading || markdown.busy}
              onSelect={() => void markdown.download({ view: effective, space_id: selectedSpace })}>{t(transferKey('exportView'))}</DropdownMenuItem>}
            {selectedSpace && managerSpaces.has(selectedSpace) && surface !== 'todos' && <DropdownMenuItem onSelect={() => setManage(true)}>{tr('manageTypes')}</DropdownMenuItem>}
            {surface !== 'todos' && <DropdownMenuSeparator />}
            {menu}
          </DropdownMenuContent>
        </DropdownMenu>
        {surface === 'views' && create}
      </ScopeHeading>
      {surface !== 'todos' && <div className="flex min-w-0 flex-wrap items-center gap-2 lg:hidden">{modeSwitch}{groupChoice}</div>}
      {surface !== 'todos' && filtered && <div className="flex min-w-0 gap-1 overflow-x-auto">
          {chosenType && <Button size="sm" variant="secondary" onClick={() => apply({ type_id: undefined, group_by: undefined, property_id: undefined, property_value: undefined })}>
            {locale.startsWith('zh') && chosenType.name_zh || chosenType.name}<X className="size-3" /></Button>}
          {definition.tag && <Button size="sm" variant="secondary" onClick={() => apply({ tag: undefined })}>#{definition.tag}<X className="size-3" /></Button>}
          {activeField && <Button size="sm" variant="secondary" onClick={() => apply({ property_id: undefined, property_value: undefined })}>
            {noteFieldLabel(activeField, locale)}{filterValue && ' · ' + ((activeField.options ?? []).find(option => option.id === filterValue)?.label ?? filterValue)}
            <X className="size-3" /></Button>}
        </div>}
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-16 sm:px-5">
    {selectedSpace && <Dialog open={manage} onOpenChange={setManage}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogTitle>{tr('manageTypes')}</DialogTitle>
        <NoteTypeSettings spaceId={selectedSpace} types={types.filter(type => type.space_id === selectedSpace)} spaces={spaces}
          onChanged={() => setTypeReload(count => count + 1)} />
      </DialogContent>
    </Dialog>}
    {surface === 'todos'  ? <NoteTodoList key={selectedSpace ?? 'all'} within={within} spaceId={selectedSpace} notePath={notePath} /> : <>
      {(surface === 'tags' || definition.tag) && <div className="mb-3 flex flex-wrap items-center gap-1" aria-label={tr('tagDirectory')}>
        {tags.map(tag => <Button size="sm" variant={definition.tag === tag ? 'secondary' : 'ghost'} key={tag}
          onClick={() => apply({ tag: definition.tag === tag ? undefined : tag }, 'tags')}>#{tag}</Button>)}
        {tagCursor && <Button size="sm" variant="ghost" disabled={tagBusy} onClick={moreTags}>{tr('loadMore')}</Button>}
      </div>}
      {surface === 'tags' && selectedSpace && definition.tag && <>
        <Button className="mb-2" size="sm" variant="ghost" onClick={() => setRenameOpen(open => !open)}>{tr('renameTag')}</Button>
        {renameOpen && <form className="mb-3 flex flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); void rename() }}>
          <label className="text-sm text-muted-foreground">{tr('renameTagHelp')}
            <Input className="mt-1 w-auto" maxLength={100} value={tagName} onChange={event => setTagName(event.target.value)} />
          </label>
          <Button size="sm" type="submit" disabled={working || !tagName.trim()}>{tr('renameTag')}</Button>
        </form>}
        {renameResult && <p role="status" className="text-sm">{t(key('renameResult'), renameResult)}</p>}
      </>}
      {(error || loadError) && <p role="alert" className="my-2 text-sm text-destructive">{error || loadError}</p>}
      {loading && <p role="status" className="py-4 text-sm text-muted-foreground">{tr('loading')}</p>}
      {!loading && !rows.length && !isCalendar && <p className="py-4 text-sm text-muted-foreground">{tr('emptyView')}</p>}
      {definition.mode === 'list' && <ul className="divide-y divide-border">{rows.map(row => <li key={rowKey(row)}>
        <Link className="flex min-h-11 flex-wrap items-center justify-between gap-2 px-2 py-1.5 hover:bg-muted" to={notePath(row)}>
          <span className="font-medium">{row.title}</span><span className="text-sm text-muted-foreground">{typeLabel(row, locale)} · {new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(row.updated_at))}</span>
          <span className="flex basis-full flex-wrap gap-2 text-xs text-muted-foreground">
            {row.tags.map(tag => <span key={tag}>#{tag}</span>)}
            {columns.slice(0, 4).flatMap(field => {
              const stored = row.values[field.id]
              const value = stored && renderNoteValue(currentNoteProperty(stored, field), locale, tr('yes'), tr('no'))
              return value ? [<span key={field.id}>{noteFieldLabel(field, locale)} · {value}</span>] : []
            })}
          </span>
        </Link>
      </li>)}</ul>}
      {definition.mode === 'table' && <div className="max-w-full overflow-x-auto"><table className="w-full border-separate border-spacing-0 text-start text-sm">
        <thead><tr><th className="sticky start-0 z-10 min-w-40 md:min-w-64 max-w-80 bg-background p-2 text-start">{tr('title')}</th>
          {tableColumns.map(field => <th className="min-w-32 max-w-60 p-2 text-start" key={field.id}>{noteFieldLabel(field, locale)}</th>)}</tr></thead>
        <tbody>{rows.map(row => <tr className="border-t border-border" key={rowKey(row)}>
          <td className="sticky start-0 z-10 max-w-80 break-words border-t border-border bg-background p-2"><Link className="font-medium hover:underline" to={notePath(row)}>{row.title}</Link>
            <div className="text-xs text-muted-foreground">{typeLabel(row, locale)}</div></td>
          {tableColumns.map(field => <td className="max-w-60 border-t border-border p-1" key={field.id}>{renderEditor(row, field)}</td>)}
        </tr>)}</tbody>
      </table></div>}
      {(isBoard || isCalendar) && !group && !loading && <p className="text-sm text-muted-foreground">{t(isBoard ? 'knowledge_ui.workbench.noBoardProperty' : 'knowledge_ui.workbench.noCalendarProperty')}</p>}
      {isBoard && group && <div className="flex min-h-full max-w-full gap-3 overflow-x-auto pb-2">
        {[...(inLane('').length ? [option('', tr('unassigned'))] : []), ...(group.options ?? []).map(item => option(item.id, noteFieldLabel(item, locale)))].map(lane =>
          <section key={lane.value} className="min-w-56 flex-1 space-y-2 rounded-lg bg-muted p-2.5"
            onDragOver={event => { if (drag) event.preventDefault() }} onDrop={event => {
              event.preventDefault()
              if (drag && permitted(drag, group)) void write(drag, group, lane.value || null)
              setDrag(undefined)
            }}>
            <h3 className="flex px-1 text-sm font-semibold">{lane.label}<span className="ms-auto font-normal text-muted-foreground">{inLane(lane.value).length}</span></h3>
            {inLane(lane.value).map(row => card(row))}
          </section>)}
      </div>}
      {isCalendar && group && <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Button size="icon" variant="ghost" aria-label={tr('prevMonth')} onClick={() => apply({ month: new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - 1, 1)).toISOString().slice(0, 7) })}><ArrowLeft /></Button>
          <h3 className="text-sm font-semibold">{new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(month)}</h3>
          <Button size="icon" variant="ghost" aria-label={tr('nextMonth')} onClick={() => apply({ month: new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1)).toISOString().slice(0, 7) })}><ArrowRight /></Button>
        </div>
        <div className="grid grid-cols-7 gap-1">
          {Array.from({ length: 7 }, (_, i) => <div className="text-center text-xs text-muted-foreground" key={i}>
            {new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 7 + (weekStart + i) % 7)))}
          </div>)}
          {Array.from({ length: (month.getUTCDay() + 7 - weekStart) % 7 }, (_, index) => <div key={'skip-' + index} />)}
          {Array.from({ length: new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0)).getUTCDate() }, (_, index) => {
            const date = month.toISOString().slice(0, 8) + String(index + 1).padStart(2, '0')
            return <section className="min-h-9 min-w-0 rounded-md bg-muted p-0.5 sm:min-h-14 sm:p-1" key={date}
              onDragOver={event => { if (drag) event.preventDefault() }} onDrop={event => {
                event.preventDefault()
                if (drag && permitted(drag, group)) void write(drag, group, date)
                setDrag(undefined)
              }}>
              <Button size="sm" variant={date === day ? 'secondary' : 'ghost'} className="w-full justify-center px-0"
                aria-current={date === today ? 'date' : undefined} onClick={() => setSelectedDay(date)}>
                <span className={date === today ? 'rounded bg-primary px-1 text-primary-foreground' : undefined}>{index + 1}</span>
              </Button>
              <div className="hidden space-y-1 xl:block">{rows.filter(row => row.values[group.id]?.value === date).map(row => card(row, true))}</div>
            </section>
          })}
        </div>
      </div>}
      {isCalendar && group && <>
        <section className="space-y-1 xl:hidden">
          <h3 className="text-sm font-medium">{new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(day + 'T00:00:00Z'))}</h3>
          {rows.filter(row => row.values[group.id]?.value === day).map(row => card(row))}
          {!rows.some(row => row.values[group.id]?.value === day) && <p className="text-sm text-muted-foreground">{tr('emptyView')}</p>}
        </section>
        <section className="my-3 space-y-1">
          <h3 className="text-sm font-semibold">{tr('noDate')}</h3>
          {unscheduled.error && <p role="alert" className="text-sm text-destructive">{unscheduled.error}</p>}
          {unscheduled.loading && <p role="status" className="text-sm text-muted-foreground">{tr('loading')}</p>}
          {unscheduled.rows.map(row => card(row))}
          {!unscheduled.loading && !unscheduled.rows.length && <p className="text-sm text-muted-foreground">{tr('emptyView')}</p>}
          {unscheduled.offset !== null && <Button size="sm" variant="outline" disabled={unscheduled.moreLoading} onClick={unscheduled.more}>{tr('loadMore')}</Button>}
        </section>
      </>}
      {/* A month shows days and not rows, so nothing there tells that its end is near. */}
      {offset !== null && !isCalendar && !loadError && <NotesMore more={more} busy={working || moreLoading} shown={rows.length} />}
      {offset !== null && isCalendar && <Button className="mt-3" size="sm" variant="outline" disabled={working || moreLoading} onClick={more}>{tr('loadMore')}</Button>}
      <ConfirmDialog open={Boolean(confirmation)} onOpenChange={open => { if (!open) setConfirmation(undefined) }}
        title={tr('clearUnavailable')} onConfirm={() => confirmation?.()} />
    </>}
    </div>
  </section>
}
function typeLabel(row: NoteViewRow, language: string, withSpace = true) {
  return [language.startsWith('zh') && row.type_name_zh || row.type_name, withSpace && row.space_name].filter(Boolean).join(' · ')
}
