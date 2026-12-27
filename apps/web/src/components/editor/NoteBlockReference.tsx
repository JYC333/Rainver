import { readerNodeText } from '@rainver/reader-document'
import { Node } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { createContext, useContext, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  NOTE_BLOCK_REFERENCE_NODE,
  NOTE_QUERY_NODE,
  NoteBlockReferenceSchema,
  type NoteBlockReference,
  type NoteBlockReferenceRead,
} from '@rainver/protocol'
import { notesApi } from '../../api/client'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { spacePath } from '../../core/spacePath'
import { useAppTranslation } from '../../i18n'
import { subscribeNotePreviewForeground } from './notePreviewForeground'
import { noteBlockHash, parseNoteBlockLink } from './noteBlockReferenceLinks'
import { NoteLinkHover } from './NoteLinkHover'
import { NoteQueryPreview } from './NoteQuery'
import { ReadOnlyTiptapReader } from './ReadOnlyTiptapReader'

export const NoteBlockReferenceScope = createContext<{
  spaceId: string
  isCurrent: () => boolean
  personal?: boolean
  hostNoteId?: string
  projectId?: string | null
  personalSpaceId?: string | null
  reading?: boolean
  localPreview?: (pointer: import('@rainver/protocol').NotePointer) => import('@rainver/protocol').MyNotePreview | undefined
  /** With `localPreview`, whose editor is used on a trusted device also while it is connected: whether the server can be asked for what the device does not hold. */
  online?: boolean
} | null>(null)

const REFRESH_MS = 15_000

export function NoteBlockPreview({ pointer, showOrigin = true }: {
  pointer: NoteBlockReference | null
  showOrigin?: boolean
}) {
  const scope = useContext(NoteBlockReferenceScope)
  const { t } = useAppTranslation()
  if (!scope || !pointer || !scope.isCurrent()) {
    return <p className="text-sm text-muted-foreground">{t('knowledge_ui.block_reference.unavailable')}</p>
  }
  if (scope.localPreview) {
    const value = scope.localPreview({ ...pointer, spaceId: scope.spaceId })
    return value ? <Link to={spacePath(scope.spaceId, '/knowledge/notes/' + pointer.noteId + noteBlockHash(pointer.sourceBlockId))}
      className="text-primary underline">{value.text.slice(0, 100) || value.title}</Link>
      : <span className="text-muted-foreground">{t('knowledge_ui.block_reference.unavailable')}</span>
  }
  return <ScopedPreview key={JSON.stringify([scope.spaceId, pointer])} {...{ scope, pointer, showOrigin }} />
}

function ScopedPreview({ scope, pointer, showOrigin }: {
  scope: NonNullable<React.ContextType<typeof NoteBlockReferenceScope>>
  pointer: NoteBlockReference
  showOrigin: boolean
}) {
  const { t } = useAppTranslation()
  const [block, setBlock] = useState<NoteBlockReferenceRead | null>()
  const [sourceCheck, setSourceCheck] = useState(0)
  const { spaceId, isCurrent } = scope
  const { noteId, sourceBlockId, version } = pointer
  useEffect(() => {
    let current: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let etag: string | undefined
    let querySource = false

    function stop() {
      current?.abort()
      clearTimeout(timer)
    }

    function clearPreview() {
      etag = undefined
      querySource = false
      setBlock(null)
    }

    function refresh(restart = false) {
      if (!isCurrent() || document.visibilityState === 'hidden') {
        stop()
        current = undefined
        clearPreview()
        return
      }
      if (current && !restart) return
      stop()
      const request = new AbortController()
      current = request
      timer = setTimeout(() => {
        request.abort()
        current = undefined
        clearPreview()
        refresh()
      }, REFRESH_MS)
      void notesApi.readBlockReference({ noteId, sourceBlockId, version }, { spaceId, signal: request.signal }, etag)
        .then(result => {
          if (request.signal.aborted) return
          if (!isCurrent() || document.visibilityState === 'hidden') {
            clearPreview()
            return
          }
          if (result) {
            etag = result.etag
            const content = result.block.content_json.content
            querySource = Array.isArray(content) && content[0]?.type === NOTE_QUERY_NODE
            setBlock(result.block)
          }
          if (querySource) setSourceCheck(check => check + 1)
        })
        .catch(() => {
          if (!request.signal.aborted) clearPreview()
        })
        .finally(() => {
          if (current !== request) return
          current = undefined
          clearTimeout(timer)
          timer = setTimeout(refresh, REFRESH_MS)
        })
    }

    refresh()
    const unsubscribe = subscribeNoteChanged(detail => {
      if (detail.noteId === noteId) refresh(true)
    })
    const unsubscribeForeground = subscribeNotePreviewForeground(() => refresh())
    return () => {
      stop()
      unsubscribe()
      unsubscribeForeground()
    }
  }, [spaceId, isCurrent, noteId, sourceBlockId, version])

  if (!scope.isCurrent()) return null
  const content = block?.content_json.content
  const source = Array.isArray(content) ? content[0] : undefined
  if (!block) return <div data-note-block-preview role="status" className="text-sm text-muted-foreground">
    {t(block === undefined ? 'knowledge_ui.block_reference.loading' : 'knowledge_ui.block_reference.unavailable')}
  </div>

  const origin = version === null ? t('knowledge_ui.block_reference.live') : t('knowledge_ui.block_reference.version', { version })
  const path = spacePath(spaceId, `/knowledge/notes/${encodeURIComponent(noteId)}${noteBlockHash(sourceBlockId, version)}`)
  const query = source?.type === NOTE_QUERY_NODE
  if (showOrigin && !query) {
    const text = readerNodeText(block.content_json).replace(/\s+/gu, ' ').trim()
    const label = text.replace(/^(.{100}).+$/u, '$1…') || t('knowledge_ui.block_reference.open_source')
    return <NoteLinkHover data-note-block-preview scope={scope} blockPreview={<>
      {version !== null && <p className="text-xs font-medium text-muted-foreground">{origin}</p>}
      <ReadOnlyTiptapReader noteBody contentJson={block.content_json} normalizedText="" className="max-w-full break-words" />
    </>}>
      <Link to={path} aria-description={origin}>{label}</Link>
    </NoteLinkHover>
  }

  // Query results remain interactive. A pinned destination shows the exact
  // historical block above the current document, never a link to itself.
  return <section data-note-block-preview className="my-2 min-w-0 overflow-hidden rounded-md border border-border bg-card px-3 py-2">
    <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
      <span>{origin}</span>
      {showOrigin && <Link className="text-primary underline underline-offset-2" to={path}>
        {t('knowledge_ui.block_reference.open_source')}
      </Link>}
    </div>
    {query
      ? <NoteQueryPreview key={JSON.stringify([noteId, sourceBlockId, version])} attrs={source.attrs} sourceCheck={sourceCheck} />
      : <ReadOnlyTiptapReader noteBody contentJson={block.content_json} normalizedText="" className="max-w-full break-words" />}
  </section>
}

function BlockReferenceView({ node }: NodeViewProps) {
  const parsed = NoteBlockReferenceSchema.safeParse(node.attrs)
  return <NodeViewWrapper contentEditable={false} className="min-w-0 select-none">
    <NoteBlockPreview pointer={parsed.success ? parsed.data : null} />
  </NodeViewWrapper>
}

const CLIPBOARD_POINTER = 'data-rainver-note-block'

export const NoteBlockReferenceNode = Node.create<{ clipboardSpaceId: () => string | undefined }>({
  name: NOTE_BLOCK_REFERENCE_NODE,
  group: 'block',
  atom: true,
  addAttributes() {
    return {
      noteId: { default: null, rendered: false },
      // The embed's own blockId is declared by BlockIds.
      sourceBlockId: { default: null, rendered: false },
      version: { default: null, rendered: false },
    }
  },
  addOptions() {
    return { clipboardSpaceId: () => undefined }
  },
  parseHTML() {
    return [{
      tag: `div[${CLIPBOARD_POINTER}]`,
      getAttrs: element => {
        const spaceId = this.options.clipboardSpaceId()
        const location = new URL(window.location.href)
        const link = element.getAttribute(CLIPBOARD_POINTER)
        return (spaceId && link?.startsWith(location.origin + '/') && parseNoteBlockLink(link, location, spaceId)) || false
      },
    }]
  },
  renderHTML({ node }) {
    const spaceId = this.options.clipboardSpaceId()
    const parsed = NoteBlockReferenceSchema.safeParse(node.attrs)
    if (!spaceId || !parsed.success) return ['div']
    const { noteId, sourceBlockId, version } = parsed.data
    const path = spacePath(spaceId, `/knowledge/notes/${encodeURIComponent(noteId)}${noteBlockHash(sourceBlockId, version)}`)
    return ['div', { [CLIPBOARD_POINTER]: new URL(path, window.location.href).href }]
  },
  addNodeView: () => ReactNodeViewRenderer(BlockReferenceView),
})
