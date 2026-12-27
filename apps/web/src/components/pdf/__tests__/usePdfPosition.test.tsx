import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { POSITION_DWELL_MS, POSITION_IDLE_MS } from '../../reader/useReaderPosition'
import type { PdfPlace, PdfSurface } from '../pdfSurface'

const files = vi.hoisted(() => ({ position: vi.fn(), savePosition: vi.fn() }))
vi.mock('../../../api/client', () => ({ readerFilesApi: files }))

import { usePdfPosition } from '../usePdfPosition'

const at = (page_index: number, y = 792): PdfPlace => ({ page_index, x: 0, y, progress: 0.1 })
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

/** The open pages, as pdf.js tells of them: nothing while they are hidden, and a jump that gets there tells it before it is over. */
function openPages(hidden = false) {
  const listeners = new Set<(place: PdfPlace) => void>()
  let last: PdfPlace | null = null, waiting: (() => void) | null = null
  const report = (place: PdfPlace) => { last = place; for (const listener of [...listeners]) listener(place) }
  const pages = {
    hidden, slow: false,
    surface: {
      pageCount: 200, place: () => last, onPlace: (listener: (place: PdfPlace) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      goTo: vi.fn(async ({ page_index, y }: { page_index: number; y?: number }) => {
        if (pages.slow) await new Promise<void>(resolve => { waiting = resolve })
        if (pages.hidden) return false
        report(at(page_index, y)); return true
      }),
    } as unknown as PdfSurface,
    /** pdf.js reports where the pages stand, moved by nobody. */
    reports: (page: number, y?: number) => act(async () => report(at(page, y))),
    arrives: () => act(async () => { pages.slow = false; waiting?.() }),
  }
  return pages
}
type Pages = ReturnType<typeof openPages>
type Props = { version: string | null; spaceId: string; linked: number | 'annotation' | false | undefined; surface: PdfSurface | null }

const box = document.createElement('div'), area = { current: box }
const start = (pages: Pages, over: Partial<Props> = {}) => {
  let props: Props = { version: 'v1', spaceId: 'one', linked: false, surface: pages.surface, ...over }
  const view = renderHook((now: Props) => usePdfPosition({ ...now, area, onRefused: () => {} }), { initialProps: props })
  return {
    pages, view,
    now: (over: Partial<Props>) => act(async () => { props = { ...props, ...over }; view.rerender(props) }),
    /** The person moves the pages, and pdf.js tells it. */
    moves: async (page: number, y?: number) => { box.dispatchEvent(new Event('wheel')); await pages.reports(page, y) },
    presses: () => { box.dispatchEvent(new Event('pointerdown')) },
  }
}
type Open = ReturnType<typeof start>

const SAVED = at(9, 400), LONG = POSITION_DWELL_MS * 2
beforeEach(() => {
  vi.useFakeTimers()
  files.position.mockReset().mockResolvedValue({ position: { current: SAVED }, earlier: null })
  files.savePosition.mockReset().mockResolvedValue(true)
})
afterEach(() => { vi.useRealTimers() })
const saved = () => files.savePosition.mock.calls.map(([version, { current }, { spaceId }]) => `${version} ${spaceId} ${current.page_index}`)

/** Every way in which the pages come to stand somewhere, and the only places that may be saved of it. The list is that of the hook. */
it.each<[string, { hidden?: boolean; props?: Partial<Props>; reported?: number }, (open: Open) => Promise<void>, string[]]>([
  ['opens without a link, and pdf.js tells page 1 before it settles', {}, async ({ pages }) => { await pages.reports(0); await wait(LONG); await pages.reports(0, 700) }, []],
  ['opens without a link and without a saved place', {}, async ({ pages }) => { files.position.mockResolvedValue({ position: null, earlier: null }); await wait(); await pages.reports(0); await wait(LONG) }, []],
  ['opens at a linked page where pdf.js already stands', { props: { linked: 4 }, reported: 4 }, async () => { await wait(LONG) }, ['v1 one 4']],
  ['opens at a linked page of which pdf.js has told nothing yet', { props: { linked: 4 } }, async () => { await wait(LONG) }, ['v1 one 4']],
  ['opens at a linked page, but pdf.js tells page 1 before it settles', { props: { linked: 4 }, reported: 0 }, async ({ pages }) => { expect(pages.surface.goTo).toHaveBeenCalledWith({ page_index: 4 }) }, ['v1 one 4']],
  ['opens at a linked page, and is told page 1 while the jump is on its way', { props: { linked: 4 } }, async ({ pages }) => { await pages.reports(0); await wait(LONG) }, ['v1 one 4']],
  ['arrives at a linked page, and pdf.js tells page 1 after it', { props: { linked: 4 } }, async ({ pages }) => { await pages.reports(0) }, ['v1 one 4']],
  ['opens hidden at a linked page, and page 1 comes into view', { hidden: true, props: { linked: 4 } }, async ({ pages }) => { await wait(LONG); pages.hidden = false; await pages.reports(0); await wait(LONG) }, []],
  ['opens hidden at a linked page, and that page comes into view', { hidden: true, props: { linked: 4 } }, async ({ pages }) => { await wait(LONG); expect(saved()).toEqual([]); pages.hidden = false; await pages.reports(4) }, ['v1 one 4']],
  ['opens at a linked page beyond the end', { props: { linked: 900 } }, async ({ pages }) => { await pages.reports(199) }, ['v1 one 199']],
  ['waits for a linked annotation', { props: { linked: 'annotation' } }, async ({ pages }) => { await pages.reports(0); await wait(LONG); await pages.reports(4) }, []],
  ['gets to a linked annotation', { props: { linked: 'annotation' } }, async ({ pages, view }) => { await pages.reports(0); act(() => view.result.current.visit({ page_index: 4 })) }, ['v1 one 4']],
  ['brings back the saved place', {}, async ({ pages }) => { expect(pages.surface.goTo).toHaveBeenCalledWith(SAVED); await pages.reports(9, 398) }, []],
  ['opens hidden, and page 1 comes into view instead of the saved place', { hidden: true }, async ({ pages }) => { pages.hidden = false; await pages.reports(0) }, []],
  ['jumps in the panel and arrives', {}, async ({ view }) => { act(() => view.result.current.go({ page_index: 30 })) }, ['v1 one 30']],
  ['jumps in the panel before the saved place is known', { props: { linked: undefined } }, async ({ now, pages, view }) => { act(() => view.result.current.go({ page_index: 30 })); await now({ linked: false }); expect(pages.surface.goTo).not.toHaveBeenCalledWith(SAVED) }, ['v1 one 30']],
  ['jumps in the panel and does not arrive', {}, async ({ pages, view }) => { pages.hidden = true; act(() => view.result.current.go({ page_index: 30 })); await wait(LONG); pages.hidden = false; await pages.reports(0) }, []],
  ['moves the pages, then a jump does not arrive', {}, async ({ moves, pages, view }) => { await moves(11); await wait(LONG); pages.hidden = true; act(() => view.result.current.go({ page_index: 30 })); pages.hidden = false; await pages.reports(0) }, ['v1 one 11']],
  ['interrupts a jump, and stays where the pages opened', {}, async ({ pages, presses, view }) => { await pages.reports(0); pages.slow = true; act(() => view.result.current.go({ page_index: 30 })); presses(); await pages.reports(0) }, []],
  ['interrupts a jump, and moves elsewhere', {}, async ({ pages, moves, view }) => { await pages.reports(0); pages.slow = true; act(() => view.result.current.go({ page_index: 30 })); await moves(2) }, ['v1 one 2']],
  ['moves the pages', {}, async ({ moves }) => { await moves(11) }, ['v1 one 11']],
  ['only presses in the pages, which are laid out again', {}, async ({ pages, presses }) => { presses(); await pages.reports(9, 400) }, []],
  ['presses in the pages before pdf.js told anything', { hidden: true }, async ({ pages, presses }) => { presses(); pages.hidden = false; await pages.reports(0) }, []],
  ['opens another version in the same pages', {}, async ({ moves, now, pages }) => { await moves(11); await now({ version: 'v2' }); await pages.reports(0); await wait(LONG) }, ['v1 one 11']],
  ['goes to another Space', {}, async ({ moves, now, pages }) => { await moves(11); await now({ spaceId: 'two' }); await pages.reports(0); await wait(LONG) }, ['v1 one 11']],
  ['goes to another Space with a linked page, before the place there is known', { props: { linked: 4 } }, async ({ now, pages }) => {
    await wait(LONG); files.position.mockReturnValue(new Promise(() => {})); await pages.reports(0); await now({ spaceId: 'two' }) }, ['v1 one 4', 'v1 two 4']],
  ['follows a link to another page of the open document', { props: { linked: 4 } }, async ({ now }) => { await wait(LONG); await now({ linked: 7 }) }, ['v1 one 4', 'v1 one 7']],
  ['follows a link to a page from the annotation that an earlier link named', { props: { linked: 'annotation' } }, async ({ now, pages, view }) => { await pages.reports(0); act(() => view.result.current.visit({ page_index: 4 })); await wait(LONG); await now({ linked: 7 }) }, ['v1 one 4', 'v1 one 7']],
  ['is an upload that nobody moved, of a version that they know', { props: { version: null } }, async ({ now, pages }) => { await pages.reports(0); await now({ version: 'v1' }); await wait(); expect(pages.surface.goTo).toHaveBeenCalledWith(SAVED) }, []],
  ['is an upload in which they moved', { props: { version: null } }, async ({ moves, now, pages }) => { await pages.reports(0); await moves(5); await now({ version: 'v1' }); await wait(); await pages.reports(0) }, ['v1 one 5']],
  ['closes where nobody moved', { hidden: true }, async ({ pages, view }) => { pages.hidden = false; await pages.reports(0); view.unmount() }, []],
  ['closes at a link that was not reached', { hidden: true, props: { linked: 4 } }, async ({ pages, view }) => { pages.hidden = false; await pages.reports(0); view.unmount() }, []],
  ['closes right after they moved', {}, async ({ moves, view }) => { await moves(11); view.unmount() }, ['v1 one 11']],
])('saves only what was reached when a person %s', async (_name, { hidden, props, reported }, does, places) => {
  const pages = openPages(hidden)
  if (reported !== undefined) await pages.reports(reported)
  const open = start(pages, props)
  if (props?.linked !== 'annotation' && !hidden) await wait()
  await does(open); await wait(LONG)
  expect([...new Set(saved())]).toEqual(places)
  open.view.unmount()
  expect([...new Set(saved())], 'after it is closed').toEqual(places)
})

it('saves a linked page only once they stayed there, and another place as soon as it rests', async () => {
  const { moves } = start(openPages(), { linked: 4 }); await wait(POSITION_DWELL_MS - 100)
  expect(saved()).toEqual([])
  await wait(200); await moves(11); await wait(POSITION_IDLE_MS)
  expect(saved()).toEqual(['v1 one 4', 'v1 one 11'])
})
