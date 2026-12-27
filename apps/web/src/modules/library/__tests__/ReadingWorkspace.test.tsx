import { ApiRequestError } from '../../../api/transport'
import { toast } from 'sonner'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReadingItem, ReadingPage } from '@rainver/protocol'
import ReadingWorkspace, { ReadingPreview } from '../ReadingWorkspace'
import { readingNotesApi } from '../../../api/readingNotes'
import type { ReactNode } from 'react'
import { allSpacesApi, readingMethodsApi,sourceGoalsApi,informationDigestsApi,sourcesApi } from '../../../api/client'
import { useReading } from '../useReading'
import { ProjectReadingPreference } from '../ReadingPreferences'
import { readingReturnFor, saveReadingReturn } from '../readingSequence'
import { readingReturnTo } from '../readingLinks'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))

// Empty guidance has its own source/collection integration coverage.
vi.mock('../../../api/readingNotes', () => ({ readingNotesApi: { search: vi.fn().mockResolvedValue({ annotations: [], notes: [{ id: 'n1', title: 'My thoughts', updated_at: '2026-12-25T00:00:00Z', open_path: '/knowledge/notes/n1' }], more_notes: false, next_cursor: null }), searchableTexts: vi.fn() } }))
vi.mock('../ReadingStart', () => ({ ReadingStart: () => <p>No pending recommendations</p> }))
// The personal briefing panel has its own component and browser coverage.
vi.mock('../briefing/PersonalBriefingPanel', () => ({ PersonalBriefingPanel: ({ spaceId }: { spaceId: string }) => <section data-testid="personal-briefing">{spaceId}</section> }))
let space: string | null = 'space-a'
let userId: string | undefined
let spaces = [{ id: 'space-a', name: 'Space A', type: 'personal', role: 'owner' }]
vi.mock('../../../contexts/SpaceContext', () => ({ useSpace: () => ({ activeSpaceId: space, preferredSpaceId: space, userId, spaces }), SpaceScope: ({ spaceId, children }: { spaceId: string; children: ReactNode }) => <div data-testid={`scope-${spaceId}`}>{children}</div> }))
vi.mock('../../../core/spaceNav', async () => {
  const { Link, useNavigate } = await import('react-router-dom')
  return { SpaceLink: Link, useSpaceNavigate: useNavigate }
})
vi.mock('../../../api/client', () => ({ allSpacesApi: { reading: vi.fn() }, sourcesApi: { removeItem: vi.fn() }, readingMethodsApi:{entry:vi.fn().mockResolvedValue({can_manage:true,project_id:null})},sourceGoalsApi:{feedback:vi.fn().mockResolvedValue({applied:true}),list:vi.fn().mockResolvedValue({goals:[]})},informationDigestsApi: { reading: vi.fn(), readingState: vi.fn(), readingPreference: vi.fn(), setReadingPreference: vi.fn() }, projectsApi: { get: vi.fn().mockResolvedValue({ id: 'project-a', name: 'Project A', current_user_can_write: true }), list: vi.fn().mockResolvedValue({ items: [{ id: 'project-a', name: 'Project A' }] }) }, projectMonitoringApi: { state: vi.fn().mockResolvedValue({ active: null, latest_run: null }) } }))
const item: ReadingItem = { key: 'server-group', source_item_id: 'article', source_item_ids: ['article','copy'], title: 'A retained recommendation', summary: 'Frozen summary', source_uri: null, occurred_at: '2026-01-01T00:00:00Z', access_level: 'full', reader_origin: 'project', read_status: 'unread', dismissed: false, available_at: '2026-01-02T00:00:00Z', contributions: [{ delivery_id: 'first', source_item_id:'article',kind:'project_initial',project_id:'project-a',project_name:'Project A',digest_id:null,digest_date:null,timezone:null,available_at:'2026-01-02T00:00:00Z',position:0,section:null,summary:null,rationale:'Original initial reason' }, { delivery_id:'daily',source_item_id:'copy',kind:'personal_digest',project_id:null,project_name:null,digest_id:'edition',digest_date:'2026-01-03',timezone:'Asia/Shanghai',available_at:'2026-01-04T00:00:00Z',position:0,section:'interest',summary:null,rationale:'Original daily reason' }], material_links:[], topics:[] }
const page = (items: ReadingItem[] = [item], next_cursor: string | null = null): ReadingPage => ({ items, total: items.length, next_cursor })
function deferred<T>() { let resolve!: (v:T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((r, j) => { resolve = r; reject = j }); return { promise, resolve, reject } }
function QueryLocation() { return <output data-testid="query">{useLocation().search}</output> }
const ui = (projectId?: string) => <MemoryRouter><ReadingWorkspace projectId={projectId} /><QueryLocation /></MemoryRouter>
beforeEach(() => { vi.clearAllMocks(); window.sessionStorage.clear(); window.localStorage.clear(); space = 'space-a'; spaces = [{ id: 'space-a', name: 'Space A', type: 'personal', role: 'owner' }]; userId='reader-user'; vi.mocked(informationDigestsApi.reading).mockResolvedValue(page()); vi.mocked(informationDigestsApi.readingState).mockResolvedValue({updated:2}); vi.mocked(informationDigestsApi.readingPreference).mockResolvedValue({show_in_my_reading:false}) })
describe('unified reading presentation', () => {
  it('offers the personal briefing above personal Reading only, not in a Project\'s Reading', async () => {
    const personal = render(ui())
    expect(await screen.findByTestId('personal-briefing')).toHaveTextContent('space-a')
    personal.unmount()
    render(ui('project-1'))
    await screen.findByRole('link', { name: item.title })
    expect(screen.queryByTestId('personal-briefing')).not.toBeInTheDocument()
  })

  it('renders server grouping, all original reasons and distinct initial/edition times, with Reader origin', async () => {
    render(ui())
    const link = await screen.findByRole('link', { name: item.title })
    expect(link).toHaveAttribute('href', expect.stringContaining('from=project'))
    expect(screen.getByText('Original initial reason')).not.toBeVisible()
    fireEvent.click(screen.getByText('Why this is here'))
    expect(screen.getByText('Original initial reason')).toBeVisible()
    expect(screen.getByText('Original daily reason')).toBeInTheDocument()
    expect(screen.getByRole('link', {name:/Edition:.*Asia\/Shanghai/})).toHaveAttribute('href','/library/digests?date=2026-01-03')
    expect(informationDigestsApi.reading).toHaveBeenCalledWith('space-a',expect.objectContaining({view:'pending'}),undefined,expect.objectContaining({signal:expect.any(AbortSignal)}))
  })
  it('re-reads server pending after completion and restores from the read view without client filtering', async () => {
    vi.mocked(informationDigestsApi.reading).mockResolvedValueOnce(page()).mockResolvedValueOnce(page([])).mockResolvedValueOnce(page([{...item,read_status:'read'}])).mockResolvedValueOnce(page([]))
    render(ui())
    fireEvent.click(await screen.findByRole('button',{name:'Mark read'}))
    await screen.findByText('No pending recommendations')
    expect(informationDigestsApi.readingState).toHaveBeenCalledWith('space-a','article',{read_status:'read'},undefined)
    fireEvent.click(screen.getByRole('button',{name:'Read'}))
    fireEvent.click(await screen.findByRole('button',{name:'Restore unread'}))
    await screen.findByText('No completed reading yet')
    expect(informationDigestsApi.readingState).toHaveBeenLastCalledWith('space-a','article',{read_status:'unread'},undefined)
  })
  it('retries a transient next-page failure without dropping the loaded reading list', async () => {
    vi.mocked(informationDigestsApi.reading)
      .mockResolvedValueOnce(page([item], 'opaque-server-cursor'))
      .mockRejectedValueOnce(new TypeError('Network unavailable'))
      .mockResolvedValueOnce(page([{ ...item, key: 'second', source_item_id: 'second', title: 'Second page item' }]))
    render(ui())

    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    await screen.findByRole('alert')
    expect(screen.getByText(item.title)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText('Second page item')).toBeVisible()
    expect(screen.getByText(item.title)).toBeVisible()
    expect(informationDigestsApi.reading).toHaveBeenLastCalledWith(
      'space-a', expect.objectContaining({ cursor: 'opaque-server-cursor' }), undefined, expect.anything(),
    )
  })

  it('retries the full Reader return window before restoring focus', async () => {
    const items = Array.from({ length: 60 }, (_, index) => ({
      ...item, key: `return-${index}`, source_item_id: `item-${index}`, title: `Return item ${index}`,
    }))
    const returnTo = '/library/reading'
    saveReadingReturn({ userId: 'reader-user', spaceId: 'space-a', returnTo, key: 'return-44', loaded: 60 })
    const restored = deferred<ReadingPage>()
    vi.mocked(informationDigestsApi.reading)
      .mockResolvedValueOnce(page(items.slice(0, 30), 'after-first'))
      .mockRejectedValueOnce(new TypeError('Network unavailable'))
      .mockReturnValueOnce(restored.promise)
    render(ui())

    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(informationDigestsApi.reading).toHaveBeenLastCalledWith(
      'space-a', expect.objectContaining({ limit: 60, cursor: undefined }), undefined, expect.anything(),
    )
    expect(readingReturnFor('reader-user', 'space-a', returnTo)).not.toBeNull()
    await act(async () => restored.resolve(page(items)))
    const link = await screen.findByRole('link', { name: 'Return item 44' })
    expect(link.closest('[data-reading-row]')).toHaveFocus()
    expect(readingReturnFor('reader-user', 'space-a', returnTo)).toBeNull()
  })

  it('preserves a failed Reader return while visiting another filter', async () => {
    const target = { ...item, key: 'return-target', title: 'Original return target' }
    const returnTo = '/library/reading'
    saveReadingReturn({ userId: 'reader-user', spaceId: 'space-a', returnTo, key: target.key, loaded: 60 })
    const first = page([item], 'after-first')
    vi.mocked(informationDigestsApi.reading)
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new TypeError('Network unavailable'))
      .mockResolvedValueOnce(page([{ ...target, title: 'Completed filter result', read_status: 'read' }]))
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(page([target]))
    render(ui())

    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Read' }))
    const completed = await screen.findByText('Completed filter result')
    expect(completed.closest('[data-reading-row]')).not.toHaveFocus()
    expect(readingReturnFor('reader-user', 'space-a', returnTo)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'To read' }))
    const restored = await screen.findByRole('link', { name: target.title })
    expect(restored.closest('[data-reading-row]')).toHaveFocus()
    expect(readingReturnFor('reader-user', 'space-a', returnTo)).toBeNull()
  })

  it('does not restore a failed Reader return after its record expires', async () => {
    const clock = vi.spyOn(Date, 'now')
    const at = Date.now()
    try {
      clock.mockReturnValue(at)
      const returnTo = '/library/reading'
      saveReadingReturn({ userId: 'reader-user', spaceId: 'space-a', returnTo, key: item.key, loaded: 60 })
      const first = page([item], 'after-first')
      vi.mocked(informationDigestsApi.reading)
        .mockResolvedValueOnce(first)
        .mockRejectedValueOnce(new TypeError('Network unavailable'))
        .mockResolvedValueOnce(page([{ ...item, title: 'Completed filter result', read_status: 'read' }]))
        .mockResolvedValueOnce(first)
      render(ui())

      await screen.findByRole('alert')
      fireEvent.click(screen.getByRole('button', { name: 'Read' }))
      await screen.findByText('Completed filter result')
      clock.mockReturnValue(at + 31 * 60_000)
      fireEvent.click(screen.getByRole('button', { name: 'To read' }))

      const link = await screen.findByRole('link', { name: item.title })
      expect(link.closest('[data-reading-row]')).not.toHaveFocus()
      expect(informationDigestsApi.reading).toHaveBeenCalledTimes(4)
      expect(informationDigestsApi.reading).toHaveBeenLastCalledWith(
        'space-a', expect.objectContaining({ limit: 30 }), undefined, expect.anything(),
      )
    } finally {
      clock.mockRestore()
    }
  })

  it('retries only the first page when the return expires while showing a load error', async () => {
    const at = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at)
    try {
      saveReadingReturn({ userId: 'reader-user', spaceId: 'space-a', returnTo: '/library/reading', key: item.key, loaded: 60 })
      const first = page([item], 'after-first')
      vi.mocked(informationDigestsApi.reading)
        .mockResolvedValueOnce(first)
        .mockRejectedValueOnce(new TypeError('Network unavailable'))
        .mockResolvedValueOnce(first)
      render(ui())
      await screen.findByRole('alert')
      clock.mockReturnValue(at + 31 * 60_000)
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      const link = await screen.findByRole('link', { name: item.title })
      expect(link.closest('[data-reading-row]')).not.toHaveFocus()
      expect(informationDigestsApi.reading).toHaveBeenCalledTimes(3)
      expect(informationDigestsApi.reading).toHaveBeenLastCalledWith(
        'space-a', expect.objectContaining({ limit: 30 }), undefined, expect.anything(),
      )
    } finally {
      clock.mockRestore()
    }
  })

  it('clears old content after a stale cursor and retries from the first page', async () => {
    vi.mocked(informationDigestsApi.reading).mockResolvedValueOnce(page([item],'opaque-server-cursor')).mockRejectedValueOnce({status:409,message:'changed'}).mockResolvedValueOnce(page())
    render(ui())
    fireEvent.click(await screen.findByRole('button',{name:'Load more'}))
    await screen.findByRole('alert')
    expect(screen.queryByText(item.title)).not.toBeInTheDocument()
    expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a',expect.objectContaining({cursor:'opaque-server-cursor'}),undefined,expect.objectContaining({signal:expect.any(AbortSignal)}))
    fireEvent.click(screen.getByRole('button',{name:'Try again'}))
    await screen.findByText(item.title)
    expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a',expect.objectContaining({cursor:undefined}),undefined,expect.objectContaining({signal:expect.any(AbortSignal)}))
  })
  it('does not show previous Space content or use its cursor while a late page resolves', async () => {
    const late=deferred<ReadingPage>(), next=deferred<ReadingPage>()
    vi.mocked(informationDigestsApi.reading).mockResolvedValueOnce(page([item],'cursor-a')).mockReturnValueOnce(late.promise).mockReturnValueOnce(next.promise)
    const view=render(ui())
    fireEvent.click(await screen.findByRole('button',{name:'Load more'}))
    space='space-b'; view.rerender(ui())
    expect(screen.queryByText(item.title)).not.toBeInTheDocument()
    await act(async()=>late.resolve(page([{...item,title:'Leaked late A'}])))
    expect(screen.queryByText('Leaked late A')).not.toBeInTheDocument()
    await act(async()=>next.resolve(page([{...item,title:'Space B item'}])))
    await screen.findByText('Space B item')
    expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-b',expect.objectContaining({cursor:undefined}),undefined,expect.objectContaining({signal:expect.any(AbortSignal)}))
  })
  it('hides content on permission failure and separates it from empty recommendations', async () => {
    vi.mocked(informationDigestsApi.reading).mockRejectedValueOnce({status:403,message:'revoked'})
    render(ui('project-a'))
    expect(await screen.findByText('Reading is not available to you')).toBeInTheDocument()
    expect(screen.queryByText('No pending recommendations')).not.toBeInTheDocument()
  })
  it('changes only the authenticated preference, shows server value and refreshes personal reading', async () => {
    vi.mocked(informationDigestsApi.setReadingPreference).mockResolvedValue({show_in_my_reading:true})
    render(ui())
    await screen.findByText(item.title)
    fireEvent.click(screen.getByRole('button',{name:'Reading settings'}))
    expect(screen.getAllByText('Off by default. This changes only your reading list, never the team’s collection direction, schedule or budget.')).toHaveLength(1)
    const checkbox=await screen.findByRole('checkbox')
    await waitFor(()=>expect(checkbox).toBeEnabled())
    expect(checkbox).not.toBeChecked()
    fireEvent.click(checkbox)
    await waitFor(()=>expect(checkbox).toBeChecked())
    expect(informationDigestsApi.setReadingPreference).toHaveBeenCalledWith('space-a','project-a',true)
    await waitFor(()=>expect(informationDigestsApi.reading).toHaveBeenCalledTimes(2))
  })
  it('does not claim a failed preference was saved', async () => {
    vi.mocked(informationDigestsApi.setReadingPreference).mockRejectedValue(new Error('Could not save'))
    render(<MemoryRouter><ProjectReadingPreference spaceId="space-a" projectId="project-a" /></MemoryRouter>)
    const checkbox=screen.getByRole('checkbox'); await waitFor(()=>expect(checkbox).toBeEnabled()); fireEvent.click(checkbox)
    await screen.findByRole('alert'); expect(checkbox).not.toBeChecked()
  })
  it('previews the pending items of every Space on Home, each opening in its own', async () => {
    vi.mocked(allSpacesApi.reading).mockResolvedValueOnce({ ...page(), items: [{ ...item, space_id: 'space-b' }], spaces: [] })
    render(<MemoryRouter><ReadingPreview /></MemoryRouter>)
    expect(await screen.findByRole('link', { name: item.title })).toHaveAttribute('href', '/spaces/space-b/library/items/article?from=project&returnTo=%2Flibrary%2Freading&all=1')
    expect(allSpacesApi.reading).toHaveBeenCalledWith(expect.objectContaining({view:'pending',limit:3}),expect.objectContaining({signal:expect.any(AbortSignal)}))
    expect(informationDigestsApi.reading).not.toHaveBeenCalled()
  })
})

it('does not let an old search response or its cursor replace the new search', async () => {
  const late=deferred<ReadingPage>()
  vi.mocked(informationDigestsApi.reading).mockResolvedValueOnce(page()).mockReturnValueOnce(late.promise).mockResolvedValueOnce(page([{...item,title:'Current match'}]))
  render(ui())
  await screen.findByText(item.title)
  fireEvent.change(screen.getByRole('textbox'),{target:{value:'old'}})
  fireEvent.submit(screen.getByRole('search'))
  await waitFor(()=>expect(informationDigestsApi.reading).toHaveBeenCalledTimes(2))
  fireEvent.change(screen.getByRole('textbox'),{target:{value:'current'}})
  fireEvent.submit(screen.getByRole('search'))
  await screen.findByText('Current match')
  expect(vi.mocked(informationDigestsApi.reading).mock.calls[1][3]?.signal?.aborted).toBe(true)
  await act(async()=>late.resolve(page([{...item,title:'Old match'}],'stale-cursor')))
  expect(screen.queryByText('Old match')).not.toBeInTheDocument()
  expect(screen.queryByRole('button',{name:'Load more'})).not.toBeInTheDocument()
})
it('clears cached content and exposes a failed state change with retry', async () => {
  vi.mocked(informationDigestsApi.readingState).mockRejectedValueOnce(new Error('State write failed'))
  render(ui())
  fireEvent.click(await screen.findByRole('button',{name:'Mark read'}))
  await screen.findByText('State write failed')
  expect(screen.queryByText(item.title)).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:'Try again'}))
  await screen.findByText(item.title)
})
it('keeps summary-only titles outside the Reader links', async () => {
  vi.mocked(informationDigestsApi.reading).mockResolvedValueOnce(page([{...item,access_level:'summary'}]))
  render(ui())
  await screen.findByText('Summary access only')
  expect(screen.queryByRole('link',{name:item.title})).not.toBeInTheDocument()
  expect(screen.queryByRole('link',{name:'Open Reader'})).not.toBeInTheDocument()
})

it('keeps the URL and visible results stable during continuous input, then searches only the submitted query', async () => {
  render(ui())
  await screen.findByText(item.title)
  for (const value of ['m','machine','machine learning']) fireEvent.change(screen.getByRole('textbox'),{target:{value}})
  expect(informationDigestsApi.reading).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('query')).toHaveTextContent('')
  expect(screen.getByText(item.title)).toBeInTheDocument()
  fireEvent.submit(screen.getByRole('search'))
  await waitFor(()=>expect(informationDigestsApi.reading).toHaveBeenCalledTimes(2))
  expect(screen.getByTestId('query')).toHaveTextContent('?q=machine+learning')
  expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a',expect.objectContaining({q:'machine learning'}),undefined,expect.objectContaining({signal:expect.any(AbortSignal)}))
})
it('does not link a summary-only Home preview into Reader', async () => {
  vi.mocked(allSpacesApi.reading).mockResolvedValueOnce({...page(),items:[{...item,access_level:'summary',space_id:'space-a'}],spaces:[]})
  render(<MemoryRouter><ReadingPreview /></MemoryRouter>)
  await screen.findByText(item.title)
  expect(screen.queryByRole('link',{name:item.title})).not.toBeInTheDocument()
  expect(screen.getByRole('link',{name:'Open reading'})).toHaveAttribute('href','/library/reading')
})

it.each([
  [{read_status:'read'} as const,'Mark read'],
  [{dismissed:true} as const,'Set aside'],
  [{read_status:'unread'} as const,'Restore unread'],
])('retains a loaded multi-page window after %j and continues with the new server cursor',async(body,label)=>{
  const items=Array.from({length:90},(_,i)=>({...item,key:`key-${i}`,source_item_id:`id-${i}`,title:`Window item ${i}`,read_status:label==='Restore unread'?'read' as const:'unread' as const}))
  const refresh=deferred<ReadingPage>()
  vi.mocked(informationDigestsApi.reading).mockResolvedValueOnce(page(items.slice(0,30),'old-first')).mockResolvedValueOnce(page(items.slice(30,60),'old-second')).mockReturnValueOnce(refresh.promise).mockResolvedValueOnce(page(items.slice(61),'fresh-end'))
  render(ui())
  fireEvent.click(await screen.findByRole('button',{name:'Load more'}))
  await screen.findByText('Window item 59')
  fireEvent.click(screen.getAllByRole('button',{name:label})[40])
  await waitFor(()=>expect(informationDigestsApi.readingState).toHaveBeenCalledWith('space-a','id-40',body,undefined))
  expect(screen.getByText('Window item 59')).toBeInTheDocument()
  expect(screen.getAllByRole('button',{name:label})[0]).toBeDisabled()
  expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a',expect.objectContaining({limit:60,cursor:undefined}),undefined,expect.any(Object))
  // Deliberately return a server-selected replacement window. The browser may
  // neither infer which group changed nor calculate its own count/cursor.
  await act(async()=>refresh.resolve({items:items.filter(i=>i.source_item_id!=='id-40').slice(0,60),total:789,next_cursor:'fresh-after-sixty'}))
  expect(screen.queryByText('Window item 40')).not.toBeInTheDocument()
  expect(screen.getByText('Window item 60')).toBeInTheDocument()
  expect(screen.getByText('789 items')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:'Load more'}))
  await screen.findByText('Window item 89')
  expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a',expect.objectContaining({cursor:'fresh-after-sixty',limit:30}),undefined,expect.any(Object))
})
it('publishes a window over 100 only after every freshly authorized page succeeds',async()=>{
  const items=Array.from({length:150},(_,i)=>({...item,key:`large-${i}`,source_item_id:`id-${i}`,title:`Large item ${i}`}))
  vi.mocked(informationDigestsApi.reading)
    .mockResolvedValueOnce(page(items.slice(0,30),'a')).mockResolvedValueOnce(page(items.slice(30,60),'b'))
    .mockResolvedValueOnce(page(items.slice(60,90),'c')).mockResolvedValueOnce(page(items.slice(90,120),'d'))
    .mockResolvedValueOnce(page(items.slice(0,100),'fresh-100')).mockRejectedValueOnce({status:403,message:'Access revoked during revalidation'})
  render(ui())
  for(let i=0;i<3;i++) {fireEvent.click(await screen.findByRole('button',{name:'Load more'}));await screen.findByText(`Large item ${59+i*30}`)}
  fireEvent.click(screen.getAllByRole('button',{name:'Mark read'})[100])
  await screen.findByRole('alert')
  expect(screen.queryByText('Large item 0')).not.toBeInTheDocument()
  expect(screen.queryByText('Large item 119')).not.toBeInTheDocument()
  expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a',expect.objectContaining({limit:20,cursor:'fresh-100'}),undefined,expect.any(Object))
})

function BackgroundRefresh() {
  const feed = useReading('space-a')
  return <><button onClick={() => void feed.refresh()}>Refresh after save</button>{feed.page?.items.map(row => <p key={row.key}>{row.title}</p>)}{feed.error != null && <p role="alert">Refresh failed</p>}</>
}
it('keeps the current reading mounted during post-save refresh and clears it on access failure', async () => {
  const next = deferred<ReadingPage>()
  vi.mocked(informationDigestsApi.reading).mockResolvedValueOnce(page()).mockReturnValueOnce(next.promise).mockRejectedValueOnce({ status: 403 })
  render(<BackgroundRefresh />)
  const title = await screen.findByText(item.title)
  fireEvent.click(screen.getByRole('button', { name: 'Refresh after save' }))
  expect(screen.getByText(item.title)).toBe(title)
  await act(async () => next.resolve(page()))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh after save' }))
  await screen.findByRole('alert')
  expect(screen.queryByText(item.title)).not.toBeInTheDocument()
})

it('keeps goal management accessible without expanding saved setup cards',async()=>{vi.mocked(sourceGoalsApi.list).mockResolvedValueOnce({goals:[{id:'saved-goal',space_id:space,project_id:null,status:'needs_information',intent_json:{intent:'Follow agent products'},execution:{phase:'failed'}}]} as never);render(ui());await screen.findByRole('link',{name:'Following (0)'});expect(screen.getByRole('link',{name:'Following (0)'})).toHaveAttribute('href','/library/reading/goals');expect(screen.queryByText('Follow agent products')).not.toBeInTheDocument()});
it('M2: Reading card labels Agent submissions without claiming independent verification',async()=>{
 vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([{...item,result_provenance:'agent_provided_unverified'}]));render(ui());await screen.findByText('Agent-provided · Not independently verified');expect(screen.getByRole('link',{name:item.title})).toBeInTheDocument();
});

it('keeps many goals in one toolbar destination with following count',async()=>{
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:Array.from({length:30},(_,n)=>({id:'g'+n,space_id:space,project_id:null,status:n<28?'running':'paused',compatibility_json:n===0?{execution_mode:'manual'}:{},intent_json:{intent:'Long objective '+n},execution:{phase:n===0?'working':n===1?'queued':'plan_ready'}}))} as never);
 render(ui());await screen.findByRole('link',{name:'Following (27)'});expect(screen.getAllByRole('link',{name:'Following (27)'})).toHaveLength(1);expect(screen.queryByText(/Long objective/)).not.toBeInTheDocument();const tools=screen.getByRole('navigation',{name:'Reading views'});expect(within(tools).getByRole('link',{name:'Following (27)'})).toBeInTheDocument();expect(within(tools).getByRole('link',{name:'Source management'})).toBeInTheDocument();
});

const topicGoal=(id:string,intent:string,state:Record<string,unknown>,over:Record<string,unknown>={})=>({id,display:{version_id:'v',title:intent,summary:'Research and product updates'},space_id:space,project_id:null,status:'running',intent_json:{intent},compatibility_json:{},follow_state:{intent:'following',phase:'scheduled',...state},...over})
it('counts confirmed following, including background preparation, but never drafts, paused or manual-save topics',async()=>{
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[topicGoal('a','Preparing topic',{phase:'preparing'},{status:'draft'}),topicGoal('b','Followed topic',{}),topicGoal('c','Paused topic',{intent:'paused',phase:'stopped'},{status:'paused'}),topicGoal('d','Draft topic',{intent:'unconfirmed',phase:'none'},{status:'preview_ready'}),topicGoal('e','Manual topic',{},{compatibility_json:{execution_mode:'manual'}})]} as never)
 render(ui());expect(await screen.findByRole('link',{name:'Following (2)'})).toBeInTheDocument()
})
it('filters Reading by one topic with important updates by default, shows why, and returns from Reader to the same filter',async()=>{
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[topicGoal('topic-a','Robot learning',{}),topicGoal('topic-b','Other topic',{})]} as never)
 const linked={...item,topics:[{goal_id:'topic-a',project_id:null,title:'Robot learning',selection_status:'important' as const,selection_reason:'A new benchmark result',judged_by:'collection_agent' as const,delivery_kind:'new_publication' as const,change_evidence_url:null},{goal_id:'topic-b',project_id:null,title:'Other topic',selection_status:'not_selected' as const,selection_reason:null,judged_by:null,delivery_kind:'baseline' as const,change_evidence_url:null}]}
 vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([linked]))
 render(ui());await screen.findByRole('link',{name:item.title});expect(screen.getByRole('link',{name:'Robot learning'})).toHaveAttribute('href','/library/reading/goals/topic-a');expect(screen.getByRole('link',{name:'Other topic'})).toBeInTheDocument()
 fireEvent.click(screen.getByRole('button',{name:'Topic'}));fireEvent.click(await screen.findByRole('option',{name:'Robot learning'}))
 await waitFor(()=>expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a',expect.objectContaining({view:'pending',topic:'topic-a',topic_selection:'important'}),undefined,expect.anything()))
 expect(screen.getByTestId('query')).toHaveTextContent('?topic=topic-a')
 await waitFor(()=>expect(screen.queryByRole('link',{name:'Other topic'})).not.toBeInTheDocument());expect(screen.getByText('A new benchmark result')).toBeInTheDocument();expect(screen.getByText('New')).toBeInTheDocument()
 expect(screen.getByRole('link',{name:item.title}).getAttribute('href')).toContain('returnTo=%2Flibrary%2Freading%3Ftopic%3Dtopic-a')
 fireEvent.click(screen.getByRole('button',{name:'All collected'}));await waitFor(()=>expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a',expect.objectContaining({topic:'topic-a',topic_selection:'all'}),undefined,expect.anything()))
 expect(screen.getByTestId('query')).toHaveTextContent('?topic=topic-a&topic_selection=all')
 fireEvent.click(screen.getByRole('button',{name:'Read'}));await waitFor(()=>expect(screen.getByRole('link',{name:item.title}).getAttribute('href')).toContain('returnTo=%2Flibrary%2Freading%3Fview%3Dread%26topic%3Dtopic-a%26topic_selection%3Dall'))
})
it('shows a topic-specific empty state instead of first-use guidance',async()=>{
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[topicGoal('topic-a','Robot learning',{})]} as never);vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([]))
 render(<MemoryRouter initialEntries={['/?topic=topic-a']}><ReadingWorkspace/></MemoryRouter>)
 expect(await screen.findByText('No important updates yet. Switch to All collected to see other matching material.')).toBeInTheDocument();expect(screen.queryByText('No pending recommendations')).not.toBeInTheDocument()
})
it('returns from Reader to the submitted search, and the return path passes the bounded check', async () => {
 render(<MemoryRouter initialEntries={['/?view=all&q=%E6%9C%BA%E5%99%A8+%E5%AD%A6%E4%B9%A0+%26+C%2B%2B']}><ReadingWorkspace/></MemoryRouter>)
 const href = (await screen.findByRole('link', { name: item.title })).getAttribute('href')!
 const returnTo = new URL(href, 'https://local.test').searchParams.get('returnTo')!
 expect(new URLSearchParams(returnTo.split('?')[1]).get('q')).toBe('机器 学习 & C++')
 expect(readingReturnTo(returnTo)).toBe(returnTo)
})

describe('Stage 3 list controls', () => {
  const second: ReadingItem = { ...item, key: 'second', source_item_id: 'second', source_item_ids: ['second'], title: 'Second recommendation' }
  it('sorts oldest first as a server query that the Reader returns to', async () => {
    vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([item, second]))
    render(ui())
    await screen.findByRole('link', { name: item.title })
    fireEvent.click(screen.getByRole('button', { name: 'Sort' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Oldest first' }))
    await waitFor(() => expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a', expect.objectContaining({ sort: 'oldest' }), undefined, expect.anything()))
    expect(screen.getByTestId('query')).toHaveTextContent('?sort=oldest')
    const href = (await screen.findByRole('link', { name: item.title })).getAttribute('href') ?? ''
    const returnTo = new URLSearchParams(href.split('?')[1]).get('returnTo')
    expect(returnTo).toBe('/library/reading?sort=oldest')
    expect(readingReturnTo(returnTo)).toBe(returnTo)
  })

  it('moves between rows with the arrow keys and remembers a compact list', async () => {
    vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([item, second]))
    const { unmount } = render(ui())
    await screen.findByRole('link', { name: item.title })
    const [first, next] = screen.getAllByRole('listitem').filter(row => row.hasAttribute('data-reading-row'))
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(next).toHaveFocus()
    fireEvent.keyDown(next, { key: 'Home' })
    expect(first).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
    expect(screen.getByRole('button', { name: 'Compact' })).toHaveAttribute('aria-pressed', 'true')
    unmount()
    render(ui())
    await screen.findByRole('link', { name: item.title })
    expect(screen.getByRole('button', { name: 'Compact' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('comes back to the opened item after the Reader, reloading as many rows as were open', async () => {
    const many = Array.from({ length: 30 }, (_, n) => ({ ...item, key: `row-${n}`, source_item_id: `row-${n}`, source_item_ids: [`row-${n}`], title: `Row ${n}` }))
    const later = { ...item, key: 'row-40', source_item_id: 'row-40', source_item_ids: ['row-40'], title: 'Row 40' }
    saveReadingReturn({ userId: 'reader-user', spaceId: 'space-a', returnTo: '/library/reading', key: 'row-40', loaded: 45 })
    vi.mocked(informationDigestsApi.reading).mockResolvedValueOnce(page(many, 'c1')).mockResolvedValueOnce(page([...many, later], null))
    render(ui())
    await screen.findByRole('link', { name: 'Row 40' })
    expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a', expect.objectContaining({ limit: 45 }), undefined, expect.anything())
    await waitFor(() => expect(screen.getByRole('listitem', { name: 'Row 40' })).toHaveFocus())
  })

  it('focuses the returned item when loading more finds it beyond the restored window', async () => {
    saveReadingReturn({ userId: 'reader-user', spaceId: 'space-a', returnTo: '/library/reading', key: 'later-row', loaded: 1 })
    vi.mocked(informationDigestsApi.reading)
      .mockResolvedValueOnce(page([item], 'next-page'))
      .mockResolvedValueOnce(page([{ ...item, key: 'later-row', title: 'Returned article' }]))
    render(ui())
    expect(await screen.findByText(/Load more to continue looking/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(screen.getByRole('listitem', { name: 'Returned article' })).toHaveFocus())
    expect(screen.queryByText(/Load more to continue looking/)).not.toBeInTheDocument()
    expect(sessionStorage.getItem('rainver:reading-return')).toBeNull()
  })

  it('says so when the opened item is no longer in the list', async () => {
    saveReadingReturn({ userId: 'reader-user', spaceId: 'space-a', returnTo: '/library/reading', key: 'gone', loaded: 1 })
    render(ui())
    expect(await screen.findByText(/no longer in this list/)).toBeInTheDocument()
  })

  it('clears the missing item notice when switching to a different reading filter', async () => {
    const target = { ...item, key: 'returned-row', title: 'Returned article', read_status: 'read' as const }
    saveReadingReturn({ userId: 'reader-user', spaceId: 'space-a', returnTo: '/library/reading', key: target.key, loaded: 1 })
    vi.mocked(informationDigestsApi.reading)
      .mockResolvedValueOnce(page([item], 'next-page'))
      .mockResolvedValueOnce(page([{ ...item, key: 'final-row' }]))
      .mockResolvedValueOnce(page([target]))
    render(ui())
    await screen.findByText(/Load more to continue looking/)
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText(/no longer in this list/)
    fireEvent.click(screen.getByRole('button', { name: 'Read' }))
    expect(await screen.findByRole('listitem', { name: target.title })).not.toHaveFocus()
    expect(screen.queryByText(/no longer in this list/)).not.toBeInTheDocument()
  })

  it('says what the field searches, and when a PDF is found by its text', async () => {
    render(ui())
    expect(await screen.findByRole('textbox', { name: 'Search titles, summaries, sources, text, annotations and notes' })).toHaveAccessibleDescription(/words in their text, and annotations and notes\. A PDF is among them once its text was extracted/)
    expect(readingNotesApi.search).not.toHaveBeenCalled()
  })

  it.each([['one Space', 'space-a', undefined, ['space-a']], ['every Space', null, undefined, ['space-a', 'space-b']], ['a Project', 'space-a', 'project-a', ['space-a']]] as const)('lists annotations and Notes with the words for %s, also when no document has them', async (_name, at, projectId, asked) => {
    space = at as string
    spaces = ['space-a', 'space-b'].map(id => ({ id, name: id, type: 'personal', role: 'owner' }))
    vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([]))
    vi.mocked(allSpacesApi.reading).mockResolvedValue({ items: [], total: 0, next_cursor: null, spaces: [] })
    render(<MemoryRouter initialEntries={['/?q=attention']}><ReadingWorkspace projectId={projectId} /></MemoryRouter>)
    expect((await screen.findAllByRole('link', { name: 'My thoughts' })).map(link => link.getAttribute('href'))).toEqual(asked.map(id => `/spaces/${id}/knowledge/notes/n1`))
    expect(vi.mocked(readingNotesApi.search).mock.calls.map(([q, project, , options]) => [q, project, options.spaceId])).toEqual(asked.map(id => ['attention', projectId ?? null, id]))
    expect(screen.getByRole('button', { name: 'Extract text so it can be searched' })).toBeInTheDocument()
  })
})

describe('Reading item preview', () => {
  it('previews the focused row from authorized list data, while preserving the Reader link', async () => {
    render(ui())
    const row = await screen.findByRole('listitem', { name: item.title })
    fireEvent.focus(row)
    const preview = within(screen.getByRole('complementary', { name: 'Preview' }))
    expect(preview.getByRole('heading', { name: item.title })).toBeInTheDocument()
    expect(preview.getByText('Original initial reason')).toBeInTheDocument()
    expect(preview.getByRole('link', { name: 'Open article' })).toHaveAttribute('href', expect.stringContaining('/library/items/article'))
  })

  it('never offers full-text navigation from a summary-only preview and clears on query changes', async () => {
    vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([{ ...item, access_level: 'summary' }]))
    render(ui())
    fireEvent.focus(await screen.findByRole('listitem', { name: item.title }))
    const preview = within(screen.getByRole('complementary', { name: 'Preview' }))
    expect(preview.queryByRole('link', { name: 'Open article' })).not.toBeInTheDocument()
    expect(preview.getByText('Only the summary is available; full text cannot be opened.')).toBeInTheDocument()
    const nextPage = deferred<ReadingPage>()
    vi.mocked(informationDigestsApi.reading).mockReturnValueOnce(nextPage.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Read' }))
    await waitFor(() => expect(preview.queryByRole('heading', { name: item.title })).not.toBeInTheDocument())
    await act(async () => nextPage.resolve(page([{ ...item, access_level: 'summary', read_status: 'read' }])))
    const row = await screen.findByRole('listitem', { name: item.title })
    expect(row).not.toHaveAttribute('data-preview-selected')
    const currentPreview = within(screen.getByRole('complementary', { name: 'Preview' }))
    expect(currentPreview.queryByRole('heading', { name: item.title })).not.toBeInTheDocument()
    fireEvent.focus(row)
    expect(currentPreview.getByRole('heading', { name: item.title })).toBeInTheDocument()
  })
})


describe('Reading state undo', () => {
  it('keeps Undo available after failure and prevents Sonner from closing it early', async () => {
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: 'Mark read' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0][1] as unknown as { action: { onClick: (event: { preventDefault: () => void }) => Promise<void> } }
    vi.mocked(informationDigestsApi.readingState).mockRejectedValueOnce(new Error('offline'))
    const preventDefault = vi.fn()
    await act(async () => options.action.onClick({ preventDefault }))
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(toast.dismiss).not.toHaveBeenCalled()
    await act(async () => options.action.onClick({ preventDefault }))
    expect(informationDigestsApi.readingState).toHaveBeenCalledTimes(3)
    expect(toast.dismiss).toHaveBeenCalledOnce()
  })

  it('dismisses Undo when the server denies the write', async () => {
    vi.mocked(toast.success).mockReturnValueOnce('denied-undo')
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: 'Mark read' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0][1] as unknown as { action: { onClick: () => Promise<void> } }
    vi.mocked(informationDigestsApi.readingState).mockRejectedValueOnce(new ApiRequestError('Forbidden', 403))
    await act(async () => options.action.onClick())
    expect(toast.dismiss).toHaveBeenCalledWith('denied-undo')
    await act(async () => options.action.onClick())
    expect(informationDigestsApi.readingState).toHaveBeenCalledTimes(2)
  })

  it('an old Undo cannot bypass a currently pending mutation', async () => {
    const other = { ...item, key: 'second', source_item_id: 'second', title: 'Second' }
    vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([item, other]))
    render(ui())
    fireEvent.click((await screen.findAllByRole('button', { name: 'Mark read' }))[0])
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0][1] as unknown as { action: { onClick: () => Promise<void> } }
    const pending = deferred<{ updated: number }>()
    vi.mocked(informationDigestsApi.readingState).mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark read' })[1])
    await act(async () => options.action.onClick())
    expect(informationDigestsApi.readingState).toHaveBeenCalledTimes(2)
    await act(async () => pending.resolve({ updated: 1 }))
    await act(async () => options.action.onClick())
    expect(informationDigestsApi.readingState).toHaveBeenCalledTimes(3)
  })

  it('invalidates older Undo actions after a later update of the same reading field', async () => {
    const read = { ...item, read_status: 'read' as const }
    vi.mocked(informationDigestsApi.reading)
      .mockResolvedValueOnce(page([item]))
      .mockResolvedValueOnce(page([read]))
      .mockResolvedValueOnce(page([item]))
      .mockResolvedValue(page([read]))
    render(ui())
    for (const [index, label] of ['Mark read', 'Restore unread', 'Mark read'].entries()) {
      fireEvent.click(await screen.findByRole('button', { name: label }))
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(index + 1))
    }
    const actions = vi.mocked(toast.success).mock.calls.map(([, options]) =>
      (options as unknown as { action: { onClick: () => Promise<void> } }).action,
    )
    await act(async () => actions[0].onClick())
    expect(informationDigestsApi.readingState).toHaveBeenCalledTimes(3)
    await act(async () => actions[2].onClick())
    expect(informationDigestsApi.readingState).toHaveBeenCalledTimes(4)
    expect(informationDigestsApi.readingState).toHaveBeenLastCalledWith('space-a', 'article', { read_status: 'unread' }, undefined)
  })

  it('undoes setting aside through the state API', async () => {
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: 'Set aside' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0][1] as unknown as { action: { onClick: () => Promise<void> } }
    await act(async () => options.action.onClick())
    expect(informationDigestsApi.readingState).toHaveBeenLastCalledWith('space-a', 'article', { dismissed: false }, undefined)
  })

  it('undoes a confirmed read state through the real state API, once', async () => {
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: 'Mark read' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Marked as read', expect.anything()))
    const options = vi.mocked(toast.success).mock.calls[vi.mocked(toast.success).mock.calls.length - 1]?.[1] as unknown as { action: { onClick: () => Promise<void> } }
    await act(async () => { await options.action.onClick(); await options.action.onClick() })
    expect(informationDigestsApi.readingState).toHaveBeenCalledTimes(2)
    expect(informationDigestsApi.readingState).toHaveBeenLastCalledWith('space-a', 'article', { read_status: item.read_status }, undefined)
  })
  it('offers no successful undo notification for a refused update', async () => {
    vi.mocked(informationDigestsApi.readingState).mockRejectedValueOnce(new Error('denied'))
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: 'Mark read' }))
    await screen.findByRole('alert')
    expect(toast.success).not.toHaveBeenCalled()
  })
})


it('refreshes the current list after a reading write completes across filter changes', async () => {
  const write = deferred<{ updated: number }>()
  vi.mocked(informationDigestsApi.readingState).mockReturnValueOnce(write.promise)
  vi.mocked(informationDigestsApi.reading)
    .mockResolvedValueOnce(page([item]))
    .mockResolvedValueOnce(page([{ ...item, key: 'already-read', title: 'Already read', read_status: 'read' }]))
    .mockResolvedValueOnce(page([item]))
    .mockResolvedValueOnce(page([]))
  render(ui())
  fireEvent.click(await screen.findByRole('button', { name: 'Mark read' }))
  fireEvent.click(screen.getByRole('button', { name: 'Read' }))
  await screen.findByRole('listitem', { name: 'Already read' })
  const restore = screen.getByRole('button', { name: 'Restore unread' })
  expect(restore).toBeDisabled()
  fireEvent.click(restore)
  expect(informationDigestsApi.readingState).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'To read' }))
  await screen.findByRole('listitem', { name: item.title })
  await act(async () => write.resolve({ updated: 1 }))
  await waitFor(() => expect(screen.queryByRole('listitem', { name: item.title })).not.toBeInTheDocument())
  expect(informationDigestsApi.reading).toHaveBeenCalledTimes(4)
  expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a', expect.objectContaining({ view: 'pending' }), undefined, expect.anything())
  expect(toast.success).not.toHaveBeenCalled()
})

it.each([false, true])('reports a failed reading write with pending pagination (retry: %s)', async retry => {
  const write = deferred<{ updated: number }>()
  const pagination = deferred<ReadingPage>()
  const next = { ...item, key: 'next-row', title: 'Next page article' }
  vi.mocked(informationDigestsApi.readingState).mockReturnValueOnce(write.promise)
  vi.mocked(informationDigestsApi.reading)
    .mockResolvedValueOnce(page([item], 'next-page'))
    .mockReturnValueOnce(pagination.promise)
  if (retry) vi.mocked(informationDigestsApi.reading).mockResolvedValueOnce(page([item, next]))
  render(ui())
  fireEvent.click(await screen.findByRole('button', { name: 'Mark read' }))
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  await act(async () => write.reject(new TypeError('Offline')))
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  if (retry) {
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByRole('listitem', { name: next.title })
    expect(informationDigestsApi.reading).toHaveBeenLastCalledWith(
      'space-a', expect.objectContaining({ limit: 31, cursor: undefined }), undefined, expect.anything(),
    )
    expect(informationDigestsApi.readingState).toHaveBeenCalledTimes(1)
  }
  await act(async () => pagination.resolve(page([next])))
  expect(screen.getByRole('listitem', { name: next.title })).toBeInTheDocument()
  expect(screen.getByRole('listitem', { name: item.title })).toBeInTheDocument()
  if (retry) expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  else expect(screen.getByRole('alert')).toBeInTheDocument()
  expect(toast.success).not.toHaveBeenCalled()
})

it('preserves pending pagination when a write from another filter finishes', async () => {
  const write = deferred<{ updated: number }>()
  const pagination = deferred<ReadingPage>()
  const first = Array.from({ length: 30 }, (_, index) => ({ ...item, key: `read-${index}`, title: `Read article ${index}`, read_status: 'read' as const }))
  const last = { ...item, key: 'read-last', title: 'Last read article', read_status: 'read' as const }
  vi.mocked(informationDigestsApi.readingState).mockReturnValueOnce(write.promise)
  vi.mocked(informationDigestsApi.reading)
    .mockResolvedValueOnce(page([item]))
    .mockResolvedValueOnce(page(first, 'next-page'))
    .mockReturnValueOnce(pagination.promise)
    .mockResolvedValueOnce(page([...first, last]))
  render(ui())
  fireEvent.click(await screen.findByRole('button', { name: 'Mark read' }))
  fireEvent.click(screen.getByRole('button', { name: 'Read' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
  await waitFor(() => expect(informationDigestsApi.reading).toHaveBeenCalledTimes(3))
  await act(async () => write.resolve({ updated: 1 }))
  expect(await screen.findByRole('listitem', { name: last.title })).toBeInTheDocument()
  expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space-a', expect.objectContaining({ view: 'read', limit: 60, cursor: undefined }), undefined, expect.anything())
  await act(async () => pagination.resolve(page([])))
  expect(screen.getByRole('listitem', { name: last.title })).toBeInTheDocument()
})

it.each([
  { pending: true, limit: 60, retry: false },
  { pending: false, limit: 31, retry: false },
  { pending: false, limit: 31, retry: true },
])(
  'preserves the current list window on Undo (pagination pending: $pending, retry: $retry)',
  async ({ pending, limit, retry }) => {
    const first = Array.from({ length: 30 }, (_, index) => ({
      ...item, key: `undo-${index}`, title: `Undo article ${index}`,
    }))
    const last = { ...item, key: 'undo-last', title: 'Last Undo article' }
    const pagination = deferred<ReadingPage>()
    vi.mocked(informationDigestsApi.reading)
      .mockResolvedValueOnce(page(first, 'next-page'))
      .mockResolvedValueOnce(page(first, 'next-page'))
      .mockReturnValueOnce(pagination.promise)
      .mockResolvedValueOnce(page([...first, last]))
    render(ui())
    fireEvent.click((await screen.findAllByRole('button', { name: 'Mark read' }))[0])
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0][1] as unknown as { action: { onClick: () => Promise<void> } }
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(informationDigestsApi.reading).toHaveBeenCalledTimes(3))
    if (!pending) {
      await act(async () => pagination.resolve(page([last])))
      await screen.findByRole('listitem', { name: last.title })
    }
    if (retry) {
      vi.mocked(informationDigestsApi.readingState).mockRejectedValueOnce(new TypeError('Offline'))
      await act(async () => options.action.onClick())
      expect(screen.queryByRole('listitem', { name: last.title })).not.toBeInTheDocument()
      expect(toast.dismiss).not.toHaveBeenCalled()
    }
    await act(async () => options.action.onClick())
    expect(screen.getByRole('listitem', { name: last.title })).toBeInTheDocument()
    expect(informationDigestsApi.reading).toHaveBeenLastCalledWith(
      'space-a', expect.objectContaining({ limit, cursor: undefined }), undefined, expect.anything(),
    )
    if (pending) await act(async () => pagination.resolve(page([])))
  },
)

it('dismisses Undo when leaving the list view and cannot apply it after returning', async () => {
  vi.mocked(toast.success).mockReturnValueOnce('reading-undo')
  render(ui())
  fireEvent.click(await screen.findByRole('button', { name: 'Mark read' }))
  await waitFor(() => expect(toast.success).toHaveBeenCalled())
  const options = vi.mocked(toast.success).mock.calls[0][1] as unknown as { action: { onClick: () => Promise<void> } }
  fireEvent.click(screen.getByRole('button', { name: 'Read' }))
  await waitFor(() => expect(screen.getByTestId('query')).toHaveTextContent('view=read'))
  expect(toast.dismiss).toHaveBeenCalledWith('reading-undo')
  fireEvent.click(screen.getByRole('button', { name: 'To read' }))
  await waitFor(() => expect(screen.getByTestId('query')).not.toHaveTextContent('view=read'))
  await act(async () => { await options.action.onClick() })
  expect(informationDigestsApi.readingState).toHaveBeenCalledTimes(1)
})

it('main Reading replaces only unread arrival status, keeping the existing metadata badge count',async()=>{
 const link={goal_id:'topic-a',project_id:null,title:'Following',selection_status:'important' as const,selection_reason:null,judged_by:'collection_agent' as const,delivery_kind:'unknown_freshness' as const,new_in_latest_collection:true,change_evidence_url:null};
 const row=(key:string,read_status:ReadingItem['read_status'],fresh:boolean):ReadingItem=>({...item,key,source_item_id:key,source_item_ids:[key],title:key,contributions:[],topics:[{...link,new_in_latest_collection:fresh}],read_status,result_provenance:'agent_provided_unverified'});
 vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([row('Latest article','unread',true),row('Older article','unread',false),row('Opened article','skimmed',true),row('Read article','read',true)]));render(ui());
 const fresh=await screen.findByRole('listitem',{name:'Latest article'});const old=screen.getByRole('listitem',{name:'Older article'});
 expect(within(fresh).getByText('Just collected')).toBeVisible();expect(within(fresh).queryByText('Unread')).not.toBeInTheDocument();expect(within(old).getByText('Unread')).toBeVisible();
 expect(fresh.querySelectorAll('[class*="rounded-full"]').length).toBe(old.querySelectorAll('[class*="rounded-full"]').length);
 expect(within(screen.getByRole('listitem',{name:'Opened article'})).queryByText('Just collected')).not.toBeInTheDocument();expect(within(screen.getByRole('listitem',{name:'Read article'})).queryByText('Just collected')).not.toBeInTheDocument();
 expect(fresh.querySelector('details')).not.toHaveAttribute('open');
});
it('a filtered Reading topic does not borrow a new-arrival marker from another topic',async()=>{
 const base={project_id:null,title:'Following',selection_status:'important' as const,selection_reason:null,judged_by:null,delivery_kind:'baseline' as const,change_evidence_url:null};
 vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([{...item,topics:[{...base,goal_id:'topic-a'},{...base,goal_id:'topic-b',new_in_latest_collection:true}]}]));
 render(<MemoryRouter initialEntries={['/?topic=topic-a']}><ReadingWorkspace/></MemoryRouter>);const card=await screen.findByRole('listitem',{name:item.title});expect(within(card).getByText('Unread')).toBeVisible();expect(within(card).queryByText('Just collected')).not.toBeInTheDocument();
});

it('keeps shared method maintenance in Reading settings and opens Reader from card titles',async()=>{
 userId='maintainer';
 vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([item,{...item,key:'other',source_item_id:'other',title:'Second example'}]));
 render(ui());
 const card=await screen.findByRole('listitem',{name:item.title});
 expect(within(card).getByRole('link',{name:item.title})).toHaveAttribute('href',expect.stringContaining('/library/items/article'));
 expect(screen.queryByRole('button',{name:'Improve result'})).not.toBeInTheDocument();
 expect(screen.queryByRole('link',{name:'Open Reader'})).not.toBeInTheDocument();
 expect(screen.queryByRole('link',{name:'Reading method'})).not.toBeInTheDocument();
 fireEvent.click(screen.getByRole('button',{name:'Reading settings'}));
 const entry=await screen.findByRole('link',{name:'Reading method'});
 expect(screen.getByText('After activation, this method is the Space default. Projects can override it.')).toBeInTheDocument();
 const url=new URL(entry.getAttribute('href')!,'https://app.test');
 expect(url.searchParams.get('reading_method')).toBe('1');expect(url.searchParams.has('item_id')).toBe(false);
 expect(entry.closest('header')).toBeNull();expect(readingMethodsApi.entry).toHaveBeenCalledTimes(1);
});
it('Reading settings can open a scope-only method even with no full articles available',async()=>{
 userId='maintainer';vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([{...item,access_level:'summary'}]));
 render(ui());await screen.findByText(item.title);fireEvent.click(screen.getByRole('button',{name:'Reading settings'}));
 const entry=await screen.findByRole('link',{name:'Reading method'});expect(entry.getAttribute('href')).not.toContain('item_id');
 expect(screen.queryByRole('link',{name:item.title})).not.toBeInTheDocument();
});

it('keeps relevance and site feedback on an owned topic’s material after leaving its management page',async()=>{
 userId='owner';vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[{id:'goal-owned',space_id:space,project_id:null,owner_user_id:userId,intent_json:{intent:'Agent workbenches'},status:'running'}]} as never);
 const row={...item,source_uri:'https://papers.test/long/article',topics:[{goal_id:'goal-owned',project_id:null,title:'Agent workbenches',selection_status:'important' as const,selection_reason:'Matches scope',judged_by:'collection_agent' as const,delivery_kind:'unknown_freshness' as const,change_evidence_url:null}]};vi.mocked(informationDigestsApi.reading).mockResolvedValue(page([row]));
 render(<MemoryRouter initialEntries={['/?view=all&topic=goal-owned&topic_selection=all']}><ReadingWorkspace/></MemoryRouter>);
 fireEvent.click(await screen.findByText('Why this is here'));const exclude=await screen.findByRole('button',{name:'Not relevant'});fireEvent.click(exclude);fireEvent.click(exclude);
 await waitFor(()=>expect(sourceGoalsApi.feedback).toHaveBeenCalledTimes(1));expect(sourceGoalsApi.feedback).toHaveBeenCalledWith('goal-owned',expect.objectContaining({kind:'not_relevant',source_item_id:'article'}),expect.objectContaining({spaceId:space}));
 await waitFor(()=>expect(exclude).toBeEnabled());fireEvent.click(screen.getByRole('button',{name:'Hide this site'}));await waitFor(()=>expect(sourceGoalsApi.feedback).toHaveBeenCalledWith('goal-owned',expect.objectContaining({kind:'exclude_origin',origin:'https://papers.test'}),expect.objectContaining({spaceId:space})));
 const body=vi.mocked(sourceGoalsApi.feedback).mock.calls[1][1];expect(body.idempotency_key.length).toBeLessThanOrEqual(128);
 await waitFor(()=>expect(exclude).toBeEnabled());vi.mocked(sourceGoalsApi.feedback).mockRejectedValueOnce(new Error('failed'));fireEvent.click(exclude);expect(await screen.findByRole('alert')).toHaveTextContent('Your feedback was not saved. Nothing was changed.');
});
it('does not offer owner feedback when filtering someone else’s topic',async()=>{
 userId='viewer';vi.mocked(sourceGoalsApi.list).mockResolvedValueOnce({goals:[{id:'goal-other',space_id:space,project_id:null,owner_user_id:'other',intent_json:{intent:'Other topic'},status:'running'}]} as never);
 render(<MemoryRouter initialEntries={['/?topic=goal-other']}><ReadingWorkspace/></MemoryRouter>);fireEvent.click(await screen.findByText('Why this is here'));expect(screen.queryByRole('button',{name:'Not relevant'})).not.toBeInTheDocument();
});

describe('Reading over all Spaces', () => {
  const inB: ReadingItem & { space_id: string } = { ...item, key: 'b-row', source_item_id: 'article-b', title: 'From the team', space_id: 'space-b' }
  const inA: ReadingItem & { space_id: string } = { ...item, space_id: 'space-a' }
  const all = (items: Array<ReadingItem & { space_id: string }>, spacesOut = [{ space_id: 'space-a', status: 'ok' as const, total: 1 }, { space_id: 'space-b', status: 'ok' as const, total: 1 }]) => ({ items, total: items.length, next_cursor: null, spaces: spacesOut })
  beforeEach(() => {
    space = null
    spaces = [{ id: 'space-a', name: 'Research', type: 'personal', role: 'owner' }, { id: 'space-b', name: 'Research', type: 'team', role: 'member' }]
    vi.mocked(allSpacesApi.reading).mockReset().mockResolvedValue(all([inA, inB]))
  })
  it('merges every Space, tells same-named ones apart, and writes a state in the row\'s own Space', async () => {
    render(ui())
    const row = (await screen.findByRole('link', { name: 'From the team' })).closest<HTMLElement>('[data-reading-row]')!
    expect(within(row).getByTitle('Space: Research · Team Space')).toBeInTheDocument()
    expect(within(row).getByRole('link', { name: 'From the team' })).toHaveAttribute('href', '/spaces/space-b/library/items/article-b?from=project&returnTo=%2Flibrary%2Freading&all=1')
    fireEvent.click(within(row).getByRole('button', { name: 'Mark read' }))
    await waitFor(() => expect(informationDigestsApi.readingState).toHaveBeenCalledWith('space-b', 'article-b', { read_status: 'read' }, undefined))
    expect(informationDigestsApi.reading).not.toHaveBeenCalled()
  })
  it('deletes what the person added in the row\'s own Space, and offers it on no other row', async () => {
    vi.mocked(allSpacesApi.reading).mockResolvedValueOnce(all([inA, { ...inB, deletion: { kind: 'page', project_name: null } }])).mockResolvedValue(all([inA]))
    render(ui())
    const row = (await screen.findByRole('link', { name: 'From the team' })).closest<HTMLElement>('[data-reading-row]')!
    expect(screen.getAllByRole('button', { name: /^Delete / })).toEqual([within(row).getByRole('button', { name: 'Delete From the team' })])
    fireEvent.click(within(row).getByRole('button', { name: 'Delete From the team' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(sourcesApi.removeItem).toHaveBeenCalledWith('space-b', 'article-b', expect.any(String)))
    await waitFor(() => expect(row).not.toBeInTheDocument())
    expect(screen.getByRole('link', { name: item.title })).toBeInTheDocument()
  })
  it('names a Space that could not be read instead of passing for the whole', async () => {
    vi.mocked(allSpacesApi.reading).mockResolvedValue(all([inA], [{ space_id: 'space-a', status: 'ok', total: 1 }, { space_id: 'space-b', status: 'failed' as 'ok', total: 0 }]))
    render(ui())
    expect(await screen.findByRole('alert')).toHaveTextContent('Research · Team Space')
  })
  it('reads a chosen topic in the one Space it belongs to', async () => {
    vi.mocked(sourceGoalsApi.list).mockImplementation(async options => ({ goals: options?.spaceId === 'space-b' ? [{ id: 'topic-b', title: 'Batteries', question: 'Batteries', status: 'running', project_id: null }] : [] }) as never)
    try {
      render(<MemoryRouter initialEntries={['/library/reading?topic=topic-b']}><ReadingWorkspace /></MemoryRouter>)
      expect(await screen.findByRole('link', { name: item.title })).toHaveAttribute('href', expect.stringContaining('/spaces/space-b/library/items/article?'))
      expect(informationDigestsApi.reading).toHaveBeenCalledWith('space-b', expect.objectContaining({ topic: 'topic-b' }), undefined, expect.anything())
      expect(allSpacesApi.reading).not.toHaveBeenCalled()
    } finally { vi.mocked(sourceGoalsApi.list).mockResolvedValue({ goals: [] } as never) }
  })
  it('starts again from the first page, keeping no old row, when a Space of the list is no longer read', async () => {
    const restarted = deferred<Awaited<ReturnType<typeof allSpacesApi.reading>>>()
    vi.mocked(allSpacesApi.reading).mockReset()
      .mockResolvedValueOnce({ ...all([inA, inB]), next_cursor: 'both' })
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockRejectedValueOnce(new ApiRequestError('changed', 409))
      .mockReturnValueOnce(restarted.promise)
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    // Only the connection failed: what is shown stays, and the same place is asked for again.
    await screen.findByRole('alert')
    expect(screen.getByRole('link', { name: 'From the team' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(allSpacesApi.reading).toHaveBeenCalledTimes(4))
    expect(vi.mocked(allSpacesApi.reading).mock.calls.map(call => call[0]?.cursor)).toEqual([undefined, 'both', 'both', undefined])
    expect(screen.queryByRole('link', { name: item.title })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'From the team' })).not.toBeInTheDocument()
    await act(async () => restarted.resolve(all([inB], [{ space_id: 'space-b', status: 'ok', total: 1 }])))
    expect(screen.getByRole('link', { name: 'From the team' })).toBeVisible()
    expect(screen.queryByRole('link', { name: item.title })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
  it('keeps the same material of two Spaces apart: preview, state, Undo, the way back and the Reader\'s list', async () => {
    const twin = { ...inB, key: inA.key, summary: 'As the team saved it' }
    vi.mocked(allSpacesApi.reading).mockResolvedValue(all([inA, twin]))
    saveReadingReturn({ userId: 'reader-user', spaceId: 'all', returnTo: '/library/reading', key: `space-b~${inA.key}`, loaded: 2 })
    const warned = vi.spyOn(console, 'error')
    try {
      render(ui())
      const row = (await screen.findByRole('link', { name: 'From the team' })).closest<HTMLElement>('[data-reading-row]')!
      await waitFor(() => expect(row).toHaveFocus())
      const preview = screen.getByRole('complementary', { name: 'Preview' })
      expect(within(preview).getByText('As the team saved it')).toBeInTheDocument()
      expect(within(preview).getByRole('link')).toHaveAttribute('href', expect.stringContaining('/spaces/space-b/library/items/article-b?'))
      expect(document.querySelectorAll('[data-preview-selected]')).toHaveLength(1)
      const undoOf = () => vi.mocked(toast.success).mock.calls.at(-1)![1] as unknown as { action: { onClick: () => Promise<void> } }
      const first = screen.getByRole('link', { name: item.title }).closest<HTMLElement>('[data-reading-row]')!
      fireEvent.click(within(first).getByRole('button', { name: 'Mark read' }))
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
      const undoFirst = undoOf()
      await waitFor(() => expect(within(row).getByRole('button', { name: 'Mark read' })).toBeEnabled())
      fireEvent.click(within(row).getByRole('button', { name: 'Mark read' }))
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2))
      // The second row's change does not end the first row's Undo.
      await act(async () => { await undoFirst.action.onClick() })
      expect(vi.mocked(informationDigestsApi.readingState).mock.calls.map(call => [call[0], call[1], call[2].read_status])).toEqual([
        ['space-a', 'article', 'read'], ['space-b', 'article-b', 'read'], ['space-a', 'article', 'unread'],
      ])
      fireEvent.click(await screen.findByRole('link', { name: 'From the team' }))
      expect(readingReturnFor('reader-user', 'all', '/library/reading')?.key).toBe(`space-b~${inA.key}`)
      expect(JSON.parse(window.sessionStorage.getItem('rainver:reading-sequence')!).entries).toHaveLength(2)
      expect(warned.mock.calls.filter(call => String(call[0]).includes('same key'))).toEqual([])
    } finally { warned.mockRestore() }
  })
  it('keeps the neighbours\' Spaces for the Reader and shows each Space its own briefing', async () => {
    render(ui())
    fireEvent.click(await screen.findByRole('link', { name: 'From the team' }))
    expect(readingReturnFor('reader-user', 'all', '/library/reading')?.key).toBe('space-b~b-row')
    expect(JSON.parse(window.sessionStorage.getItem('rainver:reading-sequence')!).entries.map((entry: { space_id: string }) => entry.space_id)).toEqual(['space-a', 'space-b'])
    expect(screen.getAllByTestId('personal-briefing').map(panel => panel.textContent)).toEqual(['space-a', 'space-b'])
  })
})
