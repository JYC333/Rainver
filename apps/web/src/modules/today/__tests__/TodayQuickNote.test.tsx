import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'
import { captureApi } from '../../../api/capture'
import { localWeek } from '../../../lib/useLocalDay'
import { TodayQuickNote } from '../TodayQuickNote'

const { context } = vi.hoisted(() => ({
  context: { userId: 'writer', activeSpaceId: 'team-a', personalSpaceId: 'personal' },
}))
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => context }))
vi.mock('../../plugins/useEffectivePlugins', () => ({
  useEffectivePlugins: () => ({ isEnabled: () => true, isVisible: () => true }),
}))
vi.mock('../../../api/capture', () => ({ captureApi: { create: vi.fn() } }))

beforeEach(() => {
  context.userId = 'writer'
  context.activeSpaceId = 'team-a'
  vi.mocked(captureApi.create).mockReset()
})

it('fences a pending save to its originating Space draft and writes only to the Personal inbox', async () => {
  type Receipt = Awaited<ReturnType<typeof captureApi.create>>
  let finish!: (value: Receipt) => void
  vi.mocked(captureApi.create).mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const page = () => <MemoryRouter><TodayQuickNote /></MemoryRouter>
  const view = render(page())
  const note = () => screen.getByRole('textbox', { name: 'Quick note' })
  fireEvent.change(note(), { target: { value: 'Draft A' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save privately' }))
  expect(captureApi.create).toHaveBeenCalledWith(
    { text: 'Draft A', destination: 'personal_inbox' }, expect.any(String), 'personal',
  )
  expect(screen.getByRole('link', { name: 'Open Diary' }).getAttribute('href')).toBe('/plugins/diary/journal')

  context.activeSpaceId = 'team-b'
  view.rerender(page())
  expect((note() as HTMLTextAreaElement).value).toBe('')
  fireEvent.change(note(), { target: { value: 'Draft B' } })
  await act(async () => finish({ space_id: 'personal', activity_id: 'capture-1' } as Receipt))
  expect((note() as HTMLTextAreaElement).value).toBe('Draft B')
  expect(screen.queryByRole('link', { name: 'Open saved note' })).toBeNull()

  context.activeSpaceId = 'team-a'
  view.rerender(page())
  expect((note() as HTMLTextAreaElement).value).toBe('')
  expect(screen.getByRole('link', { name: 'Open saved note' }).getAttribute('href')).toBe('/spaces/personal/activity/capture-1')
  context.userId = 'new-account'
  view.rerender(page())
  expect(screen.queryByRole('link', { name: 'Open saved note' })).toBeNull()
})

it('uses local Monday boundaries across a month change', () => {
  const { start, end, key } = localWeek('2026-12-01')
  expect(key).toBe('2026-11-30')
  expect([start.getDay(), start.getHours(), end.getDay(), end.getHours()]).toEqual([1, 0, 1, 0])
  expect(end.getDate()).toBe(7)
})


it('continues editing the same unsaved draft after local midnight', () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date(2026, 11, 6, 23, 59, 59, 500))
    render(<MemoryRouter><TodayQuickNote /></MemoryRouter>)
    const note = screen.getByRole<HTMLInputElement>('textbox', { name: 'Quick note' })
    fireEvent.change(note, { target: { value: 'Sunday draft' } })
    act(() => vi.advanceTimersByTime(1_000))
    expect(note.value).toBe('Sunday draft')
    fireEvent.change(note, { target: { value: 'Sunday draft, continued Monday' } })
    expect(note.value).toBe('Sunday draft, continued Monday')
  } finally {
    vi.useRealTimers()
  }
})

it('recovers a save that fails after midnight and retries with the original key', async () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date(2026, 11, 6, 23, 59, 59, 500))
    let fail!: (reason: Error) => void
    const create = vi.mocked(captureApi.create)
    create.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    create.mockResolvedValueOnce({ space_id: 'personal', activity_id: 'capture-2' } as Awaited<ReturnType<typeof captureApi.create>>)
    render(<MemoryRouter><TodayQuickNote /></MemoryRouter>)
    const note = screen.getByRole<HTMLInputElement>('textbox', { name: 'Quick note' })
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save privately' })
    fireEvent.change(note, { target: { value: 'Keep this draft' } })
    fireEvent.click(save)
    act(() => vi.advanceTimersByTime(1_000))
    expect(save.disabled).toBe(true)
    expect(note.value).toBe('Keep this draft')
    await act(async () => fail(new Error('Connection lost')))
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(save.disabled).toBe(false)
    await act(async () => fireEvent.click(save))
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0])
    expect(note.value).toBe('')
    expect(screen.getByRole('link', { name: 'Open saved note' })).toBeTruthy()
  } finally {
    vi.useRealTimers()
  }
})
