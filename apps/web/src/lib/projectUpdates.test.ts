import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiRequestError, projectsApi } from '../api/client'
import { FakeBroadcastChannel } from '../test/broadcastChannel'
import { fakeProjectStream } from '../test/projectStream'
import { ProjectUpdates, STREAM_OPEN_MS, STREAM_SILENCE_MS, UNHEARD_READ_MS, watchProject } from './projectUpdates'
import { clearSessionResidue } from './sessionResidue'
import { FEED_ASK_MS, FEED_GONE_MS, FEED_START_MS } from './tabFeed'

vi.mock('../api/client', async () => ({ ...await import('../test/apiClientMock'), projectsApi: { streamUpdates: vi.fn() } }))
vi.mock('@rainver/protocol', async original => ({ ...await original<typeof import('@rainver/protocol')>(), PROJECT_WATCH_LIMIT: 4 }))

let stream: ReturnType<typeof fakeProjectStream>
const tabs: ProjectUpdates[] = []
/** One tab of an account, and what the pages in it hear of each Project. */
function tab(account: string | null = 'account') {
  const updates = new ProjectUpdates(account)
  tabs.push(updates)
  const heard: string[] = []
  const watch = (key: string) => updates.watch(key, {
    live: () => { heard.push(`${key} live`) },
    changed: (project, conversations) => { heard.push(`${key} ${project ? 'project' : ''}${conversations}`) },
    lost: () => { heard.push(`${key} lost`) },
    unheard: () => { heard.push(`${key} unheard`) },
    denied: () => { heard.push(`${key} denied`) },
  })
  return { updates, heard, watch, take: () => heard.splice(0) }
}
const open = () => stream.connections.filter(connection => !connection.signal?.aborted)
/** What each request so far asked to watch, whether or not it was answered. */
const asked = () => vi.mocked(projectsApi.streamUpdates).mock.calls.map(([watch]) => [...watch])
/** Long enough to start, or to follow, and for messages to cross. */
const settle = (ms = FEED_START_MS * 2) => vi.advanceTimersByTimeAsync(ms)
const show = (value: 'visible' | 'hidden') => { Object.defineProperty(document, 'visibilityState', { configurable: true, value }); document.dispatchEvent(new Event('visibilitychange')) }
/** Time goes by with a healthy server: it says every half minute that it is there. */
const quiet = async (ms: number) => { for (let left = ms; left > 0; left -= 30_000) { await settle(Math.min(left, 30_000)); for (const connection of open()) connection.beat() } }

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  vi.mocked(projectsApi.streamUpdates).mockReset()
  stream = fakeProjectStream(projectsApi.streamUpdates, { ready: true })
})
afterEach(() => { for (const updates of tabs.splice(0)) updates.close(); show('visible'); FakeBroadcastChannel.reset(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('watches what every tab shows through one stream, and tells each tab only of what it shows', async () => {
  const first = tab(), second = tab()
  first.watch('s:a'); await settle()
  expect(open().map(connection => connection.watch)).toEqual([['s:a']])
  expect(first.take()).toEqual(['s:a live'])

  second.watch('s:a'); second.watch('t:b'); await settle()
  expect(open().map(connection => connection.watch)).toEqual([['s:a', 't:b']])
  // What was heard already goes on through the wider stream, and is read once more for it, in both tabs.
  expect(first.take()).toEqual(['s:a project'])
  expect(second.take()).toEqual(['s:a live', 's:a project', 't:b live'])

  stream.say('changed', { key: 's:a', project: false, conversations: ['c1'] })
  stream.say('changed', { key: 't:b' }); await settle()
  expect(first.take()).toEqual(['s:a c1'])
  expect(second.take()).toEqual(['s:a c1', 't:b project'])
  // A tab that shows less needs no other stream.
  second.updates.close(); await settle()
  expect(projectsApi.streamUpdates).toHaveBeenCalledTimes(2)
})

it('has settled who listens before a tab shows its first Project, and listens only while one is shown', async () => {
  const only = tab()
  only.updates.join(); await settle()
  expect(open()).toHaveLength(0)
  const stop = only.watch('s:a'); await settle(0)
  expect(open()).toHaveLength(1); expect(only.take()).toEqual(['s:a live'])
  stop(); await settle(0)
  expect(open()).toHaveLength(0)
  only.watch('s:b'); await settle(0)
  expect(open().map(connection => connection.watch)).toEqual([['s:b']])
})

it('asks for the stream before anything the page reads in the same moment', async () => {
  const only = tab()
  only.updates.join(); await settle()
  only.watch('s:a')
  expect(open().map(connection => connection.watch)).toEqual([['s:a']])
  await settle(0)
  expect(projectsApi.streamUpdates).toHaveBeenCalledTimes(1); expect(only.take()).toEqual(['s:a live'])
})

it('goes on in another tab when the holder leaves, and says what may have been missed', async () => {
  const first = tab(), second = tab()
  first.watch('s:a'); await settle(); second.watch('s:a'); await settle()
  second.take()
  first.updates.close(); await settle()
  expect(open()).toHaveLength(1)
  expect(second.take()).toEqual(['s:a lost', 's:a live'])
  stream.say('changed', { key: 's:a' })
  expect(second.take()).toEqual(['s:a project'])
})

it('says so in every tab when the stream breaks, retries with backoff, and at once when the browser is online again', async () => {
  const first = tab(), second = tab()
  first.watch('s:a'); await settle(); second.watch('s:a'); await settle()
  first.take(); second.take()
  const attempts = () => vi.mocked(projectsApi.streamUpdates).mock.calls.length
  vi.mocked(projectsApi.streamUpdates).mockRejectedValue(new Error('offline'))
  window.dispatchEvent(new Event('online')); expect(attempts()).toBe(1)
  // A wider stream that cannot be opened leaves the one that is heard.
  const third = tab(); third.watch('s:c'); await settle()
  expect(attempts()).toBe(2); expect(open()).toHaveLength(1); expect(first.take()).toEqual([])
  stream.fail(new Error('reset')); await settle()
  expect([first.take(), second.take(), third.take()]).toEqual([['s:a lost'], ['s:a lost'], ['s:c lost']])
  // One second after the first failure, two after the second.
  await settle(1000); expect(attempts()).toBe(3)
  await settle(1000); expect(attempts()).toBe(3)
  for (const item of [first, second, third]) item.take()
  stream = fakeProjectStream(projectsApi.streamUpdates, { ready: true })
  window.dispatchEvent(new Event('online')); await settle()
  expect([first.take(), second.take(), third.take()]).toEqual([['s:a live'], ['s:a live'], ['s:c live']])
  expect(stream.connections.map(connection => connection.watch)).toEqual([['s:a', 's:c']])
})

it('keeps watching what a tab shows however long it only hears of the others, and through a wider stream', async () => {
  const first = tab(), second = tab(), third = tab()
  first.watch('s:a'); await settle(); second.watch('t:b'); await settle()
  // One Project moves all the time, the other one never: the second tab hears of nothing it shows.
  const busy = async (ms: number) => { for (let at = 0; at < ms; at += 4000) { stream.say('changed', { key: 's:a' }); await settle(4000) } }
  await busy(2 * FEED_GONE_MS)
  expect(second.take()).toEqual(['t:b live'])
  third.watch('s:c'); await settle()
  expect(open().map(connection => connection.watch)).toEqual([['s:a', 't:b', 's:c']])
  expect(second.take()).toEqual(['t:b project'])
  stream.say('changed', { key: 't:b' }); await settle()
  expect(second.take()).toEqual(['t:b project'])
  await busy(2 * FEED_GONE_MS)
  first.take(); third.take()
  for (const key of ['s:a', 't:b', 's:c']) stream.say('changed', { key })
  await settle()
  expect([first.take(), second.take(), third.take()]).toEqual([['s:a project'], ['t:b project'], ['s:c project']])
  expect(projectsApi.streamUpdates).toHaveBeenCalledTimes(3)
})

it('tells a tab that was lost sight of that its Project is not watched, and watches it again', async () => {
  const first = tab(), second = tab(), third = tab()
  const stop = first.watch('s:a'); await settle(); second.watch('t:b'); await settle()
  second.take()
  // The computer slept: the clock moved on, and the second tab's next word is still to come.
  const sleep = () => vi.setSystemTime(Date.now() + FEED_GONE_MS)
  sleep(); third.watch('s:c'); await settle()
  expect(second.take()).toEqual(['t:b lost', 't:b live'])
  expect(stream.connections.at(-1)!.watch).toEqual(['s:a', 's:c', 't:b'])
  stream.say('changed', { key: 't:b' }); await settle()
  expect(second.take()).toEqual(['t:b project'])
  // The stream broke meanwhile: the next one watches for every tab again, asked for once.
  const opened = stream.connections.length
  third.take(); sleep(); stream.fail(new Error('suspended')); await settle()
  // The holder lost sight of both, so asking again in the pause they are told once more.
  expect([second.take(), third.take()]).toEqual([['t:b lost', 't:b lost'], ['s:c lost', 's:c lost']])
  await settle(1000)
  expect([second.take(), third.take()]).toEqual([['t:b live'], ['s:c live']])
  expect(stream.connections).toHaveLength(opened + 1)
  expect([...stream.connections.at(-1)!.watch].sort()).toEqual(['s:a', 's:c', 't:b'])
  // Nobody it knows of shows anything: it closes the stream, and says so.
  third.updates.close(); await settle(); sleep(); stop(); await settle()
  expect(second.take()).toEqual(['t:b lost', 't:b live'])
  expect(open().map(connection => connection.watch)).toEqual([['t:b']])
})

it('replaces a stream Project by Project, each read once more in every tab when the new one is ready for it', async () => {
  stream = fakeProjectStream(projectsApi.streamUpdates)
  const first = tab(), second = tab(), third = tab()
  first.watch('s:a'); first.watch('s:b'); await settle()
  const before = stream.connections.at(-1)!
  stream.say('ready'); second.watch('s:a'); await settle()
  // A first opening is heard once, and brings no other read.
  expect([first.take(), second.take()]).toEqual([['s:a live', 's:b live'], ['s:a live']])

  third.watch('t:c'); await settle()
  const after = stream.connections.at(-1)!
  expect(open()).toEqual([before, after])
  // Until the new stream is ready for a Project the old one still speaks for it.
  stream.say('changed', { key: 's:a', on: before }); await settle()
  expect([first.take(), second.take()]).toEqual([['s:a project'], ['s:a project']])
  stream.say('ready', { key: 's:a', on: after }); await settle()
  expect([first.take(), second.take(), third.take()]).toEqual([['s:a project'], ['s:a project'], []])
  // What it says later of that Project is older than the read just made; the new stream's word is not.
  stream.say('changed', { key: 's:a', on: before }); stream.say('denied', { key: 's:a', on: before })
  stream.say('changed', { key: 's:a', conversations: ['c1'], project: false, on: after })
  // The server is slow with the others: a second and a half is no reason to give up what is heard of them.
  await settle(20_000)
  expect(open()).toEqual([before, after])
  stream.say('changed', { key: 's:b', on: before }); await settle()
  expect([first.take(), second.take(), third.take()]).toEqual([['s:a c1', 's:b project'], ['s:a c1'], []])

  stream.say('ready', { key: 's:b', on: after }); stream.say('ready', { key: 't:c', on: after }); await settle()
  expect([first.take(), second.take(), third.take()]).toEqual([['s:b project'], [], ['t:c live']])
  expect(open()).toEqual([after])
  before.hear({ type: 'changed', space_id: 's', project_id: 'b', project: true, conversations: [] })
  await quiet(3 * UNHEARD_READ_MS)
  expect([first.take(), second.take(), third.take()]).toEqual([[], [], []])
})

it('gives up a wider stream that never answers, and leaves the one that is heard', async () => {
  const first = tab(), second = tab()
  first.watch('s:a'); await settle(); first.take()
  const healthy = stream.connections.at(-1)!
  const next = fakeProjectStream(projectsApi.streamUpdates)
  second.watch('t:b'); await settle()
  const silent = next.connections.at(-1)!
  expect(silent.watch).toEqual(['s:a', 't:b'])
  // Even one that answered for a part, or whose connection still carries something, is not open.
  next.say('ready', { key: 's:a' }); await settle(STREAM_OPEN_MS / 2); silent.beat(); healthy.beat()
  expect(first.take()).toEqual(['s:a project'])
  await settle(STREAM_OPEN_MS / 2)
  expect(silent.signal?.aborted).toBe(true); expect(healthy.signal?.aborted).toBe(false)
  // The first tab hears through the old stream again, with a read for what that said meanwhile.
  expect([first.take(), second.take()]).toEqual([['s:a project'], ['t:b lost']])
  stream.say('changed', { key: 's:a' }); expect(first.take()).toEqual(['s:a project'])
  // Each attempt waits longer than the one before, 1 to 60 seconds, and none of them touches what is heard.
  for (let minute = 0; minute < 6; minute++) { healthy.beat(); await settle(60_000) }
  expect(next.connections).toHaveLength(8)
  expect(next.connections.slice(0, -1).every(connection => connection.signal?.aborted)).toBe(true)
  expect(first.take()).toEqual([]); expect(healthy.signal?.aborted).toBe(false)
  // Meanwhile the second tab reads for itself about once a minute.
  expect(second.take().filter(said => said === 't:b unheard')).toHaveLength(6)
})

it('takes a stream without a heartbeat for dead, tells every tab, and opens another', async () => {
  const first = tab(), second = tab()
  first.watch('s:a'); await settle(); second.watch('s:a'); await settle(); first.take(); second.take()
  const dead = stream.connections.at(-1)!
  // Quiet, but there: a comment every half minute.
  await quiet(3 * 60_000)
  expect([first.take(), second.take()]).toEqual([[], []]); expect(open()).toEqual([dead])
  // The tabs answer each other all the while, which says nothing about the server.
  await settle(STREAM_SILENCE_MS - 1); expect(open()).toEqual([dead])
  await settle(1 + 10)
  expect(dead.signal?.aborted).toBe(true)
  expect([first.take(), second.take()]).toEqual([['s:a lost'], ['s:a lost']])
  await settle(1000)
  expect([first.take(), second.take()]).toEqual([['s:a live'], ['s:a live']]); expect(open()).toHaveLength(1)
})

it('waits longer and longer for a stream that ends as soon as it has opened', async () => {
  const only = tab()
  only.watch('s:a'); await settle()
  const lasted = async (ms: number) => {
    const opened = stream.connections.length
    await settle(ms); stream.fail(new Error('closed'))
    let waited = 0
    while (stream.connections.length === opened) { await settle(1000); waited += 1 }
    return waited
  }
  expect([await lasted(100), await lasted(100), await lasted(100), await lasted(100)]).toEqual([1, 2, 4, 8])
  // One that worked for a while starts from the beginning.
  expect(await lasted(30_000)).toBe(1)
})

it.each([[0, 0.75], [0.5, 1], [1 - 1e-9, 1.25]])('waits twice as long after each failure, from 1 second to 60, give or take a quarter, though another Project is opened in every pause (%s)', async (random, part) => {
  const only = tab(), at: number[] = []
  vi.mocked(projectsApi.streamUpdates).mockImplementation(async () => { at.push(performance.now()); throw new Error('unavailable') })
  vi.mocked(Math.random).mockReturnValue(random)
  let leave = only.watch('s:0'); await settle()
  for (let failures = 1; failures < 9; failures++) {
    leave(); leave = only.watch(`s:${failures}`)
    while (at.length === failures) await vi.advanceTimersToNextTimerAsync()
  }
  expect(at.slice(1).map((time, i) => Math.round(time - at[i]!))).toEqual([1, 2, 4, 8, 16, 32, 60, 60].map(seconds => seconds * 1000 * part))
  expect(asked()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].map(n => [`s:${n}`]))
})

it('sits out the pause after a failure whichever Project is opened meanwhile, then asks once for the one shown by then', async () => {
  const only = tab()
  only.updates.join(); await settle()
  vi.mocked(projectsApi.streamUpdates).mockRejectedValue(new Error('unavailable'))
  let leave = only.watch('s:a'); await settle(0)
  /** As a page does: the former Project is left at once, and the next one shown when its own read has answered. */
  const go = async (key: string) => { leave(); await settle(100); leave = only.watch(key); await settle(0) }
  await go('s:b'); await go('s:a'); leave(); leave = only.watch('s:c')
  await settle(799); expect(asked()).toEqual([['s:a']])
  await settle(1); expect(asked().slice(1)).toEqual([['s:c']])
  // It failed too. The pause is twice as long now, and moving about in it starts nothing over.
  await go('s:d'); await settle(1899); expect(asked()).toHaveLength(2)
  await settle(1); expect(asked().slice(2)).toEqual([['s:d']])

  // No Project is shown any more: nothing is left running, and nothing is asked for.
  leave(); await settle(10); expect(vi.getTimerCount()).toBe(0)
  await settle(1000); leave = only.watch('s:e')
  await settle(2989); expect(asked()).toHaveLength(3)
  leave(); await settle(10); expect(vi.getTimerCount()).toBe(0)
  await settle(10 * 60_000); expect(asked()).toHaveLength(3)
  // Long over by now: the next one is asked for at once.
  stream = fakeProjectStream(projectsApi.streamUpdates, { ready: true }); only.take()
  only.watch('s:f'); await settle(0)
  expect(asked().slice(3)).toEqual([['s:f']]); expect(only.take()).toEqual(['s:f live'])
})

it('says at once in every tab that a Project shown in a pause is not heard, and nothing of the kind once a stream is tried again', async () => {
  const holder = tab(), other = tab()
  holder.updates.join(); await settle(); other.updates.join(); await settle()
  vi.mocked(projectsApi.streamUpdates).mockRejectedValueOnce(new Error('unavailable'))
  const leave = holder.watch('s:a'); await settle(1); leave(); await settle(1); holder.take()
  holder.watch('s:b'); expect(holder.take()).toEqual(['s:b lost'])
  other.watch('s:c'); await settle(3); expect(other.take()).toEqual(['s:c lost'])
  // Nothing is asked for sooner because of it.
  expect(asked()).toEqual([['s:a']])
  await settle(1000); expect([holder.take(), other.take()]).toEqual([['s:b live'], ['s:c live']])
  holder.watch('s:d'); await settle(1); expect(holder.take()).toEqual(['s:b project', 's:d live'])
})

it('sits out the pause whatever other tabs open or close, goes on with the stream it has, and then asks once for all they show', async () => {
  const first = tab(), second = tab(), third = tab()
  first.watch('s:a'); await settle(); second.updates.join(); third.updates.join(); await settle()
  const healthy = stream.connections.at(-1)!
  vi.mocked(projectsApi.streamUpdates).mockRejectedValueOnce(new Error('unavailable'))
  const leave = second.watch('t:b'); await settle(1)
  expect(asked()).toEqual([['s:a'], ['s:a', 't:b']])
  await settle(100); for (const item of [first, second, third]) item.take()
  // Opened in one tab and another, left again, and one tab closed.
  third.watch('t:b'); await settle(200); leave(); second.watch('s:c'); await settle(200)
  third.watch('s:d'); await settle(200); second.updates.close(); await settle(200)
  stream.say('changed', { key: 's:a', on: healthy })
  await settle(99); expect(asked()).toHaveLength(2)
  expect(open()).toEqual([healthy]); expect(first.take()).toEqual(['s:a project'])
  await settle(1); expect(asked().slice(2)).toEqual([['s:a', 't:b', 's:d']])
  // Answered: it takes over from the one that was heard all along.
  await settle(1); expect(open()).toEqual([stream.connections.at(-1)]); expect(healthy.signal?.aborted).toBe(true)
  expect([first.take(), third.take()]).toEqual([['s:a project'], ['t:b lost', 's:d lost', 't:b live', 's:d live']])
})

it('asks for nothing after the pause when the stream it has tells of all that is still shown', async () => {
  const first = tab(), second = tab()
  first.watch('s:a'); await settle(); second.updates.join(); await settle()
  vi.mocked(projectsApi.streamUpdates).mockRejectedValueOnce(new Error('unavailable'))
  const leave = second.watch('t:b'); await settle(500); leave()
  await quiet(5 * 60_000)
  expect(asked()).toEqual([['s:a'], ['s:a', 't:b']]); expect(open().map(connection => connection.watch)).toEqual([['s:a']])
  second.watch('s:c'); await settle(1); expect(asked().slice(2)).toEqual([['s:a', 's:c']])
})

it('asks after the pause only for what the person may still read', async () => {
  const only = tab()
  only.watch('s:a'); only.watch('s:b'); await settle()
  const healthy = stream.connections.at(-1)!
  vi.mocked(projectsApi.streamUpdates).mockRejectedValueOnce(new Error('unavailable'))
  only.watch('s:c'); await settle(500)
  stream.say('denied', { key: 's:b', on: healthy }); await settle(499)
  expect(asked()).toEqual([['s:a', 's:b'], ['s:a', 's:b', 's:c']])
  await settle(1); expect(asked().slice(2)).toEqual([['s:a', 's:c']])
})

it('has one attempt under way while streams fail, and holds nothing back once one is answered', async () => {
  // Accepted, and not answered.
  stream = fakeProjectStream(projectsApi.streamUpdates)
  const first = tab(), second = tab()
  let leave = first.watch('s:a'); await settle(); second.updates.join(); await settle()
  stream.fail(new Error('reset')); await settle(1000)
  expect(asked()).toEqual([['s:a'], ['s:a']])
  second.watch('t:b'); await settle(10_000); second.watch('s:c'); await settle(10_000)
  expect(asked()).toHaveLength(2)
  stream.say('ready'); await settle(1)
  expect(asked().slice(2)).toEqual([['s:a', 't:b', 's:c']])
  second.updates.close(); await settle()

  // Given up after half a minute, and the next one closed by leaving the last Project: its pause is due all the same.
  stream.say('ready'); stream.fail(new Error('reset')); await settle(2000)
  await settle(STREAM_OPEN_MS); const attempts = asked().length
  await settle(4000); expect(asked()).toHaveLength(attempts + 1); expect(open()).toHaveLength(1)
  leave(); await settle(100); expect(open()).toHaveLength(0)
  leave = first.watch('s:z'); await settle(7899); expect(asked()).toHaveLength(attempts + 1)
  await settle(1); expect(asked().at(-1)).toEqual(['s:z']); expect(asked()).toHaveLength(attempts + 2)
})

it('goes on with the wider stream when the former one breaks meanwhile, and once it is answered asks for more at once', async () => {
  const only = tab()
  only.watch('s:a'); await settle()
  const former = stream
  stream = fakeProjectStream(projectsApi.streamUpdates)
  only.watch('s:b'); await settle(1)
  former.fail(new Error('reset')); await settle(1)
  expect(asked()).toEqual([['s:a'], ['s:a', 's:b']])
  stream.say('ready'); only.watch('s:c'); await settle(1)
  expect(asked().slice(2)).toEqual([['s:a', 's:b', 's:c']])
})

it('asks for nothing while the tab is hidden in a pause, begins afresh when it is shown again, and leaves nothing behind', async () => {
  vi.mocked(projectsApi.streamUpdates).mockRejectedValue(new Error('unavailable'))
  const only = tab()
  only.watch('s:a'); await settle(1000 + 2000 + 100); expect(asked()).toHaveLength(3)
  show('hidden'); await settle(10); expect(vi.getTimerCount()).toBe(0)
  await settle(1000); show('visible'); await settle(); expect(asked()).toHaveLength(4)
  await settle(900); expect(asked()).toHaveLength(4)
  await settle(100); expect(asked()).toHaveLength(5)
  // The page is closed in the next pause.
  only.updates.close(); await settle(10); expect(vi.getTimerCount()).toBe(0)
})

it('asks at once for what is shown by then when the browser is online again, also for a Project opened later', async () => {
  vi.mocked(projectsApi.streamUpdates).mockRejectedValue(new Error('offline'))
  const only = tab()
  let leave = only.watch('s:a'); await settle()
  leave(); leave = only.watch('s:b')
  window.dispatchEvent(new Event('online')); await settle(0)
  expect(asked()).toEqual([['s:a'], ['s:b']])
  leave(); await settle(100)
  window.dispatchEvent(new Event('online')); await settle(100); expect(asked()).toHaveLength(2)
  only.watch('s:c'); await settle(0); expect(asked().slice(2)).toEqual([['s:c']])
})

it('starts the pauses over once a stream has lasted, also for a wider one that fails beside it', async () => {
  const only = tab()
  vi.mocked(projectsApi.streamUpdates).mockRejectedValue(new Error('unavailable'))
  only.watch('s:a'); await settle(1000 + 2000 + 4000 + 100); expect(asked()).toHaveLength(4)
  stream = fakeProjectStream(projectsApi.streamUpdates, { ready: true })
  await settle(8000); expect(only.take()).toContain('s:a live')
  await quiet(60_000)
  vi.mocked(projectsApi.streamUpdates).mockRejectedValue(new Error('unavailable'))
  only.watch('s:b'); await settle(999); expect(asked()).toHaveLength(6)
  await settle(1); expect(asked()).toHaveLength(7)
  // The healthy one says nothing of these: they go on growing beside it.
  await settle(1999); expect(asked()).toHaveLength(7); await settle(1); expect(asked()).toHaveLength(8)
})

it('reads what no stream tells of about once a minute in each visible tab that shows it, all together', async () => {
  stream = fakeProjectStream(projectsApi.streamUpdates)
  const first = tab(), second = tab(), other = tab()
  first.watch('s:a'); first.watch('s:b'); await settle(); second.watch('s:a'); other.updates.join(); await settle()
  // Nothing answers: neither the first attempt nor the later ones.
  await settle(UNHEARD_READ_MS); await settle(UNHEARD_READ_MS)
  const reads = (heard: string[]) => heard.filter(said => said.endsWith('unheard'))
  expect(reads(first.take())).toEqual(['s:a unheard', 's:b unheard', 's:a unheard', 's:b unheard'])
  expect(reads(second.take())).toEqual(['s:a unheard', 's:a unheard'])
  expect(other.take()).toEqual([]); expect(open().length).toBeLessThanOrEqual(1)

  // Refused, or hidden: nobody asks again.
  stream.connections.at(-1)!.hear({ type: 'denied', space_id: 's', project_id: 'b' }); await settle()
  expect(first.take()).toEqual(expect.arrayContaining(['s:b denied']))
  await settle(2 * UNHEARD_READ_MS)
  expect(first.take()).not.toContain('s:b unheard')
  show('hidden'); first.take(); second.take()
  const attempts = stream.connections.length
  await settle(10 * UNHEARD_READ_MS)
  expect([first.take(), second.take()]).toEqual([[], []]); expect(stream.connections).toHaveLength(attempts); expect(open()).toHaveLength(0)
  show('visible'); await settle(); stream.say('ready', { on: open()[0] }); await settle()
  expect([first.take(), second.take()]).toEqual([['s:a live'], ['s:a live']])
  // Heard again: the clock has stopped.
  await quiet(3 * UNHEARD_READ_MS)
  expect([first.take(), second.take()]).toEqual([[], []])
})

it('says which Projects are beyond what one stream watches, reads them now and then, and watches them when there is room', async () => {
  const first = tab(), second = tab()
  first.watch('s:1'); await settle()
  for (const key of ['s:2', 's:3', 's:4']) second.watch(key)
  await settle()
  expect(new Set(second.take().filter(said => said.endsWith('live')))).toEqual(new Set(['s:2 live', 's:3 live', 's:4 live']))
  const stop = first.watch('s:5'); await settle()
  expect(stream.connections.at(-1)!.watch).toEqual(['s:1', 's:5', 's:2', 's:3'])
  expect(second.take()).toEqual(['s:2 project', 's:3 project', 's:4 lost'])
  // It goes on asking, which opens no further stream, and reads that one Project itself. The others are heard.
  const opened = stream.connections.length; first.take()
  await quiet(12 * FEED_ASK_MS)
  expect(stream.connections).toHaveLength(opened)
  expect(second.take()).toEqual(['s:4 unheard', 's:4 unheard']); expect(first.take()).toEqual([])
  stop(); await settle()
  expect(second.take()).toEqual(['s:2 project', 's:3 project', 's:4 live'])
  await quiet(3 * UNHEARD_READ_MS)
  expect(second.take()).toEqual([])
})

it('drops one Project the person lost and keeps the others', async () => {
  const first = tab(), second = tab()
  first.watch('s:a'); first.watch('s:b'); await settle(); second.watch('s:b'); await settle()
  first.take(); second.take()
  stream.say('denied', { key: 's:b' }); await settle()
  expect([first.take(), second.take()]).toEqual([['s:b denied'], ['s:b denied']])
  expect(open().map(connection => connection.watch)).toEqual([['s:a', 's:b']])
  stream.say('changed', { key: 's:a' }); expect(first.take()).toEqual(['s:a project'])
  // Shown again, it is asked for again.
  first.watch('s:b'); await settle()
  expect(stream.connections.at(-1)!.watch).toEqual(['s:a', 's:b'])
})

it('leaves the other tabs to ask for themselves when this one is refused', async () => {
  const first = tab(), second = tab()
  first.watch('s:a'); await settle(); first.take()
  vi.mocked(projectsApi.streamUpdates).mockRejectedValueOnce(new ApiRequestError('switched', 409))
  second.watch('s:b'); await settle(FEED_START_MS * 4)
  expect([first.take(), second.take()]).toEqual([['s:a denied'], ['s:b live']])
  expect(open().map(connection => connection.watch)).toEqual([['s:b']])
})

it('takes no part while the tab is hidden', async () => {
  const only = tab()
  only.watch('s:a'); await settle(); only.take()
  show('hidden')
  expect(open()).toHaveLength(0); expect(only.take()).toEqual(['s:a lost'])
  show('visible'); await settle()
  expect(open()).toHaveLength(1); expect(only.take()).toEqual(['s:a live'])
})

it('shares nothing between accounts, and ends with the session', async () => {
  const mine = tab(), other = tab('other'), unknown = tab(null)
  for (const item of [mine, other, unknown]) item.watch('s:a')
  await settle()
  expect(open()).toHaveLength(3)
  // Between tabs there are ids only.
  stream.say('changed', { key: 's:a', conversations: ['c1'] }); await settle()
  expect([...new Set(FakeBroadcastChannel.posted.flatMap(message => Object.keys(message as object)))].sort()).toEqual(['at', 'kind', 'tab', 'to', 'value', 'wants'])
  const heard = vi.fn()
  watchProject('s', 'z', { live: heard, changed: heard, lost: heard, unheard: heard, denied: heard }); await settle()
  const connection = stream.connections.at(-1)!
  expect(connection.watch).toEqual(['s:z']); expect(heard).toHaveBeenCalledTimes(1)
  clearSessionResidue(); await settle()
  expect(connection.signal?.aborted).toBe(true)
  connection.hear({ type: 'changed', space_id: 's', project_id: 'z', project: true, conversations: [] })
  expect(heard).toHaveBeenCalledTimes(1)
})
