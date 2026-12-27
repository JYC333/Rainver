import { useEffect, useMemo, useRef, useState } from 'react'
import { READER_QUESTION_LIMITS, type PdfAnchor, type ReaderFileAnnotation, type ReaderQuestionAbout, type ReaderQuestionKind, type ReaderQuestionPreview, type ReaderQuestionPreviewResult } from '@rainver/protocol'
import { conversationInputApi, followTurn, readerFilesApi, readerQuestionsApi, runsApi } from '../../../api/client'
import { commandOutcomeUnknown } from '../../../api/operations'
import { ApiRequestError, refusalCode } from '../../../api/transport'
import { useMountedSession } from '../../../hooks/useMountedSession'
import { useAppTranslation } from '../../../i18n'
import { sessionEpoch } from '../../../lib/sessionResidue'
import { errMsg } from '../../../lib/utils'
import { isReaderAccessError } from '../../reader/useReaderAnnotations'
import type { PdfSurface } from '../pdfSurface'
import { citedPages, withCitations } from './answerText'

export interface QuestionSubject { about: ReaderQuestionAbout; anchor: PdfAnchor | null }
/** Why nothing was sent or no answer came: a code that the panel has words for, or what the server said. */
export interface QuestionTrouble { code: string | null; message: string }
export interface QuestionPreview { result: ReaderQuestionPreviewResult; image: Blob | null }
export interface AskedQuestion {
  key: string
  about: ReaderQuestionAbout; anchor: PdfAnchor | null; kind: ReaderQuestionKind
  /** The person's own words, or null for one of the ready questions. */
  words: string | null
  /** The pages that were sent, counted from 0. */
  pages: number[]
  status: 'sending' | 'working' | 'answered' | 'failed'
  /** As the model wrote it, or as the person changed it. */
  text: string
  trouble: QuestionTrouble | null
  /** The person ended it. */
  stopped?: boolean
  id: string | null; answerSpaceId: string
}
export type SavedAnswer = { annotation: ReaderFileAnnotation; note: null } | { annotation: null; note: { id: string; space_id: string } }

class AreaNotDrawn extends Error {}
/** Of a request about the document: one that is gone or closed to the person may say so without a code. */
const troubleOf = (error: unknown): QuestionTrouble => error instanceof AreaNotDrawn ? { code: 'area_not_drawn', message: '' }
  : { code: refusalCode(error) ?? (error instanceof ApiRequestError && error.status === 404 ? 'not_found' : null), message: errMsg(error) }
/** The end of a Run is written a moment after its last words. */
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = window.setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { window.clearTimeout(timer); reject(signal.reason) }, { once: true })
})
const SETTLING_READS = 8, SETTLING_MS = 750, UNFOLLOWED_MS = 3000

/**
 * The questions of this panel about the open version, and what would be sent next. They live here and nowhere else: a finished
 * answer is taken off the server as soon as it is here, and is gone with the reader unless the person saves it.
 */
export function useReaderQuestions({ version, spaceId, surface, onRefused }: {
  version: string | null; spaceId: string | null; surface: PdfSurface | null; onRefused: () => void
}) {
  const { locale } = useAppTranslation(), inSession = useMountedSession()
  const [subject, setSubject] = useState<QuestionSubject | null>(null)
  const [responder, setResponder] = useState<ReaderQuestionPreview['responder']>()
  const [preview, setPreview] = useState<QuestionPreview | null>(null), [loading, setLoading] = useState(false), [refused, setRefused] = useState<QuestionTrouble | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [asked, setAsked] = useState<AskedQuestion[]>([])
  const following = useRef<AbortController | null>(null), busy = useRef(false), saves = useRef(new Map<string, string>())
  const latest = useRef({ onRefused, surface }); latest.current = { onRefused, surface }

  // Everything here is about one version; another one starts with nothing.
  useEffect(() => {
    const controller = following.current = new AbortController()
    return () => { controller.abort(); busy.current = false; saves.current.clear(); setSubject(null); setPreview(null); setRefused(null); setAsked([]) }
  }, [version, spaceId])

  useEffect(() => {
    if (!subject || !version || !spaceId) return
    const controller = new AbortController(), { signal } = controller, { anchor } = subject
    setLoading(true); setRefused(null)
    void (async () => {
      const result = await readerQuestionsApi.preview({ version_id: version, kind: anchor ? 'explain' : 'summarise', anchor, language: locale === 'zh-CN' ? 'zh' : 'en', ...(responder ? { responder } : {}) }, { spaceId, signal })
      const part = anchor?.parts[0], image = result.image === 'sent' && part ? await latest.current.surface!.areaImage({ page_index: part.page_index, rect: part.rects[0]! }, READER_QUESTION_LIMITS.image_bytes, signal).catch(() => { throw new AreaNotDrawn() }) : null
      if (!signal.aborted) setPreview({ result, image })
    })().catch(error => {
      if (signal.aborted) return
      setPreview(null); setRefused(troubleOf(error))
      if (isReaderAccessError(error)) latest.current.onRefused()
    }).finally(() => { if (!signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [subject, responder, version, spaceId, locale, attempt])

  const about = (next: QuestionSubject | null) => { setPreview(null); setRefused(null); setLoading(next !== null); setSubject(next) }
  const change = (key: string, to: Partial<AskedQuestion>) => setAsked(all => all.map(each => each.key === key ? { ...each, ...to } : each))

  /** The newest that fit, in their order, as text without the marks of their pages. */
  const history = useMemo(() => {
    const kept: { question: string; answer: string }[] = []
    let room: number = READER_QUESTION_LIMITS.history_characters
    for (const each of [...asked].reverse()) {
      if (each.status !== 'answered' || kept.length === READER_QUESTION_LIMITS.history) continue
      const question = each.words ?? each.kind, answer = withCitations(each.text, [], () => '')
      if ((room -= question.length + answer.length) < 0) break
      kept.unshift({ question, answer })
    }
    return kept
  }, [asked])

  /** Takes the question off the server. A job does the same later, for whoever goes away before. */
  const forget = async (id: string, signal: AbortSignal) => {
    for (let read = 0; read < SETTLING_READS; read++) {
      try { await readerQuestionsApi.forget(id, { spaceId: spaceId! }); return } catch (error) { if (refusalCode(error) !== 'reader_question_working') return }
      await pause(SETTLING_MS, signal).catch(() => {})
      if (signal.aborted) return
    }
  }

  const working = asked.some(each => each.status === 'sending' || each.status === 'working')
  /** `onSent` is told once the question is with the server. */
  const ask = async (kind: ReaderQuestionKind, words: string | null, onSent: () => void) => {
    const signal = following.current?.signal, result = preview?.result
    // A ref: two presses inside one render send one question.
    if (busy.current || loading || !signal || signal.aborted || !subject || !version || !spaceId || !result?.responder) return
    busy.current = true
    const key = crypto.randomUUID(), answers = { spaceId: result.answer_space_id, signal }, pages = result.pages.map(page => page.page_index)
    setAsked(all => [...all, { key, ...subject, kind, words, pages, status: 'sending', text: '', trouble: null, id: null, answerSpaceId: result.answer_space_id }])
    let image: string | null = null, id: string | null = null, handedOver = false
    const session = sessionEpoch()
    try {
      if (preview!.image) image = (await conversationInputApi.uploadImage(new File([preview!.image], 'area.png', { type: 'image/png' }), undefined, answers)).media_id
      signal.throwIfAborted()
      handedOver = true
      const { runtime_profile_id, model } = result.responder
      const sent = await readerQuestionsApi.ask({
        version_id: version, kind, anchor: subject.anchor, history, language: locale === 'zh-CN' ? 'zh' : 'en', ...(words ? { question: words } : {}), responder: { runtime_profile_id, model }, ...(image ? { image_id: image } : {}),
      }, key, { spaceId, signal })
      id = sent.question_id
      change(key, { status: 'working', id })
      onSent()
      await followTurn(id, { ...answers, onTurn: turn => {
        const text = turn.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n\n')
        if (text) change(key, { text })
      } }).catch((error: unknown) => { if (signal.aborted) throw error })
      let answer = await readerQuestionsApi.answer(id, { spaceId, signal })
      // Soon after the live text has ended; without that, for as long as it takes.
      for (let read = 1; answer.status === 'working'; read++) { await pause(read < SETTLING_READS ? SETTLING_MS : UNFOLLOWED_MS, signal); answer = await readerQuestionsApi.answer(id, { spaceId, signal }) }
      if (answer.status === 'answered' && answer.text) change(key, { status: 'answered', text: answer.text })
      else change(key, { status: 'failed', trouble: { code: answer.status === 'forgotten' ? 'answer_gone' : answer.error_code, message: '' } })
      void forget(id, signal)
    } catch (error) {
      // Also when the panel is gone by now: a picture that no question took would stay behind. One that a question may have taken is left alone.
      if (image && !id && !(handedOver && commandOutcomeUnknown(error)) && session === sessionEpoch()) void conversationInputApi.deletePendingImage(image, { spaceId: result.answer_space_id }).catch(() => {})
      if (signal.aborted || !inSession()) return
      const trouble = troubleOf(error)
      change(key, { status: 'failed', trouble: id && trouble.code === 'not_found' ? { code: 'answer_gone', message: '' } : trouble })
      if (isReaderAccessError(error)) latest.current.onRefused()
    } finally { if (!signal.aborted) busy.current = false }
  }

  const stop = async () => {
    const running = asked.find(each => each.status === 'working')
    if (!running?.id) return
    await runsApi.requestStop(running.id, { spaceId: running.answerSpaceId })
    change(running.key, { stopped: true })
  }

  /** Writes the answer where the person wants it. `cite` names a page in it. */
  const save = async (question: AskedQuestion, as: 'annotation' | 'note', { cite, title }: { cite: (pageIndex: number) => string; title: string }): Promise<SavedAnswer> => {
    const text = withCitations(question.text, question.pages, cite).trim(), of = version!, options = { spaceId: spaceId! }
    // The same words at the same place under the same key, so that an answer that got lost on the way is not saved twice.
    const slot = JSON.stringify([question.key, as, text]), key = saves.current.get(slot) ?? crypto.randomUUID()
    saves.current.set(slot, key)
    try {
      const saved = await readerQuestionsApi.save(as === 'annotation' ? { question_id: question.id!, as, text, anchor: question.anchor! }
        : { question_id: question.id!, as, text, question: title, pages: citedPages(question.text, question.pages).slice(0, 50) }, key, options)
      return as === 'annotation' ? { annotation: await readerFilesApi.annotation(of, saved.annotation_id!, options), note: null } : { annotation: null, note: saved.note! }
    } catch (error) { if (!commandOutcomeUnknown(error)) saves.current.delete(slot); throw error }
  }

  return {
    subject, about, preview, loading, refused, asked, history, working,
    choose: setResponder, again: () => setAttempt(count => count + 1),
    ask, stop, save, edit: (key: string, text: string) => change(key, { text }), clear: () => { if (!working) setAsked([]) },
  }
}
export type ReaderQuestions = ReturnType<typeof useReaderQuestions>
