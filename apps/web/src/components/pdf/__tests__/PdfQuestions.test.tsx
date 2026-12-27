import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PdfAnchor, ReaderQuestionPreviewResult } from '@rainver/protocol'
import { ApiRequestError } from '../../../api/transport'
import type { PdfSurface } from '../pdfSurface'

const api = vi.hoisted(() => ({ preview: vi.fn(), ask: vi.fn(), answer: vi.fn(), forget: vi.fn(), save: vi.fn() }))
const { followTurn, requestStop, annotation, ...input } = vi.hoisted(() => ({ uploadImage: vi.fn(), deletePendingImage: vi.fn(), followTurn: vi.fn(), requestStop: vi.fn(), annotation: vi.fn() }))
vi.mock('../../../api/client', () => ({ readerQuestionsApi: api, conversationInputApi: input, followTurn, runsApi: { requestStop }, readerFilesApi: { annotation } }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

import { citedPages, withCitations } from '../questions/answerText'
import { PdfQuestionPanel } from '../questions/PdfQuestionPanel'
import { useReaderQuestions, type QuestionSubject } from '../questions/useReaderQuestions'

const TEXT = { format: 'pdf_anchor', schema_version: 1, target: 'text', parts: [{ page_index: 4, page_label: null, rects: [[72, 600, 200, 612]] }], quote: { exact: 'Chosen words', prefix: '', suffix: '' } } as unknown as PdfAnchor
const AREA = { ...TEXT, target: 'area', quote: null } as unknown as PdfAnchor
const responders = [{ runtime_profile_id: 'p1', name: 'OpenCode', takes_images: true, models: [{ id: 'fast', name: 'Fast One' }] }]
const shownFor = (over: Partial<ReaderQuestionPreviewResult> = {}): ReaderQuestionPreviewResult => ({
  title: 'A paper', pages: [{ page_index: 4, label: '5' }], passage: 'Chosen words', before: 'Before it. ', after: ' After it.', characters: 0, image: 'none',
  responder: { runtime_profile_id: 'p1', name: 'OpenCode', model: 'fast', model_name: 'Fast One', takes_images: true }, responders, answer_space_id: 'space-own', ...over,
})
const refusal = (status: number, code: string) => new ApiRequestError(`refused: ${code}`, status, code)
const answered = (text: string) => ({ question_id: 'q1', status: 'answered', text, citations: [], error_code: null })
const deferred = <T,>() => { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((done, failed) => { resolve = done; reject = failed }); return { promise, resolve, reject } }

const onRefused = vi.fn(), onSaved = vi.fn(), onGoTo = vi.fn(), areaImage = vi.fn(async () => new Blob(['picture'], { type: 'image/png' }))
let panel: ReturnType<typeof useReaderQuestions>
function Host({ version = 'v1' }: { version?: string }) {
  panel = useReaderQuestions({ version, spaceId: 'space-1', surface: { areaImage } as unknown as PdfSurface, onRefused })
  return <PdfQuestionPanel questions={panel} pageName={index => String(index + 1)} onGoTo={onGoTo} onArea={() => {}} onSaved={onSaved} onAnnotations={() => {}} overlay={false} onClose={() => {}} />
}
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const about = async (subject: QuestionSubject) => { await act(async () => panel.about(subject)); await wait() }
const press = async (name: string) => { fireEvent.click(screen.getByRole('button', { name })); await wait() }
const send = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Send' })

beforeEach(() => {
  vi.useFakeTimers(); window.localStorage.setItem('rainver:locale', 'en')
  URL.createObjectURL = vi.fn(() => 'blob:picture'); URL.revokeObjectURL = vi.fn()
  for (const each of [...Object.values(api), ...Object.values(input), followTurn, requestStop, annotation, onRefused, onSaved, onGoTo]) each.mockReset()
  areaImage.mockClear()
  api.preview.mockResolvedValue(shownFor()); api.ask.mockResolvedValue({ question_id: 'q1', version_id: 'v1', answer_space_id: 'space-own' }); api.forget.mockResolvedValue({})
  api.answer.mockResolvedValue(answered('It holds [[p:5]].')); followTurn.mockResolvedValue({}); input.uploadImage.mockResolvedValue({ media_id: 'm1' }); input.deletePendingImage.mockResolvedValue(null)
})
afterEach(() => { vi.useRealTimers() })

describe('what is sent', () => {
  it('is shown first and sent only by the button, to the one who is named', async () => {
    render(<Host />)
    // Nothing is read before the person says what about.
    expect(api.preview).not.toHaveBeenCalled()
    await about({ about: 'text', anchor: TEXT })
    const sent = screen.getByRole('group', { name: 'What is sent' })
    for (const words of ['A paper', 'Chosen words', 'no annotations, notes or comments']) expect(sent.textContent).toContain(words)
    fireEvent.click(screen.getByRole('button', { name: 'The text around it' }))
    expect(sent.textContent).toContain('Before it. Chosen words After it.')
    expect(api.ask).not.toHaveBeenCalled()
    await press('Summarise'); await press('Send')
    expect(api.ask.mock.calls[0]![0]).toEqual({ version_id: 'v1', kind: 'summarise', anchor: TEXT, history: [], language: 'en', responder: { runtime_profile_id: 'p1', model: 'fast' } })
    expect(api.ask.mock.calls[0]![2]).toMatchObject({ spaceId: 'space-1' })
  })

  it('is one question for two presses, and none without the words of a free one', async () => {
    render(<Host />); await about({ about: 'text', anchor: TEXT })
    await press('Ask a question')
    expect(send().disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Your question' }), { target: { value: ' Why? ' } })
    act(() => { send().click(); send().click() }); await wait()
    expect(api.ask).toHaveBeenCalledOnce()
    expect(api.ask.mock.calls[0]![0]).toMatchObject({ kind: 'ask', question: 'Why?' })
  })

  it('says how many earlier questions go along, and sends those', async () => {
    render(<Host />); await about({ about: 'text', anchor: TEXT })
    await press('Send')
    expect(screen.getByText('Your last question here and its answer')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Your question' }), { target: { value: 'Why?' } })
    await press('Send')
    expect(api.ask.mock.calls[1]![0].history).toEqual([{ question: 'explain', answer: 'It holds.' }])
    await press('Clear these questions')
    expect(screen.queryByText(/Your last/)).toBeNull()
  })

  it('has the picture of an area only for a model that takes one, and tells when it does not', async () => {
    api.preview.mockResolvedValue(shownFor({ image: 'sent', passage: 'some words' }))
    render(<Host />); await about({ about: 'area', anchor: AREA })
    expect(areaImage.mock.calls).toEqual([[{ page_index: 4, rect: [72, 600, 200, 612] }, 4 * 1024 * 1024, expect.any(AbortSignal)]])
    expect(screen.getByRole('img', { name: 'The picture of the area' })).toBeTruthy()
    expect(input.uploadImage).not.toHaveBeenCalled()
    await press('Send')
    expect(input.uploadImage.mock.calls[0]![2]).toMatchObject({ spaceId: 'space-own' })
    expect(api.ask.mock.calls[0]![0].image_id).toBe('m1')

    api.preview.mockResolvedValue(shownFor({ image: 'not_taken', passage: 'some words' }))
    await about({ about: 'area', anchor: AREA })
    expect(screen.getByText(/Fast One takes no pictures, so only the words in the area are sent/)).toBeTruthy()
    await press('Explain'); await press('Send')
    expect(input.uploadImage).toHaveBeenCalledOnce()
    expect(api.ask.mock.calls[1]![0]).not.toHaveProperty('image_id')
  })

  it('shows the earlier questions that go along', async () => {
    render(<Host />); await about({ about: 'text', anchor: TEXT })
    await press('Send')
    await press('Your last question here and its answer')
    expect(screen.getByRole('group', { name: 'What is sent' }).textContent).toContain('It holds.')
  })

  it('takes a picture back when the person leaves before the question went, and not when a question may have it', async () => {
    api.preview.mockResolvedValue(shownFor({ image: 'sent' }))
    const handed = deferred<object>(); input.uploadImage.mockReturnValue(handed.promise)
    const { rerender } = render(<Host />); await about({ about: 'area', anchor: AREA }); await press('Send')
    rerender(<Host version="v2" />); await act(async () => handed.resolve({ media_id: 'm1' })); await wait()
    expect(api.ask).not.toHaveBeenCalled()
    expect(input.deletePendingImage).toHaveBeenCalledWith('m1', { spaceId: 'space-own' })
    input.deletePendingImage.mockClear(); input.uploadImage.mockResolvedValue({ media_id: 'm2' }); api.ask.mockRejectedValue(new TypeError('Failed to fetch'))
    await about({ about: 'area', anchor: AREA }); await press('Send')
    expect(input.deletePendingImage).not.toHaveBeenCalled()
  })

  it('is nothing when the picture cannot be made, and lets the drawing go with the subject', async () => {
    api.preview.mockResolvedValue(shownFor({ image: 'sent' })); areaImage.mockRejectedValueOnce(new Error('The area could not be drawn'))
    render(<Host />); await about({ about: 'area', anchor: AREA })
    expect(screen.getByRole('alert').textContent).toContain('The picture of the area could not be made.')
    expect(send().disabled).toBe(true)
    await press('Choose something else'); await about({ about: 'area', anchor: AREA })
    const { signal } = { signal: (areaImage.mock.calls.at(-1) as unknown[])[2] as AbortSignal }
    expect(signal.aborted).toBe(false)
    await press('Choose something else')
    expect(signal.aborted).toBe(true)
  })

  it('takes a picture back that was handed in for a question that is refused', async () => {
    api.preview.mockResolvedValue(shownFor({ image: 'sent' })); api.ask.mockRejectedValue(refusal(409, 'reader_model_withheld'))
    render(<Host />); await about({ about: 'area', anchor: AREA }); await press('Send')
    expect(input.deletePendingImage).toHaveBeenCalledWith('m1', { spaceId: 'space-own' })
    expect(screen.getByRole('alert').textContent).toContain('do not let its content go to a model')
  })
})

describe('a refusal', () => {
  it.each([
    ['reader_model_withheld', 409, 'The settings of this Space do not let its content go to a model.'], ['reader_quote_unproven', 422, 'could not be found in the PDF at this place'],
    ['reader_no_text', 422, 'There is no text here that can be read.'], ['reader_document_too_long', 422, 'up to 300 pages and 200,000 characters'],
  ])('%s is told in plain words, and nothing can be sent', async (code, status, words) => {
    api.preview.mockRejectedValue(refusal(status, code))
    render(<Host />); await about({ about: 'text', anchor: TEXT })
    expect(screen.getByRole('alert').textContent).toContain(words)
    expect(send().disabled).toBe(true)
    api.preview.mockResolvedValue(shownFor()); await press('Try again')
    expect(screen.queryByRole('alert')).toBeNull(); expect(send().disabled).toBe(false)
  })

  it('says when nobody can answer, or when an area has neither words nor a picture', async () => {
    api.preview.mockResolvedValue(shownFor({ responder: null, responders: [] }))
    render(<Host />); await about({ about: 'text', anchor: TEXT })
    expect(screen.getByRole('alert').textContent).toContain('no model that can answer')
    api.preview.mockResolvedValue(shownFor({ image: 'not_taken', passage: '' })); await about({ about: 'area', anchor: AREA })
    expect(screen.getByRole('alert').textContent).toContain('no text here'); expect(send().disabled).toBe(true)
  })

  it.each(['not_found', undefined])('of the file itself is told to the reader, with a code or without (%s)', async code => {
    api.preview.mockRejectedValue(new ApiRequestError('refused', 404, code))
    render(<Host />); await about({ about: 'document', anchor: null })
    expect(onRefused).toHaveBeenCalledOnce()
    expect(screen.getByRole('alert').textContent).toContain('You can no longer read this file here.')
  })
})

describe('an answer', () => {
  const asked = async () => { const view = render(<Host />); await about({ about: 'text', anchor: TEXT }); await press('Send'); return view }

  it('arrives as it is written, leads to its pages, and is forgotten on the server once it is here', async () => {
    const run = deferred<object>(); let tell!: (turn: object) => void
    followTurn.mockImplementation((_id, { onTurn }) => { tell = onTurn; return run.promise })
    api.forget.mockRejectedValueOnce(refusal(409, 'reader_question_working'))
    await asked()
    expect(followTurn.mock.calls[0]).toMatchObject(['q1', { spaceId: 'space-own' }])
    act(() => tell({ parts: [{ type: 'text', text: 'It ho' }] }))
    expect(screen.getByText('It ho')).toBeTruthy()
    expect(api.forget).not.toHaveBeenCalled(); expect(send().disabled).toBe(true)
    await act(async () => run.resolve({})); await wait(2000)
    expect(api.forget).toHaveBeenCalledTimes(2)
    expect(screen.getByText('AI-generated')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Go to page 5' }))
    expect(onGoTo.mock.calls[0]![1]).toBe(4)
    // Nothing is saved by itself.
    expect(api.save).not.toHaveBeenCalled()
  })

  it('is text of a model: it loads nothing, jumps only to pages that were sent, and asks before an outside link is followed', async () => {
    api.answer.mockResolvedValue(answered('![a chart](/api/v1/files/x.png) ![far](https://evil.example/p.png) ![local](/home/me/x.png) [sent](/pdf-citation/4) [unsent](/pdf-citation/8) [odd](/pdf-citation/4x) [zeros](/pdf-citation/04) [report](/home/me/report.pdf) [out](https://evil.example/page) [near](notes/other.md) [served](/api/v1/files/x.pdf) [asset](/assets/x.js) [place](/projects/abc) [top](#) [other host](//evil.example/x)'))
    const opened = vi.fn(); vi.stubGlobal('open', opened)
    try {
      const { container } = await asked(), answer = within(container.querySelector('article')!)
      expect(container.querySelector('article img, article a')).toBeNull()
      for (const words of ['a chart', 'far', 'local', 'unsent', 'odd', 'zeros', 'report', 'near', 'served', 'asset', 'place', 'top', 'other host']) expect(container.querySelector('article')!.textContent).toContain(words)
      expect(answer.getAllByRole('button', { name: /^Go to page/ }).map(each => each.textContent)).toEqual(['sent'])
      // Nothing else can be pressed but the link that asks first.
      expect(answer.queryAllByRole('button', { name: /^(unsent|odd|zeros|report|near|served|asset|place|top|other host)$/ })).toEqual([])
      expect(answer.queryAllByRole('link')).toEqual([])
      fireEvent.click(answer.getByRole('button', { name: 'out' })); await wait()
      expect(opened).not.toHaveBeenCalled()
      expect(document.querySelector('[data-streamdown="link-safety-modal"]')).not.toBeNull()
    } finally { vi.unstubAllGlobals() }
  })

  it('keeps a bracket at its end once it is finished', async () => {
    api.answer.mockResolvedValue(answered('The interval is [0, 1) and not ['))
    const { container } = await asked()
    expect(container.querySelector('article')!.textContent).toContain('and not [')
  })

  it('is told when it is there, and says when it is gone', async () => {
    await asked()
    expect(screen.getAllByRole('status').some(each => each.textContent === 'Your Assistant has answered.')).toBe(true)
    api.answer.mockResolvedValue({ ...answered(''), status: 'forgotten', text: null })
    await press('Explain'); await press('Send')
    expect(screen.getByRole('alert').textContent).toContain('This answer is no longer there.')
  })

  it('is saved once for two presses inside one moment', async () => {
    const save = deferred<object>(); api.save.mockReturnValue(save.promise)
    await asked()
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Add to note' })
    act(() => { button.click(); button.click() }); await wait()
    expect(api.save).toHaveBeenCalledOnce()
    await act(async () => save.resolve({ question_id: 'q1', version_id: 'v1', annotation_id: null, note: { id: 'n1', space_id: 'space-own' } })); await wait()
    expect(onSaved).toHaveBeenCalledOnce()
  })

  it('is saved as the person let it stand, on the place it was asked about', async () => {
    api.save.mockResolvedValue({ question_id: 'q1', version_id: 'v1', annotation_id: 'a1', note: null }); annotation.mockResolvedValue({ id: 'a1' })
    await asked()
    await press('Edit'); fireEvent.change(screen.getByRole('textbox', { name: 'Answer' }), { target: { value: 'Mostly [[p:5]]' } }); await press('Done')
    await press('Save as annotation')
    expect(api.save.mock.calls[0]![0]).toEqual({ question_id: 'q1', as: 'annotation', text: 'Mostly (p. 5)', anchor: TEXT })
    expect(onSaved).toHaveBeenCalledWith({ annotation: { id: 'a1' }, note: null })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Saved as annotation' }).disabled).toBe(true)
  })

  it('goes to the note with its question and pages, under the same key when the first answer to that got lost', async () => {
    api.save.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ question_id: 'q1', version_id: 'v1', annotation_id: null, note: { id: 'n1', space_id: 'space-own' } })
    await asked(); await press('Add to note'); await press('Add to note')
    expect(api.save.mock.calls[0]![0]).toEqual({ question_id: 'q1', as: 'note', text: 'It holds (p. 5).', question: 'Explain: “Chosen words”', pages: [4] })
    expect(api.save.mock.calls[1]![1]).toBe(api.save.mock.calls[0]![1])
    expect(onSaved).toHaveBeenCalledWith({ annotation: null, note: { id: 'n1', space_id: 'space-own' } })
  })

  it('about the whole PDF can only go to the note', async () => {
    render(<Host />); await about({ about: 'document', anchor: null }); await press('Send')
    expect(screen.queryByRole('button', { name: 'Save as annotation' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Add to note' })).toBeTruthy()
  })

  it('that failed or was stopped says so, and is taken off the server too', async () => {
    api.answer.mockResolvedValue({ ...answered(''), status: 'failed', text: null, error_code: 'reader_model_withheld' })
    await asked()
    expect(screen.getByRole('alert').textContent).toContain('do not let its content go to a model')
    expect(api.forget).toHaveBeenCalledOnce()
    const run = deferred<object>(); followTurn.mockReturnValue(run.promise); requestStop.mockResolvedValue({})
    await press('Explain'); await press('Send'); await press('Stop')
    expect(requestStop).toHaveBeenCalledWith('q1', { spaceId: 'space-own' })
    await act(async () => run.resolve({})); await wait()
    expect(screen.getByText('Stopped. Nothing of it was kept.')).toBeTruthy()
  })

  it('is waited for even where its live text cannot be followed', async () => {
    followTurn.mockRejectedValue(refusal(404, 'not_found')); api.answer.mockResolvedValue({ ...answered(''), status: 'working', text: null })
    await asked(); await wait(120_000)
    expect(screen.getByText('Your Assistant is answering…')).toBeTruthy()
    api.answer.mockResolvedValue(answered('At last.')); await wait(3000)
    expect(screen.getByText('At last.')).toBeTruthy()
  })

  it('goes with the version it was about, and one still on its way is let go', async () => {
    const run = deferred<object>(); let signal!: AbortSignal
    followTurn.mockImplementation((_id, options) => { signal = options.signal; return run.promise })
    const { rerender } = await asked()
    rerender(<Host version="v2" />); await wait()
    expect(signal.aborted).toBe(true)
    expect(screen.queryByRole('article')).toBeNull()
    expect(screen.getByText('What do you want to ask about?')).toBeTruthy()
  })
})

describe('the keyboard', () => {
  it('comes to the panel as it opens, and stays in it when a button that had it goes', async () => {
    render(<Host />); await wait()
    const own = screen.getByRole('complementary', { name: 'Questions about this PDF' })
    expect(document.activeElement).toBe(own)
    await about({ about: 'text', anchor: TEXT })
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Selected text' }))
    screen.getByRole('button', { name: 'Choose something else' }).focus(); await press('Choose something else')
    expect(document.activeElement).toBe(own)
  })
})

describe('the pages an answer cites', () => {
  it('are those that were sent, and half a mark is not shown', () => {
    const name = (page: number) => `<${page + 1}>`
    expect(withCitations('One [[p:1]], two [[p:9]] and [[p:3]]. Then [[p:', [0, 2], name, true)).toBe('One <1>, two and <3>. Then ')
    expect(withCitations('A [link](x) and [', [0], name, true)).toBe('A [link](x) and ')
    expect(withCitations('A [link](x) and [', [0], name)).toBe('A [link](x) and [')
    expect(citedPages('[[p:3]] [[p:1]] [[p:3]] [[p:9]]', [0, 2])).toEqual([2, 0])
  })
})
