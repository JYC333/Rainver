import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { ChevronRight, Copy, Eraser, FileText, Highlighter, NotebookPen, Pencil, Send, Sparkles, Square, SquareDashed, X } from 'lucide-react'
import { toast } from 'sonner'
import { READER_QUESTION_KINDS, READER_QUESTION_LIMITS, type ReaderQuestionKind } from '@rainver/protocol'
import { pdfDisplayQuote } from '@rainver/reader-document'
import { useMountedSession } from '../../../hooks/useMountedSession'
import { useAppTranslation } from '../../../i18n'
import { safeHttpUrl } from '../../../lib/safeHttpUrl'
import { cn, errMsg } from '../../../lib/utils'
import { MessageResponse } from '../../ai-elements/message'
import { safeStreamdownProps } from '../../ai-elements/safeMarkdown'
import { AiGenerated } from '../../reader/AiGenerated'
import { ReaderChoice } from '../../reader/ReaderChoice'
import { copyText } from '../../reader/readerClipboard'
import { Button } from '../../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible'
import { Select } from '../../ui/select'
import { Skeleton } from '../../ui/skeleton'
import { Spinner } from '../../ui/spinner'
import { Textarea } from '../../ui/textarea'
import { withCitations } from './answerText'
import type { AskedQuestion, QuestionTrouble, ReaderQuestions, SavedAnswer } from './useReaderQuestions'

/** The address of a page in the panel's own links. The model can write it too, so a page is a button only where it was sent. */
const CITE = '/pdf-citation/', CITED_PAGE = /^\/pdf-citation\/(0|[1-9]\d{0,5})$/
type Node = { tagName?: string; properties?: { href?: unknown }; children?: Node[] }
/** Gives citations a name of their own, and leaves as a link only an outside address, which asks before it is followed (safeMarkdown.tsx). Any other would lead into this app unasked, or nowhere, so it is its words. */
const answerLinks = () => (tree: Node) => {
  const visit = (node: Node) => {
    if (node.tagName === 'a') {
      const href = String(node.properties?.href)
      if (href.startsWith(CITE)) node.tagName = 'pdf-citation'
      else if (!safeHttpUrl(href)) node.tagName = 'rainver-file-link'
    }
    node.children?.forEach(visit)
  }
  visit(tree)
}
const answerPlugins = [...safeStreamdownProps.rehypePlugins!, answerLinks]
/** An answer loads nothing: of a picture in it there are its words. */
const PictureWords = ({ alt }: ComponentProps<'img'>) => <>{alt}</>
/** And it opens no file and no place in this app: a model can name one here, but nobody has looked at it. */
const LinkWords = ({ children }: ComponentProps<'a'>) => <>{children}</>

export interface PdfQuestionPanelProps {
  questions: ReaderQuestions
  /** The page as people name it, from its place in the file. */
  pageName: (pageIndex: number) => string
  onGoTo: (question: AskedQuestion, pageIndex: number) => void
  onArea: () => void
  onSaved: (saved: SavedAnswer) => void
  onAnnotations: () => void
  overlay: boolean
  onClose: () => void
}

/** Asks the person's Assistant about the open PDF: what about, what is sent, who answers, and the answers of this sitting. */
export function PdfQuestionPanel({ questions, pageName, onGoTo, onArea, onSaved, onAnnotations, overlay, onClose }: PdfQuestionPanelProps) {
  const { t } = useAppTranslation()
  const { asked, subject, working } = questions
  const end = useRef<HTMLDivElement>(null), own = useRef<HTMLElement>(null), opened = useRef(false)
  // With a subject its own part takes the keyboard. Later on this does so only where the button that had it is gone.
  useEffect(() => {
    if (!subject && (!opened.current || document.activeElement === document.body)) own.current?.focus({ preventScroll: true })
    opened.current = true
  }, [subject, asked.length])
  useEffect(() => { if (asked.length) end.current?.scrollIntoView?.({ block: 'nearest' }) }, [asked.length])
  return <aside ref={own} tabIndex={-1} className={cn('reader-inspector flex h-full flex-col border-l border-border bg-background outline-none', overlay && 'reader-inspector-overlay')} aria-label={t('pdf_questions.region')}>
    <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2">
      <p className="flex min-w-0 items-center gap-1.5 text-sm font-medium"><Sparkles aria-hidden className="size-4 shrink-0 text-muted-foreground" />{t('pdf_questions.title')}</p>
      <div className="flex shrink-0 items-center gap-0.5">
        {asked.length > 0 && <Button variant="ghost" size="icon-sm" disabled={working} aria-label={t('pdf_questions.clear')} title={t('pdf_questions.clear')} onClick={questions.clear}><Eraser className="size-4" /></Button>}
        <Button variant="ghost" size="icon-sm" aria-label={t('pdf_questions.back')} title={t('pdf_questions.back')} onClick={onAnnotations}><Highlighter className="size-4" /></Button>
        <Button variant="ghost" size="icon-sm" aria-label={t('pdf_questions.close')} title={t('pdf_questions.close')} onClick={onClose}><X className="size-4" /></Button>
      </div>
    </div>
    {/* Always here, so that a change of its words is told. The words that arrive are not: they come many times a second. */}
    <p role="status" className="sr-only">{asked.at(-1)?.status === 'answered' ? t('pdf_questions.answered') : ''}</p>
    <div className="reader-inspector-body">
    {asked.length > 0 && <div className="divide-y divide-border border-b border-border">
      {asked.map(question => <Asked key={question.key} question={question} questions={questions} pageName={pageName} onGoTo={page => onGoTo(question, page)} onSaved={onSaved} />)}
      <div ref={end} className="px-3 py-2 text-xs text-muted-foreground">{t('pdf_questions.kept')}</div>
    </div>}
    {subject ? <Composer questions={questions} pageName={pageName} /> : <section className="space-y-3 p-3" aria-label={t('pdf_questions.start')}>
      <p className="text-sm font-medium">{t('pdf_questions.start')}</p>
      <div className="flex flex-col gap-1.5">
        <Button variant="outline" className="justify-start" onClick={() => questions.about({ about: 'document', anchor: null })}><FileText className="size-4" />{t('pdf_questions.about_document')}</Button>
        <Button variant="outline" className="justify-start" onClick={onArea}><SquareDashed className="size-4" />{t('pdf_questions.about_area')}</Button>
      </div>
      <p className="text-xs text-muted-foreground">{t('pdf_questions.start_hint')}</p>
    </section>}
    </div>
  </aside>
}

function useTrouble() {
  const { t } = useAppTranslation()
  return ({ code, message }: QuestionTrouble) => {
    const known = code === 'reader_question_refused' || !code ? '' : t(`pdf_questions.trouble.${code}`, { defaultValue: '', pages: READER_QUESTION_LIMITS.pages, characters: READER_QUESTION_LIMITS.characters.toLocaleString() })
    return known || message || t('pdf_questions.failed')
  }
}

const Heading = ({ children }: { children: ReactNode }) => <p className="text-xs font-medium text-muted-foreground">{children}</p>
const Quoted = ({ children }: { children: ReactNode }) => <blockquote className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words border-l-2 border-border pl-2 text-xs text-foreground">{children}</blockquote>

/** What is asked next, with everything that would go along in plain sight above the button that sends it. */
function Composer({ questions, pageName }: { questions: ReaderQuestions; pageName: (pageIndex: number) => string }) {
  const { t } = useAppTranslation(), told = useTrouble(), inSession = useMountedSession()
  const { preview, loading, refused, history, working } = questions, subject = questions.subject!, { about } = subject
  const kinds = READER_QUESTION_KINDS[about], [chosen, setKind] = useState<ReaderQuestionKind>(kinds[0]!), [words, setWords] = useState('')
  const kind = kinds.includes(chosen) ? chosen : kinds[0]!
  const own = useRef<HTMLElement>(null)
  // Opened from a toolbar that is gone by now.
  useEffect(() => { own.current?.focus({ preventScroll: true }) }, [subject])
  const [picture, setPicture] = useState<string | null>(null), [size, setSize] = useState<{ width: number; height: number } | null>(null), image = preview?.image ?? null
  useEffect(() => {
    if (!image) return
    const address = URL.createObjectURL(image)
    setPicture(address)
    return () => { URL.revokeObjectURL(address); setPicture(null); setSize(null) }
  }, [image])
  const result = preview?.result, responder = result?.responder ?? null
  const pages = (all: { page_index: number }[]) => about === 'document' ? t('pdf_questions.pages', { count: all.length }) : all.map(page => t('pdf_questions.page', { page: pageName(page.page_index) })).join(', ')
  const options = result?.responders.flatMap(each => each.models.map(model => ({
    value: JSON.stringify([each.runtime_profile_id, model.id]), label: model.name, groupLabel: each.name, ...(about === 'area' && !each.takes_images ? { description: t('pdf_questions.no_pictures') } : {}),
  }))) ?? []
  const wordless = about === 'area' && result?.image === 'not_taken' && !result.passage
  const trouble = refused ?? (result && !responder ? { code: 'reader_no_responder', message: '' } : wordless ? { code: 'reader_no_text', message: '' } : null)
  const ready = result && responder && !loading && !trouble && !working && (kind !== 'ask' || words.trim())
  return <section ref={own} tabIndex={-1} className="space-y-3 p-3 outline-none" aria-label={t(`pdf_questions.subject_${about}`)}>
    <div className="flex items-center justify-between gap-2">
      <p className="min-w-0 text-sm"><span className="text-muted-foreground">{t('pdf_questions.about')}: </span><span className="font-medium">{t(`pdf_questions.subject_${about}`)}</span>
        {subject.anchor && <span className="text-muted-foreground"> · {subject.anchor.parts.map(part => t('pdf_questions.page', { page: pageName(part.page_index) })).join(', ')}</span>}</p>
      <Button variant="ghost" size="icon-sm" className="shrink-0" aria-label={t('pdf_questions.other_subject')} title={t('pdf_questions.other_subject')} onClick={() => questions.about(null)}><X className="size-3.5" /></Button>
    </div>
    <ReaderChoice label={t('pdf_questions.task')} value={kind} onChange={setKind} options={kinds.map(value => ({ value, label: t(`pdf_questions.kind_${value}`) }))} />
    {kind === 'ask' && <Textarea className="min-h-0 resize-none text-sm" rows={3} maxLength={READER_QUESTION_LIMITS.question} aria-label={t('pdf_questions.question')} placeholder={t('pdf_questions.question_placeholder')} value={words} onChange={event => setWords(event.target.value)} />}
    <div className="space-y-2 rounded-md border border-border bg-muted/40 p-2.5" role="group" aria-label={t('pdf_questions.sent')} aria-busy={loading}>
      <Heading>{t('pdf_questions.sent')}</Heading>
      {loading && !result && <div role="status" className="space-y-2"><span className="sr-only">{t('pdf_questions.reading')}</span><Skeleton className="h-3 w-3/4" /><Skeleton className="h-3 w-full" /><Skeleton className="h-3 w-1/2" /></div>}
      {trouble && <div role="alert" className="space-y-2 text-xs">
        <p>{told(trouble)}</p>
        {refused && <Button variant="outline" size="sm" disabled={loading} onClick={questions.again}>{t('reading.retry')}</Button>}
      </div>}
      {result && !trouble && <>
        {about === 'document' ? <p className="break-words text-xs">{t('pdf_questions.document_text', { pages: pages(result.pages), characters: result.characters.toLocaleString() })}</p> : <>
          <p className="break-words text-xs text-muted-foreground">{t('pdf_questions.from', { title: result.title, pages: pages(result.pages) })}</p>
          {result.image === 'sent' && picture && <figure className="m-0 space-y-1"><figcaption className="text-xs text-muted-foreground">{t('pdf_questions.picture')}</figcaption>
            {/* Room around it, so that a line which the area cuts is seen to be cut by the area and not by the panel. */}
            <div className="flex justify-center rounded border border-border bg-muted p-2"><img src={picture} alt={t('pdf_questions.picture')} className="max-h-80 max-w-full object-contain shadow-sm" onLoad={({ currentTarget: { naturalWidth: width, naturalHeight: height } }) => setSize({ width, height })} /></div>
            {size && <p className="text-xs text-muted-foreground">{t('pdf_questions.picture_whole', size)}</p>}</figure>}
          {result.image === 'not_taken' && <p role="status" className="text-xs">{t('pdf_questions.picture_not_taken', { name: responder!.model_name })}</p>}
          {result.passage && <>{about === 'area' && <p className="text-xs text-muted-foreground">{t('pdf_questions.words_in_area')}</p>}<Quoted>{pdfDisplayQuote(result.passage)}</Quoted></>}
          {about === 'text' && (result.before || result.after ? <Collapsible>
            <CollapsibleTrigger className="group flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><ChevronRight aria-hidden className="size-3 transition-transform group-data-[state=open]:rotate-90" />{t('pdf_questions.around')}</CollapsibleTrigger>
            <CollapsibleContent className="mt-1.5"><Quoted><span className="text-muted-foreground">{result.before}</span><mark className="bg-primary/15 text-foreground">{result.passage}</mark><span className="text-muted-foreground">{result.after}</span></Quoted></CollapsibleContent>
          </Collapsible> : <p className="text-xs text-muted-foreground">{t('pdf_questions.nothing_around')}</p>)}
        </>}
        {history.length > 0 && <Collapsible>
          <CollapsibleTrigger className="group flex items-center gap-1 text-left text-xs hover:text-foreground"><ChevronRight aria-hidden className="size-3 shrink-0 transition-transform group-data-[state=open]:rotate-90" />{t('pdf_questions.earlier', { count: history.length })}</CollapsibleTrigger>
          <CollapsibleContent className="mt-1.5 space-y-1.5">{history.map((each, index) => <Quoted key={index}><span className="font-medium">{each.question}</span>{'\n'}{each.answer}</Quoted>)}</CollapsibleContent>
        </Collapsible>}
        <p className="text-xs text-muted-foreground">{t('pdf_questions.nothing_else')}</p>
      </>}
    </div>
    {options.length > 0 && <div className="space-y-1.5">
      <Heading>{t('pdf_questions.answers')}</Heading>
      <Select ariaLabel={t('pdf_questions.answers')} options={options} disabled={loading || working} wrapLabels
        value={responder ? JSON.stringify([responder.runtime_profile_id, responder.model]) : ''} onChange={value => { const [runtime_profile_id, model] = JSON.parse(value) as [string, string]; questions.choose({ runtime_profile_id, model }) }} />
    </div>}
    <Button className="w-full" disabled={!ready} onClick={() => void questions.ask(kind, kind === 'ask' ? words.trim() : null, () => { if (!inSession()) return; setWords(''); setKind('ask') })}><Send className="size-4" />{t('pdf_questions.send')}</Button>
  </section>
}

/** One question with its answer, which the person may correct, save or let go. */
function Asked({ question, questions, pageName, onGoTo, onSaved }: { question: AskedQuestion; questions: ReaderQuestions; pageName: (pageIndex: number) => string; onGoTo: (pageIndex: number) => void; onSaved: (saved: SavedAnswer) => void }) {
  const { t } = useAppTranslation(), told = useTrouble(), inSession = useMountedSession()
  const { about, anchor, kind, status, text, pages } = question
  const [editing, setEditing] = useState(false), [saving, setSaving] = useState(false), [saved, setSaved] = useState<Partial<Record<'annotation' | 'note', string>>>({})
  const title = t(`pdf_questions.kind_${kind}`), place = anchor && t('pdf_questions.page', { page: anchor.parts.map(part => pageName(part.page_index)).join('–') })
  const quote = anchor?.quote ? pdfDisplayQuote(anchor.quote.exact) : null, cut = quote && quote.length > 160 ? `${quote.slice(0, 160).trimEnd()}…` : quote
  const cite = (page: number) => `(${t('pdf_questions.cite', { page: pageName(page) })})`
  const plain = () => withCitations(text, pages, cite).trim()
  const acting = useRef(false)
  const act = async (action: () => Promise<void>) => {
    // A ref: two presses inside one render do it once.
    if (acting.current) return
    acting.current = true; setSaving(true)
    try { await action() } catch (error) { if (inSession()) toast.error(errMsg(error)) } finally { acting.current = false; if (inSession()) setSaving(false) }
  }
  const save = (as: 'annotation' | 'note') => act(async () => {
    const made = await questions.save(question, as, { cite, title: question.words ?? (cut ? t('pdf_questions.note_title', { kind: title, quote: cut }) : anchor ? t('pdf_questions.note_title_area', { kind: title, page: pageName(anchor.parts[0]!.page_index) }) : t('pdf_questions.note_title_document', { kind: title })) })
    if (!inSession()) return
    setSaved(now => ({ ...now, [as]: text })); onSaved(made)
  })
  const tooLong = plain().length > READER_QUESTION_LIMITS.answer, savable = !saving && !tooLong && Boolean(text.trim())
  return <article className="space-y-2 p-3" aria-label={question.words ?? title}>
    <header className="space-y-1">
      <p className="whitespace-pre-wrap break-words text-sm font-medium">{question.words ?? title}</p>
      <p className="line-clamp-2 text-xs text-muted-foreground">{[t(`pdf_questions.subject_${about}`), place, cut && `“${cut}”`].filter(Boolean).join(' · ')}</p>
    </header>
    {editing ? <Textarea className="text-sm" rows={10} aria-label={t('pdf_questions.answer')} value={text} onChange={event => questions.edit(question.key, event.target.value)} />
      : text && status !== 'failed' && <Answer text={text} pages={pages} pageName={pageName} onGoTo={onGoTo} live={status === 'working'} />}
    {(status === 'sending' || status === 'working') && <div className="flex items-center justify-between gap-2">
      <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground"><Spinner size="sm" />{t(status === 'sending' ? 'pdf_questions.sending' : 'pdf_questions.working')}</p>
      {status === 'working' && <Button variant="outline" size="sm" disabled={saving || question.stopped} onClick={() => void act(questions.stop)}><Square className="size-3" />{t('pdf_questions.stop')}</Button>}
    </div>}
    {status === 'failed' && <p role="alert" className="text-xs">{question.stopped ? t('pdf_questions.stopped') : told(question.trouble ?? { code: null, message: '' })}</p>}
    {status === 'answered' && <div className="space-y-1.5">
      <AiGenerated />
      <div className="flex flex-wrap items-center gap-1">
        {anchor && <Button variant="outline" size="sm" disabled={!savable || saved.annotation === text} onClick={() => void save('annotation')}><Highlighter className="size-3" />{t(saved.annotation === text ? 'pdf_questions.saved_annotation' : 'pdf_questions.save_annotation')}</Button>}
        <Button variant="outline" size="sm" disabled={!savable || saved.note === text} onClick={() => void save('note')}><NotebookPen className="size-3" />{t(saved.note === text ? 'pdf_questions.added_note' : 'pdf_questions.add_note')}</Button>
        <Button variant="ghost" size="sm" aria-pressed={editing} onClick={() => setEditing(!editing)}><Pencil className="size-3" />{t(editing ? 'pdf_questions.edit_done' : 'pdf_questions.edit')}</Button>
        <Button variant="ghost" size="icon-sm" aria-label={t('pdf_questions.copy')} title={t('pdf_questions.copy')} onClick={() => void copyText(plain()).then(done => done ? toast.success(t('reading.copied')) : toast.error(t('reading.copyFailed')))}><Copy className="size-3" /></Button>
      </div>
      {tooLong && <p role="alert" className="text-xs">{t('pdf_questions.too_long', { count: READER_QUESTION_LIMITS.answer })}</p>}
    </div>}
  </article>
}

/** The answer as formatted text, the pages that were sent as buttons that go there. The text is the model's: nothing in it is trusted. */
function Answer({ text, pages, pageName, onGoTo, live }: { text: string; pages: number[]; pageName: (pageIndex: number) => string; onGoTo: (pageIndex: number) => void; live: boolean }) {
  const { t } = useAppTranslation(), latest = useRef({ onGoTo, pageName, pages, t })
  latest.current = { onGoTo, pageName, pages, t }
  const components = useMemo(() => ({
    ...safeStreamdownProps.components,
    img: PictureWords, 'rainver-file-image': PictureWords, 'rainver-file-link': LinkWords,
    'pdf-citation': ({ href, children }: ComponentProps<'a'>) => {
      const { pageName, pages, t } = latest.current, page = Number(href?.match(CITED_PAGE)?.[1] ?? NaN)
      if (!pages.includes(page)) return <>{children}</>
      return <button type="button" className="pdf-citation" aria-label={t('pdf_questions.go_to', { page: pageName(page) })} title={t('pdf_questions.go_to', { page: pageName(page) })} onClick={() => latest.current.onGoTo(page)}>{children}</button>
    },
  }), [])
  return <MessageResponse className="text-sm" components={components} rehypePlugins={answerPlugins} isAnimating={live} parseIncompleteMarkdown={live}>{withCitations(text, pages, page => `[${t('pdf_questions.cite', { page: pageName(page) }).replace(/[[\]\\]/g, '\\$&')}](${CITE}${page})`, live)}</MessageResponse>
}
