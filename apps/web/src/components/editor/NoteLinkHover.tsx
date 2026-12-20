import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { readerNodeText } from '@rainver/reader-document'
import { useNoteDock } from './NoteDock'
import { parseNoteBlockHash } from './noteBlockReferenceLinks'
import { Button } from '../ui/button'
import { notesApi } from '../../api/client'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { spacePath } from '../../core/spacePath'
import { useAppTranslation } from '../../i18n'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover'
import { subscribeNotePreviewForeground } from './notePreviewForeground'

/** Share the same route check between editor navigation and preview reads. */
export function bodyNoteLink(target: EventTarget | null, spaceId: string) {
  const anchor = target instanceof Element ? target.closest('a[href]') : null
  if (!(anchor instanceof HTMLAnchorElement) || anchor.origin !== window.location.origin
    || anchor.hasAttribute('download')) return null
  const prefix = spacePath(spaceId, '/')
  if (!anchor.pathname.startsWith(prefix)) return null
  const path = anchor.pathname.slice(prefix.length - 1)
  const match = /^\/(?:knowledge|projects\/[^/]+)\/notes\/([^/]+)\/?$/.exec(path)
  if (!match) return null
  try { decodeURIComponent(match[1]!) } catch { return null }
  return { anchor, path, id: match[1]! }
}

type Scope = {
  hostNoteId?: string
  spaceId: string
  isCurrent: () => boolean
  localPreview?: (pointer: import('@rainver/protocol').NotePointer) => import('@rainver/protocol').MyNotePreview | undefined
}
type Target = NonNullable<ReturnType<typeof bodyNoteLink>>

// Tiptap owns the individual anchors. Delegate inside the body and keep the
// popup outside the editable document. Embeds supply their own authorized read.
export function NoteLinkHover({ inline, scope, blockPreview, onOpenBeside, children, ...props }: ComponentProps<'div'> & {
  scope: Scope | null
  inline?: boolean
  blockPreview?: ReactNode
  onOpenBeside?: () => void
}) {
  const dock = useNoteDock()
  const { t } = useAppTranslation()
  const [target, setTarget] = useState<Target | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const pending = useRef<{ anchor: HTMLAnchorElement; controller: AbortController } | null>(null)
  const cancel = () => {
    clearTimeout(timer.current)
    pending.current?.controller.abort()
    pending.current = null
  }
  const close = () => { cancel(); setTarget(null) }
  function enter(element: EventTarget, delay: number) {
    if (!scope?.isCurrent() || !(element instanceof Element) || element.closest('[data-note-link-preview]')) return
    const link = bodyNoteLink(element, scope.spaceId)
    if (!link || (!blockPreview && link.anchor.closest('[data-note-block-preview]'))) return
    if (delay && pending.current?.anchor === link.anchor) return
    cancel()
    if (link.anchor === target?.anchor) return
    setTarget(null)
    const controller = new AbortController()
    pending.current = { anchor: link.anchor, controller }
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') cancel()
    }, { signal: controller.signal })
    timer.current = setTimeout(() => {
      controller.abort()
      pending.current = null
      if (link.anchor.isConnected && scope.isCurrent() && document.visibilityState !== 'hidden'
        && bodyNoteLink(link.anchor, scope.spaceId)?.path === link.path) setTarget(link)
    }, delay)
  }
  function leave(element: EventTarget) {
    if (!(element instanceof Element) || !element.closest('a[href]')) return
    cancel()
    timer.current = setTimeout(close, 150)
  }
  useEffect(() => () => cancel(), [scope])
  useEffect(() => {
    if (!target) return
    const pane = target.anchor.closest('[data-note-scroll-pane]')
    pane?.addEventListener('scroll', close)
    document.addEventListener('visibilitychange', close)
    return () => {
      pane?.removeEventListener('scroll', close)
      document.removeEventListener('visibilitychange', close)
    }
  }, [target])

  // A route change can place a link underneath a stationary pointer. Wait
  // for intentional movement so the new page opens without a floating card.
  const Wrapper = inline ? 'span' : 'div'
  return <Wrapper {...props} onPointerMoveCapture={e => {
    if (e.pointerType === 'mouse' && !e.buttons) {
      enter(e.target, 240)
    }
  }} onPointerOutCapture={e => {
    const anchor = (e.target as Element).closest('a[href]')
    if (anchor && e.relatedTarget instanceof Node && anchor.contains(e.relatedTarget)) return
    leave(e.target)
  }} onFocus={e => {
    if (e.target.matches(':focus-visible')) enter(e.target, 0)
  }}
    onBlur={e => leave(e.target)} onPointerDown={e => { if (!(e.target as Element).closest('[data-note-link-preview]')) close() }}
    onKeyDownCapture={e => { if (e.key !== 'Tab' && !(e.target as Element).closest('[data-note-link-preview]')) close() }}>
    {children}
    {target && scope?.isCurrent() && target.anchor.isConnected && <Popover open onOpenChange={open => { if (!open) close() }}>
      <PopoverAnchor virtualRef={{ current: target.anchor }} />
      <PopoverContent role="dialog" aria-label={t('knowledge_ui.desk.source')} onFocus={cancel} data-note-link-preview="" align="start"
        side={!inline && window.innerWidth >= 768 ? 'right' : 'bottom'}
        className="space-y-1 break-words" onPointerEnter={cancel} onPointerLeave={close}
        onOpenAutoFocus={e => e.preventDefault()} onCloseAutoFocus={e => e.preventDefault()}>
        {inline ? blockPreview : <NoteExcerpt key={target.path + target.anchor.hash} scope={scope} id={target.id}
          hash={target.anchor.hash} detail={blockPreview} />}
        {dock && scope.hostNoteId && !scope.localPreview && <Button size="sm" variant="ghost" onClick={() => {
          if (scope.isCurrent() && scope.hostNoteId) {
            dock.show({ host: scope.hostNoteId, path: target.path + target.anchor.hash, id: target.id })
            onOpenBeside?.()
          }
          close()
        }}>{t('knowledge_ui.desk.beside')}</Button>}
      </PopoverContent>
    </Popover>}
  </Wrapper>
}

export function NoteExcerpt({ scope: { spaceId, isCurrent, localPreview }, id, hash = '', expanded, detail }: {
  scope: Scope; id: string; hash?: string; expanded?: boolean; detail?: ReactNode
}) {
  const { t } = useAppTranslation()
  const [preview, setPreview] = useState<{ title: string; text: string; section: string; before: string; after: string } | null>()
  useEffect(() => {
    if (localPreview) return
    let request: AbortController | undefined
    function load() {
      request?.abort()
      if (!isCurrent() || document.visibilityState === 'hidden') {
        setPreview(null)
        return
      }
      request = new AbortController()
      const { signal } = request
      void notesApi.get(id, { spaceId, signal }).then(note => {
        if (signal.aborted) return
        if (!isCurrent() || note.space_id !== spaceId || encodeURIComponent(note.id) !== id
          || note.status !== 'active' || note.can_read_content === false) {
          setPreview(null)
          return
        }
        const pointer = parseNoteBlockHash(note.id, hash)
        const blocks: import('@tiptap/core').JSONContent[] = Array.isArray(note.content_json?.content) ? note.content_json.content : []
        const index = pointer && pointer.version === null
          ? blocks.findIndex(b => b.attrs?.blockId === pointer.sourceBlockId) : -1
        const section = index > 0 && blocks.slice(0, index).reverse().find(b => b.type === 'heading')
        const line = (i: number) => blocks[i] ? readerNodeText(blocks[i]) : ''
        setPreview({ title: note.title, section: section ? readerNodeText(section) : '',
          before: index > 0 && blocks[index - 1] !== section ? line(index - 1).slice(-240) : '',
          after: index >= 0 ? line(index + 1).slice(0, 240) : '',
          text: index >= 0 ? line(index) : pointer ? '' : expanded
            ? note.plain_text || blocks.map(b => readerNodeText(b)).join('\n')
            : (note.excerpt?.trim() || note.plain_text || '').slice(0, 400) })
      }).catch(() => { if (!signal.aborted) setPreview(null) })
    }
    load()
    const timer = setInterval(load, 15_000)
    const unsubscribe = subscribeNoteChanged(detail => { if (detail.noteId && encodeURIComponent(detail.noteId) === id) load() })
    const foreground = subscribeNotePreviewForeground(load)
    return () => { request?.abort(); clearInterval(timer); unsubscribe(); foreground() }
  }, [id, spaceId, isCurrent, hash, expanded, localPreview])

  if (!isCurrent()) return null
  if (localPreview) {
    const pointer = parseNoteBlockHash(id, hash)
    const value = hash.startsWith('#note-version-') ? undefined : localPreview({
      noteId: id, spaceId, sourceBlockId: pointer?.sourceBlockId ?? null, version: pointer?.version ?? null,
    })
    return value ? <><strong>{value.title}</strong><p className="line-clamp-5 whitespace-pre-line">{value.text}</p></>
      : <p className="text-muted-foreground">{t('knowledge_ui.inline_link.preview_unavailable')}</p>
  }
  if (!preview && detail) return <>{detail}</>
  if (!preview) return <p className="text-muted-foreground">{t(preview === null
    ? 'knowledge_ui.inline_link.preview_unavailable' : 'knowledge_ui.inline_link.preview_loading')}</p>
  return <>
    <p className="line-clamp-2 font-semibold">{preview.title || t('knowledge_ui.note_input.untitled')}{preview.section && ' › ' + preview.section}</p>
    {preview.before && <p className="line-clamp-2 text-xs text-muted-foreground">{preview.before}</p>}
    {detail ?? (preview.text && <p className={expanded ? 'my-3 whitespace-pre-wrap break-words border-l-2 border-primary pl-3 text-sm leading-7' : 'line-clamp-5 whitespace-pre-line text-muted-foreground'}>{preview.text}</p>)}
    {preview.after && <p className="line-clamp-2 text-xs text-muted-foreground">{preview.after}</p>}
  </>
}
