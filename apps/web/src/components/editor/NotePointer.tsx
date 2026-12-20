import { Node } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { useContext, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { NOTE_POINTER_NODE, NotePointerSchema, type MyNotePreview, type NotePointer } from '@rainver/protocol'
import { notesApi } from '../../api/client'
import { spacePath } from '../../core/spacePath'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { useAppTranslation } from '../../i18n'
import { NoteBlockReferenceScope } from './NoteBlockReference'
import { NoteLinkHover } from './NoteLinkHover'
import { noteBlockHash } from './noteBlockReferenceLinks'
import { subscribeNotePreviewForeground } from './notePreviewForeground'

export function PointerPreview({ pointer, historical }: { pointer: NotePointer; historical?: boolean }) {
  const scope = useContext(NoteBlockReferenceScope)
  const { t } = useAppTranslation()
  const [value, setValue] = useState<MyNotePreview | null>()
  const { noteId, sourceBlockId, version, spaceId } = pointer
  const key = JSON.stringify(pointer)
  useEffect(() => {
    if (!scope?.personal || !scope.hostNoteId || !scope.isCurrent()) { setValue(undefined); return }
    if (scope.localPreview) return
    const host = scope.hostNoteId
    let request: AbortController | undefined
    let etag: string | undefined
    function clear() {
      etag = undefined
      setValue(null)
    }
    setValue(undefined)
    function load() {
      request?.abort()
      if (!scope?.isCurrent() || document.visibilityState === 'hidden') return clear()
      request = new AbortController()
      const { signal } = request
      void notesApi.preview(host, scope.spaceId, pointer, signal, etag).then(result => {
        if (signal.aborted) return
        if (!scope.isCurrent() || document.visibilityState === 'hidden') return clear()
        if (result) {
          etag = result.etag
          setValue(result.body)
        }
      }, () => { if (!signal.aborted) clear() })
    }
    load()
    const timer = setInterval(load, 15_000)
    const foreground = subscribeNotePreviewForeground(load)
    const changed = subscribeNoteChanged(event => { if (event.noteId === noteId) load() })
    return () => { request?.abort(); clearInterval(timer); foreground(); changed() }
  }, [scope, key])
  const preview = scope?.localPreview ? scope.localPreview(pointer) ?? null : value
  if (!scope?.personal || !scope.isCurrent() || !preview) return <span className="text-muted-foreground">
    {t(scope?.personal && scope.isCurrent() && preview === undefined ? 'knowledge_ui.block_reference.loading' : 'knowledge_ui.block_reference.unavailable')}
  </span>
  const origin = version ? t('knowledge_ui.block_reference.version', { version }) : t('knowledge_ui.block_reference.live')
  const hash = sourceBlockId ? noteBlockHash(sourceBlockId, version) : version ? '#note-version-' + version : ''
  const path = spacePath(spaceId, '/knowledge/notes/' + encodeURIComponent(noteId) + hash)
  if (historical) return <section className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md border border-border p-3">
    <strong>{origin}</strong>{'\n'}{preview.text}
  </section>
  return <NoteLinkHover inline data-note-block-preview scope={{ spaceId, isCurrent: scope.isCurrent }}
    blockPreview={<><strong>{preview.title} · {preview.space} · {origin}</strong><p className="line-clamp-6">{preview.text}</p></>}>
    <Link to={path} className="break-words text-primary underline underline-offset-2">
      {sourceBlockId ? preview.text.slice(0, 100) || preview.title : preview.title}
      <span className="text-xs text-muted-foreground"> · {preview.space}{version ? ' · ' + origin : ''}</span>
    </Link>
  </NoteLinkHover>
}

function PointerView({ node }: NodeViewProps) {
  const parsed = NotePointerSchema.safeParse(node.attrs)
  return <NodeViewWrapper as="span" contentEditable={false} className="select-none">
    {parsed.success && <PointerPreview key={JSON.stringify(parsed.data)} pointer={parsed.data} />}
  </NodeViewWrapper>
}

function pointerUrl({ noteId, spaceId, sourceBlockId, version }: NotePointer) {
  const hash = sourceBlockId ? noteBlockHash(sourceBlockId, version) : version ? '#note-version-' + version : ''
  return new URL(spacePath(spaceId, '/knowledge/notes/' + encodeURIComponent(noteId) + hash), window.location.href).href
}

export function clipboardPointer(link: string | null) {
  try {
    if (!link?.startsWith(window.location.origin + '/')) return false
    const url = new URL(link)
    const path = /^\/spaces\/([^/]+)\/knowledge\/notes\/([^/]+)$/.exec(url.pathname)
    const hash = /^#note-(?:version-([1-9]\d*)(?:-block-(.+))?|block-(.+))$/.exec(url.hash)
    if (!path || (url.hash && !hash)) return false
    const block = hash?.[2] ?? hash?.[3]
    const parsed = NotePointerSchema.safeParse({ spaceId: path[1], noteId: path[2],
      version: hash?.[1] ? Number(hash[1]) : null, sourceBlockId: block ? decodeURIComponent(block) : null })
    return parsed.success && pointerUrl(parsed.data) === link ? parsed.data : false
  } catch { return false }
}

export const NotePointerNode = Node.create({
  name: NOTE_POINTER_NODE, group: 'inline', inline: true, atom: true,
  addAttributes: () => Object.fromEntries(Object.keys(NotePointerSchema.shape).map(name => [name, { default: null, rendered: false }])),
  parseHTML: () => [{ tag: 'span[data-note-pointer]', getAttrs: element => clipboardPointer(element.getAttribute('data-note-pointer')) }],
  renderHTML({ node }) {
    const parsed = NotePointerSchema.safeParse(node.attrs)
    return parsed.success ? ['span', { 'data-note-pointer': pointerUrl(parsed.data) }] : ['span']
  },
  addNodeView: () => ReactNodeViewRenderer(PointerView, { as: 'span' }),
})
