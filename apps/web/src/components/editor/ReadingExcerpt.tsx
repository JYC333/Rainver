import { Node } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ArrowUpRight, EyeOff, Lock, Type, Users } from 'lucide-react'
import { toast } from 'sonner'
import { READER_FILE_COLORS, READING_EXCERPT_NODE, ReadingExcerptRefSchema, type ReadingExcerpt } from '@rainver/protocol'
import { ApiRequestError, readingNotesApi } from '../../api/client'
import { subscribeNoteChanged } from '../../core/noteEvents'
import { useMountedSession } from '../../hooks/useMountedSession'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import { Button } from '../ui/button'
import { AiGenerated } from '../reader/AiGenerated'
import { NoteBlockReferenceScope } from './NoteBlockReference'
import { subscribeNotePreviewForeground } from './notePreviewForeground'

type Shown = Extract<ReadingExcerpt, { hidden: false }>
interface Excerpts {
  /** Undefined until the first answer. One that is missing afterwards does not belong to this Note. */
  items: ReadonlyMap<string, ReadingExcerpt> | undefined
  offline: boolean
  want: (id: string) => void
  reload: () => Promise<void>
}
const NOTHING: ReadonlyMap<string, ReadingExcerpt> = new Map()
const ExcerptsContext = createContext<Excerpts | null>(null)

/**
 * What the references of the open Note stand for. The Note body holds only
 * their ids, so one request asks for all of them once a reference is on the
 * page, and again when the person comes back to it. A refusal takes the quotes
 * off the screen. A device keeps none of them: its own editor asks too while it
 * is connected, and otherwise says when they are shown.
 */
export function ReadingExcerpts({ children }: { children: ReactNode }) {
  const scope = useContext(NoteBlockReferenceScope), inSession = useMountedSession()
  const spaceId = scope?.spaceId, noteId = scope?.hostNoteId, isCurrent = scope?.isCurrent
  const onDevice = Boolean(scope?.localPreview), disconnected = onDevice && !scope?.online
  const place = `${spaceId}/${noteId}`
  const [answer, setAnswer] = useState<{ place: string; items: Map<string, ReadingExcerpt>; unreached?: boolean }>()
  // What the last answer knew nothing of is asked for again: a reference that was taken out, and that Undo brings back.
  const wanted = useRef(new Set<string>()), answered = useRef<ReadonlyMap<string, ReadingExcerpt>>(NOTHING), request = useRef(0), timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const reload = useCallback(async () => {
    if (!spaceId || !noteId || disconnected || !isCurrent?.() || document.visibilityState === 'hidden') return
    clearTimeout(timer.current)
    const id = ++request.current, live = () => id === request.current && inSession() && isCurrent()
    const show = (items: Map<string, ReadingExcerpt>, unreached = false) => { if (live()) { answered.current = items; setAnswer({ place, items, unreached }) } }
    try { show(new Map((await readingNotesApi.excerpts(noteId, { spaceId })).map(item => [item.id, item]))) }
    catch (error) { show(new Map(), onDevice && !(error instanceof ApiRequestError && error.status < 500)) }
  }, [disconnected, inSession, isCurrent, noteId, onDevice, place, spaceId])
  const want = useCallback((id: string) => {
    if (wanted.current.has(id) && answered.current.has(id)) return
    wanted.current.add(id)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => void reload(), 0)
  }, [reload])
  useEffect(() => {
    if (wanted.current.size) void reload()
    const again = () => { if (wanted.current.size) void reload() }
    const stops = [subscribeNotePreviewForeground(again), subscribeNoteChanged(detail => { if (detail.noteId === noteId) again() })]
    return () => { stops.forEach(stop => stop()); clearTimeout(timer.current); request.current++ }
  }, [noteId, reload])
  // Outside a Note there is nobody to ask.
  const last = answer?.place === place ? answer : undefined, items = !spaceId || !noteId ? NOTHING : last?.items
  const offline = disconnected || Boolean(last?.unreached)
  const value = useMemo(() => ({ items, offline, want, reload }), [items, offline, want, reload])
  return <ExcerptsContext.Provider value={value}>{children}</ExcerptsContext.Provider>
}

export const annotationColor = (color: string | null) => `var(--annotation-${READER_FILE_COLORS.find(each => each === color) ?? 'yellow'})`

function ReadingExcerptView({ node, editor, getPos }: NodeViewProps) {
  const { t } = useAppTranslation(), excerpts = useContext(ExcerptsContext)
  const parsed = ReadingExcerptRefSchema.safeParse(node.attrs), id = parsed.success ? parsed.data.excerptId : null, want = excerpts?.want
  useEffect(() => { if (id) want?.(id) }, [id, want])
  const found = id ? excerpts?.items?.get(id) : undefined
  // Nobody is told whether there is a quote behind it, or of what.
  const said = excerpts?.offline ? 'offline' : excerpts?.items || !id || !excerpts ? 'hidden' : 'loading'
  return <NodeViewWrapper contentEditable={false} data-reading-excerpt="" className="my-3 min-w-0">
    {found && !found.hidden
      ? <Quote excerpt={found} reload={excerpts!.reload} editable={editor.isEditable} toText={() => {
          const at = getPos()
          if (at === undefined || editor.isDestroyed || !editor.isEditable) return false
          const paragraphs = found.quote_text.split('\n').filter(line => line.trim()).map(text => ({ type: 'paragraph', content: [{ type: 'text', text }] }))
          return editor.chain().insertContentAt({ from: at, to: at + node.nodeSize }, paragraphs).run()
        }} />
      : <p role="status" className="flex items-center gap-2 rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
          {said === 'hidden' && <EyeOff aria-hidden className="size-4 shrink-0" />}{t(`knowledge_ui.reading_excerpt.${said}`)}
        </p>}
  </NodeViewWrapper>
}

function Quote({ excerpt, editable, reload, toText }: { excerpt: Shown; editable: boolean; reload: () => Promise<void>; toText: () => boolean }) {
  const { t } = useAppTranslation(), spaceId = useContext(NoteBlockReferenceScope)?.spaceId, inSession = useMountedSession()
  const [busy, setBusy] = useState(false)
  const { quote_text: quote, shared, plain } = excerpt
  const page = excerpt.page_index === null ? null : t('knowledge_ui.reading_excerpt.page', { page: excerpt.page_label || excerpt.page_index + 1 })
  const act = async (action: (options: { spaceId: string }) => Promise<unknown>) => {
    if (busy || !spaceId) return
    setBusy(true)
    try { await action({ spaceId }) } catch (error) { if (inSession()) toast.error(errMsg(error)) } finally { if (inSession()) setBusy(false) }
  }
  const words = quote ? <span className="whitespace-pre-wrap break-words">{quote}</span>
    : <span className="text-muted-foreground">{t(excerpt.annotation_type === 'bookmark' ? 'knowledge_ui.reading_excerpt.bookmark' : 'knowledge_ui.reading_excerpt.area')}</span>
  const cited = excerpt.cited_pages
  return <figure className={plain ? 'm-0' : 'm-0 border-s-4 ps-3'} style={plain ? undefined : { borderInlineStartColor: annotationColor(excerpt.color) }}>
    {excerpt.question && <p className="m-0 mb-1 whitespace-pre-wrap break-words text-sm font-medium">{excerpt.question}</p>}
    {plain ? <p className="m-0">{words}</p> : /* The coloured bar is the figure's; the editor's own for a quote would be a second. */
      <blockquote style={{ border: 0, margin: 0, padding: 0 }}>{words}</blockquote>}
    <figcaption className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span className="min-w-0 break-words">{[excerpt.source_title, page].filter(Boolean).join(' · ')}</span>
      {excerpt.origin === 'agent' && <AiGenerated />}
      {cited.length > 0 && <span className="inline-flex flex-wrap items-center gap-x-1.5">{t('knowledge_ui.reading_excerpt.cited')}{cited.map(({ page_index, open_path }) => open_path
        ? <Link key={page_index} to={open_path} className="text-accent-foreground hover:underline">{page_index + 1}</Link> : <span key={page_index}>{page_index + 1}</span>)}</span>}
      {excerpt.open_path && <Link to={excerpt.open_path} className="inline-flex items-center gap-0.5 text-accent-foreground hover:underline">{t('knowledge_ui.reading_excerpt.open')}<ArrowUpRight aria-hidden className="size-3" /></Link>}
      {shared && <span className="inline-flex items-center gap-1"><Users aria-hidden className="size-3" />{t('knowledge_ui.reading_excerpt.shared')}</span>}
      {editable && <span className="reading-touch flex flex-wrap gap-1">
        {(excerpt.can_share || shared) && quote && <Button size="sm" variant="ghost" className="h-6 px-1.5 text-xs" disabled={busy} title={t(shared ? 'knowledge_ui.reading_excerpt.unshare_hint' : 'knowledge_ui.reading_excerpt.share_hint')}
          onClick={() => void act(async options => { await readingNotesApi.share(excerpt.id, !shared, options); await reload() })}>
          {shared ? <Lock className="size-3" /> : <Users className="size-3" />}{t(shared ? 'knowledge_ui.reading_excerpt.unshare' : 'knowledge_ui.reading_excerpt.share')}
        </Button>}
        {quote && !(plain && !excerpt.can_share) && <Button size="sm" variant="ghost" className="h-6 px-1.5 text-xs" disabled={busy}
          onClick={() => void act(async options => {
            if (await readingNotesApi.convert(excerpt.id, options) === 'text') { if (inSession()) toText(); return }
            await reload()
            if (inSession()) toast.info(t('knowledge_ui.reading_excerpt.kept_source'))
          })}>
          <Type className="size-3" />{t('knowledge_ui.reading_excerpt.to_text')}
        </Button>}
      </span>}
    </figcaption>
  </figure>
}

const CLIPBOARD_ID = 'data-rainver-reading-excerpt'

/** The clipboard carries the id alone. Pasted into another Note it stands for nothing. */
export const ReadingExcerptNode = Node.create({
  name: READING_EXCERPT_NODE,
  group: 'block',
  atom: true,
  addAttributes() { return { excerptId: { default: null, rendered: false } } },
  parseHTML() {
    return [{ tag: `div[${CLIPBOARD_ID}]`, getAttrs: element => {
      const parsed = ReadingExcerptRefSchema.safeParse({ excerptId: element.getAttribute(CLIPBOARD_ID) })
      return parsed.success && parsed.data
    } }]
  },
  renderHTML({ node }) { return ['div', { [CLIPBOARD_ID]: String(node.attrs.excerptId ?? '') }] },
  addNodeView: () => ReactNodeViewRenderer(ReadingExcerptView),
})
