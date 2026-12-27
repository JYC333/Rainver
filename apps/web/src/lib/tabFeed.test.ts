import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeBroadcastChannel as Channel } from '../test/broadcastChannel'
import { FEED_ANSWER_MS, FEED_ASK_MS, FEED_GONE_MS, FEED_START_HIDDEN_MS, FEED_START_MS, TabFeed } from './tabFeed'

const tabs: Tab[] = []
type Tab = { feed: TabFeed<string>; open: number; heard: string[]; asked: Array<{ wants: string[]; union: string[] }>; follows: number; channel: Channel }
function tab(name: string | null = 'account', answer?: (tab: Tab, asked?: { tab: string; wants: string[] }) => void): Tab {
  const self = { open: 0, heard: [], asked: [], follows: 0 } as unknown as Tab
  self.feed = new TabFeed<string>(name, {
    hold: () => { self.open += 1; return () => { self.open -= 1 } },
    heard: value => { self.heard.push(value) },
    follow: () => { self.follows += 1 },
    wanted: asked => { self.asked.push({ wants: asked?.wants ?? [], union: self.feed.wants().sort() }); answer?.(self, asked) },
  })
  self.channel = [...Channel.all].at(-1)!
  tabs.push(self)
  return self
}
const started = FEED_START_MS * 1.5 + 5
let visibility = 'visible'
const show = (state: 'visible' | 'hidden') => { visibility = state; document.dispatchEvent(new Event('visibilitychange')) }
const holders = (...some: Tab[]) => some.map(item => item.open)
const holding = (...some: Tab[]) => some.filter(item => item.open).length

beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal('BroadcastChannel', Channel); visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
})
afterEach(() => { for (const { feed } of tabs.splice(0)) feed.close(); Channel.reset(); vi.useRealTimers(); vi.unstubAllGlobals(); Reflect.deleteProperty(document, 'visibilityState') })

describe('one connection for the tabs of a browser', () => {
  it('is held by one tab, which the others hear', () => {
    const first = tab(), second = tab(), third = tab()
    first.feed.join(); vi.advanceTimersByTime(started)
    second.feed.join(); third.feed.join(); vi.advanceTimersByTime(started)
    expect(holders(first, second, third)).toEqual([1, 0, 0])
    first.feed.say('changed'); second.feed.say('not the holder'); vi.advanceTimersByTime(5)
    expect([first.heard, second.heard, third.heard]).toEqual([[], ['changed'], ['changed']])
    // Asking on is not a change of holder.
    vi.advanceTimersByTime(5 * FEED_ASK_MS)
    expect(holders(first, second, third)).toEqual([1, 0, 0])
    expect([second.follows, third.follows]).toEqual([1, 1])
  })

  it('is each tab\'s own without an account or BroadcastChannel, and never crosses accounts', () => {
    const unnamed = [tab(null), tab(null)]
    for (const item of unnamed) item.feed.join()
    expect(holders(...unnamed)).toEqual([1, 1])
    const other = tab('other account'), mine = tab()
    mine.feed.join(); other.feed.join(); vi.advanceTimersByTime(started)
    mine.feed.say('mine'); vi.advanceTimersByTime(5)
    expect(holders(mine, other)).toEqual([1, 1]); expect(other.heard).toEqual([])
    vi.stubGlobal('BroadcastChannel', undefined)
    const alone = tab()
    alone.feed.join()
    expect(alone.open).toBe(1); alone.feed.close(); expect(alone.open).toBe(0)
  })

  it('moves at once when the holder leaves, is closed or is frozen', () => {
    const first = tab(), second = tab(), third = tab()
    first.feed.join(); vi.advanceTimersByTime(started); second.feed.join(); vi.advanceTimersByTime(started)
    first.feed.leave(); vi.advanceTimersByTime(started)
    expect(holders(first, second)).toEqual([0, 1])
    first.feed.join(); third.feed.join(); vi.advanceTimersByTime(started)
    expect(holders(first, second, third)).toEqual([0, 1, 0])
    second.feed.close(); vi.advanceTimersByTime(started)
    expect(holding(first, second, third)).toBe(1); expect(second.open).toBe(0)
    // Every tab of this one jsdom document freezes together: nothing holds until it resumes.
    window.dispatchEvent(new Event('pagehide')); vi.advanceTimersByTime(FEED_ASK_MS)
    expect(holders(first, third)).toEqual([0, 0])
    window.dispatchEvent(new Event('pageshow')); vi.advanceTimersByTime(started)
    expect(holding(first, third)).toBe(1)
  })

  it('replaces a holder that died without a word, and the one that wakes up gives way', () => {
    const first = tab(), second = tab(), third = tab()
    first.feed.join(); vi.advanceTimersByTime(started); second.feed.join(); third.feed.join(); vi.advanceTimersByTime(started)
    first.channel.cut = true
    vi.advanceTimersByTime(FEED_ASK_MS + FEED_ANSWER_MS + 10)
    expect(holding(second, third)).toBe(1)
    first.channel.restore(); vi.advanceTimersByTime(10)
    expect(holding(first, second, third)).toBe(1); expect(first.open).toBe(0)
    const holder = second.open ? second : third
    holder.feed.say('after'); vi.advanceTimersByTime(5)
    expect(first.heard).toEqual(['after'])
  })

  it('keeps one of two tabs that claimed together', () => {
    const first = tab(), second = tab()
    first.channel.cut = second.channel.cut = true
    first.feed.join(); second.feed.join(); vi.advanceTimersByTime(started)
    expect(holders(first, second)).toEqual([1, 1])
    first.channel.cut = second.channel.cut = false
    first.feed.join() // Taking part already changes nothing.
    // Whichever is asked first says so, and the newer claim stays.
    const third = tab(); third.feed.join(); vi.advanceTimersByTime(started)
    expect(holding(first, second, third)).toBe(1)
  })

  it('leaves the start to a visible tab, and asks again when it returns to the foreground', () => {
    show('hidden')
    const hidden = tab(); hidden.feed.join(); vi.advanceTimersByTime(FEED_START_HIDDEN_MS - started - 5)
    expect(hidden.open).toBe(0)
    show('visible')
    const shown = tab(); shown.feed.join(); vi.advanceTimersByTime(started)
    expect(holders(hidden, shown)).toEqual([0, 1])
    show('hidden'); shown.channel.cut = true; show('visible')
    vi.advanceTimersByTime(FEED_START_HIDDEN_MS + 5)
    expect(hidden.open).toBe(1)
  })

  it('tells the holder what every member wants, across a change of holder', () => {
    const answer = (self: Tab, asked?: { tab: string; wants: string[] }) => { if (asked?.wants.length) self.feed.say(`ready ${asked.wants}`, asked.tab) }
    const first = tab('account', answer), second = tab('account', answer), third = tab('account', answer)
    first.feed.want(['a']); second.feed.want(['b']); third.feed.want(['b', 'c'])
    first.feed.join(); vi.advanceTimersByTime(started)
    expect(first.feed.wants()).toEqual(['a'])
    second.feed.join(); vi.advanceTimersByTime(started)
    expect(first.asked).toEqual([{ wants: ['b'], union: ['a', 'b'] }])
    expect(second.heard).toEqual(['ready b'])
    third.feed.join(); vi.advanceTimersByTime(started)
    expect(first.asked.at(-1)).toEqual({ wants: ['b', 'c'], union: ['a', 'b', 'c'] })
    // Only the tab that asked is answered.
    expect([second.heard, third.heard]).toEqual([['ready b'], ['ready b,c']])
    third.feed.want(['c']); vi.advanceTimersByTime(5)
    expect(first.asked.at(-1)).toEqual({ wants: [], union: ['a', 'b', 'c'] })
    third.feed.leave(); vi.advanceTimersByTime(5)
    expect(first.asked.at(-1)!.union).toEqual(['a', 'b'])
    third.feed.join(); vi.advanceTimersByTime(started)
    first.feed.leave(); vi.advanceTimersByTime(2 * started)
    const next = second.open ? second : third
    expect(next.open).toBe(1); expect(next.feed.wants().sort()).toEqual(['b', 'c'])
  })

  /** Asks since the last call, by who sent them. */
  const asks = () => (Channel.posted.splice(0) as { kind: string; tab: string }[]).filter(({ kind }) => kind === 'ask').map(({ tab }) => tab)

  it('keeps what a follower wants while the holder goes on talking and other tabs ask, without asking more often', () => {
    const first = tab(), second = tab(), third = tab()
    first.feed.want(['a']); second.feed.want(['b']); third.feed.want(['c'])
    first.feed.join(); vi.advanceTimersByTime(started); second.feed.join(); vi.advanceTimersByTime(started)
    // Each word, and each answer to the third tab, comes well before the second would ask next.
    const talk = (times: number) => { for (let n = 0; n < times; n += 1) { vi.advanceTimersByTime(4100); first.feed.say(`${n}`); expect(first.feed.wants()).toContain('b') } }
    asks(); talk(10)
    expect(asks()).toEqual(Array(Math.floor(41_000 / FEED_ASK_MS)).fill(second.feed.tab))
    third.feed.join(); vi.advanceTimersByTime(started)
    asks(); talk(20)
    const asked = asks()
    for (const { feed } of [second, third]) expect(asked.filter(tab => tab === feed.tab)).toHaveLength(Math.floor(82_000 / FEED_ASK_MS))
    expect(first.feed.wants()).toEqual(['a', 'b', 'c'])
    // Nothing had to be asked for anew.
    expect(first.asked).toHaveLength(2); expect(holders(first, second, third)).toEqual([1, 0, 0])
  })

  it('replaces a talkative holder as soon as a silent one, and forgets a crashed follower while it talks', () => {
    const first = tab(), second = tab(), third = tab()
    first.feed.want(['a']); second.feed.want(['b']); third.feed.want(['c'])
    first.feed.join(); vi.advanceTimersByTime(started); second.feed.join(); third.feed.join(); vi.advanceTimersByTime(started)
    const talk = (ms: number) => { for (let at = 0; at < ms; at += 1000) { first.feed.say(`${at}`); vi.advanceTimersByTime(1000) } }
    third.channel.cut = true; talk(FEED_GONE_MS)
    expect(first.feed.wants()).toEqual(['a', 'b']); expect(first.feed.member('c')).toBeUndefined()
    first.channel.cut = true; vi.advanceTimersByTime(FEED_ASK_MS + FEED_ANSWER_MS + 10)
    expect(second.open).toBe(1); expect(second.feed.wants()).toEqual(['b'])
  })

  it('has a follower that wants nothing ask after a silence only', () => {
    const first = tab(), second = tab()
    first.feed.join(); vi.advanceTimersByTime(started); second.feed.join(); vi.advanceTimersByTime(started)
    asks()
    for (let n = 0; n < 10; n += 1) { first.feed.say(`${n}`); vi.advanceTimersByTime(FEED_ASK_MS / 2) }
    expect(asks()).toEqual([])
    vi.advanceTimersByTime(3 * FEED_ASK_MS)
    expect(asks()).toHaveLength(3)
    // It wants something from now on, and says so at once and then on time.
    second.feed.want(['b'])
    for (let n = 0; n < 20; n += 1) { first.feed.say(`${n}`); vi.advanceTimersByTime(FEED_ASK_MS / 2) }
    expect(asks()).toHaveLength(1 + 10); expect(first.feed.wants()).toEqual(['b'])
  })

  it('forgets what a follower wanted that crashed, and takes it back when it asks again', () => {
    const first = tab(), second = tab(), third = tab()
    second.feed.want(['b']); third.feed.want(['c'])
    first.feed.join(); vi.advanceTimersByTime(started); second.feed.join(); third.feed.join(); vi.advanceTimersByTime(started)
    const wanting = (want: string) => { first.feed.say(want, first.feed.member(want)); vi.advanceTimersByTime(5) }
    wanting('b'); expect([second.heard, third.heard]).toEqual([['b'], []])
    second.channel.cut = true; vi.advanceTimersByTime(FEED_GONE_MS)
    expect(first.feed.member('b')).toBeUndefined(); expect(first.feed.wants()).toEqual(['c'])
    second.channel.restore(); first.asked = []; vi.advanceTimersByTime(2 * FEED_ASK_MS)
    const holder = first.open ? first : second
    expect(holder.asked[0]).toEqual({ wants: holder === first ? ['b'] : ['c'], union: ['b', 'c'] })
  })
})
