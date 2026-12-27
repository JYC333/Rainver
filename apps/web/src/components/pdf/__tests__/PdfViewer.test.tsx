import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { FileSource } from '../../../api/fileContent'
import { clearSessionResidue } from '../../../lib/sessionResidue'
import { PdfViewer } from '../PdfViewer'
import type { PdfSurface } from '../pdfSurface'

// pdf.js needs a real browser (pdf-viewer.browser.mjs, pdf-surface.browser.mjs). Here a stand-in for it tells what the
// viewer does to it, and in which order.
const said: string[] = []
const engine = vi.hoisted(() => ({ transport: null as null | { requestDataRange(begin: number, end: number): void }, buses: [] as { emit(name: string, event?: object): void }[] }))
vi.mock('../pdfEngine', () => {
  class EventBus {
    private heard = new Map<string, ((event: object) => void)[]>()
    constructor() { engine.buses.push(this) }
    on(name: string, listener: (event: object) => void, options?: { signal?: AbortSignal }) {
      this.heard.set(name, [...this.heard.get(name) ?? [], listener])
      options?.signal?.addEventListener('abort', () => this.heard.set(name, this.heard.get(name)!.filter(other => other !== listener)))
    }
    dispatch() {}
    emit(name: string, event: object = {}) { for (const listener of this.heard.get(name) ?? []) listener(event) }
  }
  class Viewer {
    currentScaleValue = 'auto'; currentPageNumber = 1; pagesCount = 3; currentScale = 1
    setDocument(pdf: object | null) { said.push(pdf ? 'draws' : 'stops drawing') }
    cleanup() {}
    getPageView() { return undefined }
    scrollPageIntoView = (to: { pageNumber: number }) => { said.push(`shows page ${to.pageNumber}`) }
  }
  class Transport { onDataRange() {} requestDataRange(_begin: number, _end: number) {} constructor() { engine.transport = this } }
  const pdf = { numPages: 3, getOutline: async () => null, getPageLabels: async () => ['i', 'ii', '1'],
    getPage: async () => ({ view: [0, 0, 612, 792], rotate: 90, userUnit: 2, getTextContent: async () => ({ items: [{ str: 'words' }] }) }) }
  return { loadPdfEngine: async () => ({
    assets: '/', viewer: { EventBus, PDFViewer: Viewer, LinkTarget: {}, PDFFindController: class {}, PDFLinkService: class { setViewer() {} setDocument() {} } },
    pdfjs: { PDFDataRangeTransport: Transport, TouchManager: class {}, AnnotationMode: {}, AnnotationEditorType: {}, PasswordResponses: {},
      getDocument: () => ({ promise: Promise.resolve(pdf), destroy: async () => { said.push('ends the file') } }) },
  }) }
})

const refusal = (status: number) => Object.assign(new Error('refused'), { status })
let answer: FileSource['readRange']
const source: FileSource = { byteLength: async () => 100, readRange: (...part) => answer(...part) }
let surfaces: (PdfSurface | null)[]
const onSurface = (surface: PdfSurface | null) => { said.push(surface ? 'surface' : 'no surface'); surfaces.push(surface) }
const view = (documentKey = 'one') => <PdfViewer documentKey={documentKey} label="Paper" source={source} onSurface={onSurface} />
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
async function opened() {
  const shown = render(view())
  await settle(); await act(async () => engine.buses.at(-1)!.emit('pagesinit')); await settle()
  return shown
}
const ending = ['no surface', 'stops drawing', 'ends the file']

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  said.length = 0; surfaces = []; engine.buses.length = 0
  answer = async (start, end) => new Uint8Array(end - start)
})

it('gives a host the document when its pages are there, and tells it first when it ends', async () => {
  const { unmount } = await opened()
  expect(said).toEqual(['draws', 'surface'])
  const surface = surfaces[0]!
  expect(surface.pageCount).toBe(3)
  expect(await surface.pageBox(0)).toEqual({ view: [0, 0, 612, 792], rotate: 90, user_unit: 2 })
  expect([surface.pageLabel(1), surface.pageLabel(9)]).toEqual(['ii', null])
  unmount()
  expect(said).toEqual(['draws', 'surface', ...ending])
})

it('ends a surface with its document: later calls do nothing, and the last place stays', async () => {
  const { rerender } = await opened()
  const old = surfaces[0]!, heard = vi.fn()
  old.onPlace(heard)
  await act(async () => engine.buses[0]!.emit('updateviewarea', { location: { pageNumber: 2, left: 10, top: 700 } }))
  expect(heard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ page_index: 1, x: 10, y: 700 }))
  said.length = 0
  rerender(view('two'))
  expect(said).toEqual(ending)
  await settle()
  engine.buses[0]!.emit('updateviewarea', { location: { pageNumber: 3, left: 0, top: 0 } })
  old.goTo({ page_index: 0, x: 1, y: 1 }); old.openFind(); old.toggleOutline()
  await settle()
  expect(heard).toHaveBeenCalledOnce()
  expect(old.place()).toMatchObject({ page_index: 1, x: 10, y: 700 })
  expect(said.filter(step => step.startsWith('shows'))).toEqual([])
  expect(screen.queryByRole('search')).not.toBeInTheDocument()
  await act(async () => engine.buses[1]!.emit('pagesinit'))
  expect(surfaces).toHaveLength(3)
  expect(surfaces[2]).not.toBe(old)
})

it.each([['access is lost', 404, 'You cannot open this PDF'], ['the file changed', 412, 'This PDF has a newer version']])('ends the surface when %s, before it says so', async (_name, status, message) => {
  await opened()
  said.length = 0
  answer = async () => { throw refusal(status) }
  await act(async () => engine.transport!.requestDataRange(0, 10))
  await settle()
  expect(said).toEqual(ending)
  expect(screen.getByRole('alert')).toHaveTextContent(message)
})

it('ends the surface with the session', async () => {
  await opened()
  said.length = 0
  await act(async () => clearSessionResidue())
  expect(said.slice(0, 3)).toEqual(ending)
})

it('keeps the surface while a part cannot be read, and while it is asked for again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    await opened()
    said.length = 0
    answer = async () => { throw refusal(503) }
    await act(async () => { engine.transport!.requestDataRange(0, 10); await vi.advanceTimersByTimeAsync(5_000) })
    const again = screen.getByRole('button', { name: 'Load again' })
    answer = async (start, end) => new Uint8Array(end - start)
    await act(async () => fireEvent.click(again))
    expect(screen.queryByRole('button', { name: 'Load again' })).not.toBeInTheDocument()
    expect(said).toEqual([])
    expect(surfaces).toHaveLength(1)
  } finally { vi.useRealTimers() }
})

it('goes on with another source under the same key', async () => {
  const { rerender } = await opened()
  const committed = vi.fn(answer)
  rerender(<PdfViewer documentKey="one" label="Paper" source={{ ...source, readRange: committed }} onSurface={onSurface} />)
  await act(async () => engine.transport!.requestDataRange(5, 10))
  expect(committed).toHaveBeenCalledExactlyOnceWith(5, 10, expect.anything())
  expect(said).toEqual(['draws', 'surface'])
})
