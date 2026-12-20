import { Node } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { useContext, useEffect, useRef, useState, type ContextType } from 'react'
import { Link } from 'react-router-dom'
import {
  NOTE_QUERY_KEYWORD_LIMIT, NOTE_QUERY_NODE, NOTE_QUERY_RESULT_LIMIT,
  NoteQueryDefinitionSchema, type NoteQueryDefinition, type NoteQueryRequest, type NoteQueryResult,
} from '@rainver/protocol'
import { notesApi, notesCollectionsApi, projectsApi } from '../../api/client'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { spacePath } from '../../core/spacePath'
import { useAppTranslation } from '../../i18n'
import { loadAllPages } from '../../lib/loadAllPages'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Select, type SelectOption } from '../ui/select'
import { subscribeNotePreviewForeground } from './notePreviewForeground'
import { NoteBlockReferenceScope } from './NoteBlockReference'

export const defaultNoteQuery: NoteQueryDefinition = {
  project_id: null, collection_id: null, status: 'active', q: '', view: 'list',
}

const REFRESH_MS = 15_000
type Scope = NonNullable<ContextType<typeof NoteBlockReferenceScope>>

// Scope identity is stable for a Note editor session and fences account changes.
interface QueryRead {
  controller: AbortController
  result: Promise<NoteQueryResult>
  readers: number
}

const queryReads = new WeakMap<Scope['isCurrent'], Map<string, QueryRead>>()

function readQuery(spaceId: string, isCurrent: Scope['isCurrent'], filters: NoteQueryRequest) {
  const key = JSON.stringify([spaceId, filters])
  const reads = queryReads.get(isCurrent) ?? new Map<string, QueryRead>()
  queryReads.set(isCurrent, reads)
  let read = reads.get(key)
  if (!read) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REFRESH_MS)
    read = {
      controller,
      readers: 0,
      result: notesApi.evaluateQuery(filters, { spaceId, signal: controller.signal }).finally(() => {
        clearTimeout(timeout)
        if (reads.get(key)?.controller === controller) reads.delete(key)
      }),
    }
    reads.set(key, read)
  }
  const shared = read
  shared.readers++
  return {
    result: shared.result,
    release: () => {
      if (--shared.readers !== 0 || reads.get(key) !== shared) return
      reads.delete(key)
      shared.controller.abort()
    },
  }
}

export function NoteQueryPreview({ attrs, sourceCheck }: { attrs: unknown; sourceCheck?: number }) {
  const scope = useContext(NoteBlockReferenceScope)
  const { t } = useAppTranslation()
  const { data: definition } = NoteQueryDefinitionSchema.safeParse(attrs)
  if (!scope?.hostNoteId || !scope.isCurrent()) return null
  if (scope.localPreview) return <p className="text-muted-foreground">{t('knowledge_ui.block_reference.unavailable')}</p>
  const key = JSON.stringify([scope.spaceId, scope.hostNoteId,
    definition?.project_id, definition?.collection_id, definition?.status, definition?.q])
  return <QueryResults key={key} scope={scope} definition={definition} sourceCheck={sourceCheck} />
}

function QueryResults({ scope, definition, sourceCheck }: { scope: Scope; definition?: NoteQueryDefinition; sourceCheck?: number }) {
  const { t } = useAppTranslation()
  const [display, setDisplay] = useState<'table' | 'list'>()
  useEffect(() => setDisplay(undefined), [definition?.view])
  const [result, setResult] = useState<NoteQueryResult | null>()
  const refreshRef = useRef<(() => void) | undefined>(undefined)
  const embedded = sourceCheck !== undefined
  const { hostNoteId, spaceId, isCurrent } = scope
  const projectId = definition?.project_id
  const collectionId = definition?.collection_id
  const status = definition?.status
  const q = definition?.q

  useEffect(() => {
    setResult(undefined)
    if (!hostNoteId || !status || q === undefined) return
    const filters = { host_note_id: hostNoteId, project_id: projectId ?? null, collection_id: collectionId ?? null, status, q }
    let pending: ReturnType<typeof readQuery> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    function refresh() {
      if (!isCurrent() || document.visibilityState === 'hidden') {
        pending?.release()
        pending = undefined
        clearTimeout(timer)
        setResult(undefined)
        return
      }
      if (pending) return
      clearTimeout(timer)
      const read = readQuery(spaceId, isCurrent, filters)
      pending = read
      void read.result.then(value => {
        if (pending === read) setResult(isCurrent() && document.visibilityState !== 'hidden' ? value : undefined)
      }, () => {
        if (pending === read) setResult(null)
      }).finally(() => {
        if (pending !== read) return
        pending = undefined
        read.release()
        if (!embedded) timer = setTimeout(refresh, REFRESH_MS)
      })
    }

    refreshRef.current = refresh
    const unsubscribe = embedded ? undefined : subscribeNoteChanged(refresh)
    const unsubscribeForeground = embedded ? undefined : subscribeNotePreviewForeground(refresh)
    if (!embedded) refresh()
    return () => {
      refreshRef.current = undefined
      pending?.release()
      pending = undefined
      clearTimeout(timer)
      unsubscribe?.()
      unsubscribeForeground?.()
    }
    // The reading flag is presentation state. The access identity is isCurrent.
  }, [spaceId, isCurrent, hostNoteId, projectId, collectionId, status, q, embedded])

  useEffect(() => {
    if (sourceCheck !== undefined) refreshRef.current?.()
  }, [sourceCheck, isCurrent])

  if (!scope.isCurrent()) return null
  if (!definition || !result?.items.length) {
    const message = !definition || result === null ? 'unavailable' : result === undefined ? 'loading' : 'empty'
    return <div role="status" className="text-sm text-muted-foreground">{t(`knowledge_ui.note_query.${message}`)}
      {definition && !embedded && result === null && <Button variant="ghost" size="sm" onClick={() => refreshRef.current?.()}>
        {t('knowledge_ui.desk.retry')}</Button>}
    </div>
  }
  const noteLink = (item: NoteQueryResult['items'][number]) => <Link
    className="break-words font-medium text-primary underline underline-offset-2"
    to={spacePath(scope.spaceId, `/knowledge/notes/${encodeURIComponent(item.id)}`)}
  >{item.title}</Link>

  const table = (display ?? definition.view) === 'table'
  return <>
    <div className="mb-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
      <span className="truncate">{definition.q} · {result.items.length}{result.has_more && '+'}</span>
      <Button type="button" variant="ghost" size="sm" onClick={() => setDisplay(table ? 'list' : 'table')}>
        {t(table ? 'knowledge_ui.desk.list' : 'knowledge_ui.desk.table')}
      </Button>
    </div>
    {table ? (
      <div className="overflow-x-auto">
        <table aria-label={t('knowledge_ui.note_input.query')} className="w-full table-fixed text-left text-sm">
          <thead><tr className="border-b border-border">
            <th scope="col" className="w-2/5 py-2 pr-2">{t('knowledge_ui.note_query.title')}</th>
            <th scope="col" className="py-2">{t('knowledge_ui.note_query.summary')}</th>
          </tr></thead>
          <tbody>{result.items.map(item => <tr key={item.id} className="border-b border-border align-top">
            <td className="py-2 pr-2">{noteLink(item)}</td>
            <td className="break-words py-2 text-muted-foreground">{item.excerpt}</td>
          </tr>)}</tbody>
        </table>
      </div>
    ) : (
      <ul className="space-y-2 text-sm">{result.items.map(item =>
        <li key={item.id}>
          {noteLink(item)}
          {item.excerpt && <div className="break-words text-muted-foreground">{item.excerpt}</div>}
        </li>,
      )}</ul>
    )}
    {result.has_more && <div className="pt-2 text-xs text-muted-foreground">
      {t('knowledge_ui.note_query.limited', { count: NOTE_QUERY_RESULT_LIMIT })}
    </div>}
  </>
}

function QuerySettings({ scope, initial, onSave, onCancel }: {
  scope: Scope
  initial: NoteQueryDefinition
  onSave: (value: NoteQueryDefinition) => void
  onCancel: () => void
}) {
  const { t } = useAppTranslation()
  const [draft, setDraft] = useState(initial)
  const [projects, setProjects] = useState<SelectOption[]>([])
  const [folders, setFolders] = useState<SelectOption[]>([])
  const [optionsFailed, setOptionsFailed] = useState(false)

  useEffect(() => {
    const abort = new AbortController()
    const options = { spaceId: scope.spaceId, signal: abort.signal }
    const current = () => !abort.signal.aborted && scope.isCurrent()
    const failed = () => { if (current()) setOptionsFailed(true) }
    void loadAllPages((limit, offset) => projectsApi.list({ limit, offset }, options)).then(items => {
      if (current()) setProjects(items.map(item => ({ value: item.id, label: item.name })))
    }).catch(failed)
    void notesCollectionsApi.list(options).then(items => {
      if (current()) setFolders(items.filter(item => !item.is_hidden).map(item => ({ value: item.id, label: item.name })))
    }).catch(failed)
    return () => abort.abort()
  }, [scope.spaceId, scope.isCurrent])

  function choices(options: SelectOption[], current: string | null) {
    const missing = current && !options.some(option => option.value === current)
    return [
      { value: '', label: t('knowledge_ui.note_query.any') },
      ...(missing ? [{ value: current, label: t('knowledge_ui.note_query.current') }] : []),
      ...options,
    ]
  }

  return <div className="space-y-2">
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <Input aria-label={t('knowledge_ui.note_query.keyword')} placeholder={t('knowledge_ui.note_query.keyword')}
        maxLength={NOTE_QUERY_KEYWORD_LIMIT} value={draft.q} onChange={event => setDraft({ ...draft, q: event.target.value })} />
      <Select ariaLabel={t('knowledge_ui.note_query.project')} value={draft.project_id ?? ''}
        options={choices(projects, draft.project_id)} onChange={value => setDraft({ ...draft, project_id: value || null })} />
      <Select ariaLabel={t('knowledge_ui.note_query.folder')} value={draft.collection_id ?? ''}
        options={choices(folders, draft.collection_id)} onChange={value => setDraft({ ...draft, collection_id: value || null })} />
      <Select ariaLabel={t('knowledge_ui.note_query.status')} value={draft.status}
        options={(['active', 'archived'] as const).map(value => ({ value, label: t(`knowledge_ui.note_query.${value}`) }))}
        onChange={value => setDraft({ ...draft, status: value === 'archived' ? 'archived' : 'active' })} />
      <Select ariaLabel={t('knowledge_ui.note_query.view')} value={draft.view}
        options={(['list', 'table'] as const).map(value => ({ value, label: t(`knowledge_ui.note_query.${value}`) }))}
        onChange={value => setDraft({ ...draft, view: value === 'table' ? 'table' : 'list' })} />
    </div>
    {optionsFailed && <div role="status" className="text-sm text-muted-foreground">{t('knowledge_ui.note_query.options_failed')}</div>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" onClick={() => onSave(NoteQueryDefinitionSchema.parse(draft))}>
        {t('knowledge_ui.note_query.apply')}
      </Button>
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>{t('knowledge_ui.note_query.cancel')}</Button>
    </div>
  </div>
}

function QueryBlock({ node, updateAttributes, editor }: NodeViewProps) {
  const { t } = useAppTranslation()
  const scope = useContext(NoteBlockReferenceScope)
  const [editing, setEditing] = useState(false)
  const editable = scope?.hostNoteId && !scope.localPreview && !scope.reading && editor.isEditable && scope.isCurrent()
  return <NodeViewWrapper contentEditable={false} className="my-2 min-w-0 rounded-md border border-border bg-card px-3 py-2">
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm font-medium">{t('knowledge_ui.note_input.query')}</span>
      {editable && !editing && <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>
        {t('knowledge_ui.note_query.edit')}
      </Button>}
    </div>
    {scope && editable && editing
      ? <QuerySettings scope={scope} initial={NoteQueryDefinitionSchema.safeParse(node.attrs).data ?? defaultNoteQuery}
        onSave={value => { updateAttributes(value); setEditing(false) }} onCancel={() => setEditing(false)} />
      : <NoteQueryPreview attrs={node.attrs} />}
  </NodeViewWrapper>
}

const CLIPBOARD_QUERY = 'data-rainver-note-query'

export const NoteQueryNode = Node.create<{ clipboardSpaceId: () => string | undefined }>({
  name: NOTE_QUERY_NODE,
  group: 'block',
  atom: true,
  addAttributes() {
    return Object.fromEntries(Object.keys(defaultNoteQuery).map(key => [key, { default: null, rendered: false }]))
  },
  addOptions() {
    return { clipboardSpaceId: () => undefined }
  },
  parseHTML() {
    return [{
      tag: `div[${CLIPBOARD_QUERY}]`,
      getAttrs: element => {
        const spaceId = this.options.clipboardSpaceId()
        if (!spaceId || element.getAttribute('data-rainver-query-scope') !== JSON.stringify([window.location.origin, spaceId])) return false
        try {
          return NoteQueryDefinitionSchema.safeParse(JSON.parse(element.getAttribute(CLIPBOARD_QUERY) ?? '')).data ?? false
        } catch {
          return false
        }
      },
    }]
  },
  renderHTML({ node }) {
    const spaceId = this.options.clipboardSpaceId()
    const definition = NoteQueryDefinitionSchema.safeParse(node.attrs).data
    if (!spaceId || !definition) return ['div']
    return ['div', {
      [CLIPBOARD_QUERY]: JSON.stringify(definition),
      'data-rainver-query-scope': JSON.stringify([window.location.origin, spaceId]),
    }]
  },
  addNodeView: () => ReactNodeViewRenderer(QueryBlock),
})
