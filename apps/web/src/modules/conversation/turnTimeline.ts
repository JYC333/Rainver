import type { RoomMessage, RunTurn, TurnPart } from '../../types/api'

type TextPart = Extract<TurnPart, { type: 'text' }>

/** The parts of one turn shown at one place of the transcript. */
export type TurnSegment = {
  /** Stable while the turn grows and when its reply replaces it: named by the first part it holds. */
  id: string
  parts: TurnPart[]
}

/**
 * The visible messages a turn's work is placed among. A slot is a message's
 * position in the transcript; work in a slot follows that message, and slot
 * -1 is before the first loaded one.
 */
export type MessageTimeline = readonly { slot: number; at: number }[]

export function messageTimeline(messages: readonly RoomMessage[], hidden: (message: RoomMessage) => boolean = () => false): MessageTimeline {
  let latest = -Infinity
  return messages.flatMap((message, slot) => {
    if (hidden(message)) return []
    // The transcript's own order is authoritative; its times never run backwards here.
    latest = Math.max(latest, Date.parse(message.created_at) || -Infinity)
    return [{ slot, at: latest }]
  })
}

/** How many of these ascending times are at or before `at`. */
function countUntil<Item>(items: readonly Item[], time: (item: Item) => number, at: number): number {
  let low = 0
  let high = items.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (time(items[middle]!) <= at) low = middle + 1
    else high = middle
  }
  return low
}

/** The last visible message by then, or -1. */
function slotAt(timeline: MessageTimeline, at: number): number {
  return timeline[countUntil(timeline, entry => entry.at, at) - 1]?.slot ?? -1
}

/** The visible message a reply follows: its own bubble holds the work since then. */
export function slotBefore(timeline: MessageTimeline, slot: number): number {
  return timeline.filter(entry => entry.slot < slot).at(-1)?.slot ?? -1
}

const isText = (part: TurnPart): part is TextPart => part.type === 'text'

/** A fenced block or table cannot be read in two halves, so a cut inside one moves to its end. */
function blockSafeOffset(text: string, offset: number): number {
  let fence = ''
  let table = false
  let position = 0
  for (const line of text.split('\n')) {
    const row = line.trimStart().startsWith('|')
    if (!fence && position >= offset && !(row && table)) return position
    const end = position + line.length + 1
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1]
    // Inside an ordinary line the cut stays exactly where the later write began.
    if (!fence && !marker && !row && offset < end) return offset
    if (!fence) fence = marker ?? ''
    else if (marker?.startsWith(fence) && line.trim() === marker) fence = ''
    table = row
    position = end
  }
  return text.length
}

type PartTimes = { start: number; marks: { offset: number; at: number }[] }
const parsedTimes = new WeakMap<TurnPart, PartTimes>()

/** A part's times, parsed once: the transcript is placed again on every render. */
function timesOf(part: TurnPart): PartTimes {
  let times = parsedTimes.get(part)
  if (!times) {
    times = {
      start: Date.parse(part.started_at ?? ''),
      marks: isText(part) ? (part.marks ?? []).map(mark => ({ offset: mark.offset, at: Date.parse(mark.at) })) : [],
    }
    parsedTimes.set(part, times)
  }
  return times
}

/** Whether another Run's step started from `from` until just before `to`. */
type Interrupted = (from: number, to: number) => boolean

/** The first line from `offset` on that can open a piece of its own: neither blank nor indented under the line above. */
function nextLine(text: string, offset: number): number {
  let from = offset
  while (from < text.length && ((from > 0 && text[from - 1] !== '\n') || /\s/.test(text[from]!))) {
    const end = text.indexOf('\n', from)
    if (end < 0) return text.length
    from = end + 1
  }
  return from
}

type Piece = { slot: number; at: number; from: number; part: TurnPart }

/**
 * One text part, cut where a visible message arrived between its writes, and
 * at the next line where another Agent's step did.
 */
function textPieces(part: TextPart, timeline: MessageTimeline, interrupted?: Interrupted): Piece[] {
  const { start, marks } = timesOf(part)
  let slot = slotAt(timeline, start)
  const cuts = [{ slot, at: start, from: 0 }]
  for (const mark of marks) {
    const next = slotAt(timeline, mark.at)
    const message = next > slot
    if (!message && !interrupted?.(cuts.at(-1)!.at, mark.at)) continue
    const line = message ? mark.offset : nextLine(part.text, mark.offset)
    // The line being written goes on; a later message can still cut it.
    if (line >= part.text.length) continue
    const from = blockSafeOffset(part.text, line)
    if (from >= part.text.length) break
    slot = Math.max(slot, next)
    const at = marks[countUntil(marks, item => item.offset, from) - 1]!.at
    while (cuts.length > 1 && cuts.at(-1)!.from >= from) cuts.pop()
    // Two messages inside one block: the text after it belongs under the later one.
    if (from === cuts.at(-1)!.from) Object.assign(cuts.at(-1)!, { slot, at })
    else cuts.push({ slot, at, from })
  }
  return cuts.flatMap((cut, index) => {
    const text = part.text.slice(cut.from, cuts[index + 1]?.from)
    return text.trim() ? [{ ...cut, part: cuts.length === 1 ? part : { ...part, text } }] : []
  })
}

type PlacedPart = Omit<Piece, 'slot'> & { slot: number | null }

/**
 * Where every part of a turn goes, in the order the turn recorded them. A part
 * stays where it first appeared however often it is updated. A native
 * subagent's tools stay in its box. Parts without a time (older servers, live
 * deltas, the saved reply) follow the part before them, and `null` — the
 * turn's own card or reply — once nothing timed comes after them.
 */
function placeParts(parts: readonly TurnPart[], timeline: MessageTimeline, interrupted?: (part: TurnPart) => Interrupted | undefined): PlacedPart[] {
  const lastTimed = parts.reduce((last, part, index) => part.started_at ? index : last, -1)
  const subagents = new Map<string, { slot: number; at: number }>()
  let slot = -1
  let at = -Infinity
  return parts.flatMap<PlacedPart>((part, index) => {
    if (index > lastTimed) return [{ slot: null, at, from: 0, part }]
    if (part.type === 'tool_call' && part.details?.subagent_key) {
      const home = subagents.get(part.details.subagent_key)
      if (home) return [{ ...home, from: 0, part }]
    }
    const pieces = isText(part) && part.started_at ? textPieces(part, timeline, interrupted?.(part))
      : [{ slot: part.started_at ? slotAt(timeline, timesOf(part).start) : slot, at: part.started_at ? timesOf(part).start : at, from: 0, part }]
    // What a turn recorded later is never shown earlier.
    for (const piece of pieces) {
      slot = piece.slot = Math.max(slot, piece.slot)
      at = piece.at = Math.max(at, piece.at)
    }
    if (part.type === 'subagent') subagents.set(part.key, { slot, at })
    return pieces
  })
}

/** The slot of the turn's latest recorded work, or -1 when none is timed. */
export function latestWorkSlot(turn: RunTurn | undefined, timeline: MessageTimeline): number {
  return turn ? placeParts(turn.parts, timeline).reduce((last, item) => Math.max(last, item.slot ?? -1), -1) : -1
}

/** Where a turn's own bubble stands: the one place that carries its state, model and controls. */
export type TurnHome = {
  runId: string
  /** The parts a reader is shown; a hidden one takes no place and divides nothing. */
  parts: readonly TurnPart[]
} & (
  /** `holdsReply`: this is the saved reply, so its closing prose is read there whatever else happened meanwhile. */
  | { kind: 'reply'; slot: number; holdsReply: boolean }
  /** `closing`: the card stands after everything else in its slot, in ascending order of this number. */
  | { kind: 'card'; slot: number; closing?: number }
)

/** One stretch of a Run's consecutive work, or the place of its card. */
export type TurnRow = { runId: string; segment: TurnSegment } | { runId: string; segment?: undefined }

export type TranscriptWork = {
  /** What each Run's own card or reply holds. */
  own: Map<string, TurnSegment>
  /** What follows each message, in the order it happened. */
  rows: Map<number, TurnRow[]>
  /** The Runs whose cards close their slot, in reading order. */
  closing: string[]
}

type RunPart = PlacedPart & { runId: string; order: number }

function segmentOf(runId: string, items: readonly RunPart[]): TurnSegment {
  const parts: TurnPart[] = []
  for (const [index, item] of items.entries()) {
    const last = parts.at(-1)
    // Pieces of one text that nothing separates here are one text again.
    if (last && isText(last) && isText(item.part) && items[index - 1]!.part.index === item.part.index) {
      parts[parts.length - 1] = { ...last, text: last.text + item.part.text }
    } else parts.push(item.part)
  }
  return { id: `${runId}:${items[0] ? `${items[0].part.index}.${items[0].from}` : 'start'}`, parts }
}

/**
 * Places the work of every Run in one order: under the message it followed,
 * then by when it first appeared, whichever Agent did it. One Agent's
 * consecutive work is one row. A Run's card or reply holds the stretch next to
 * it and never pulls in work that another Agent's work separates from it, so a
 * step already on screen stays put when a reply arrives or the page reloads.
 */
export function placeTurns(homes: readonly TurnHome[], timeline: MessageTimeline): TranscriptWork {
  const starts = homes.flatMap(home => home.parts.flatMap(part => part.started_at ? [{ at: timesOf(part).start, runId: home.runId }] : []))
    .sort((a, b) => a.at - b.at)
  const slots = new Map<number, RunPart[]>()
  const held = new Map<string, RunPart[]>()
  for (const home of homes) {
    const reply = home.kind === 'reply' && home.holdsReply ? home.parts.filter(part => isText(part) && part.text.trim()).at(-1) : undefined
    const interrupted: Interrupted = (from, to) => {
      for (let index = countUntil(starts, item => item.at, from - 1); starts[index] && starts[index]!.at < to; index++) {
        if (starts[index]!.runId !== home.runId) return true
      }
      return false
    }
    const placed = placeParts(home.parts, timeline, part => part === reply ? undefined : interrupted)
      .map((item, order) => ({ ...item, runId: home.runId, order }))
    const own = placed.filter(item => item.slot === null)
    held.set(home.runId, own)
    let timed = placed.filter(item => item.slot !== null)
    if (reply && home.kind === 'reply' && !own.some(item => item.part.index === reply.index)) {
      const pieces = timed.filter(item => item.part.index === reply.index)
      const near = pieces.filter(item => item.slot! >= slotBefore(timeline, home.slot) && item.slot! <= home.slot)
      own.push(...near.length ? near : [{ ...pieces[0]!, from: 0, part: reply }])
      timed = timed.filter(item => near.length ? !near.includes(item) : item.part.index !== reply.index)
    }
    for (const item of timed) {
      const items = slots.get(item.slot!)
      if (items) items.push(item)
      else slots.set(item.slot!, [item])
    }
  }

  const replyAt = new Map(homes.flatMap(home => home.kind === 'reply' ? [[home.slot, home.runId] as const] : []))
  const replyAfter = new Map(homes.flatMap(home => home.kind === 'reply' ? [[slotBefore(timeline, home.slot), home.runId] as const] : []))
  const cards = new Map(homes.flatMap(home => home.kind === 'card' ? [[home.runId, home] as const] : []))
  const rows = new Map<number, TurnRow[]>()
  const closing: string[] = []
  const standing = new Set<string>()
  for (const [slot, items] of slots) {
    items.sort((a, b) => a.at - b.at || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : a.order - b.order))
    const groups: { runId: string; items: RunPart[] }[] = []
    for (const item of items) {
      const last = groups.at(-1)
      if (last?.runId === item.runId) last.items.push(item)
      else groups.push({ runId: item.runId, items: [item] })
    }
    // A reply holds what its Run did right after it and right before it.
    if (groups[0] && groups[0].runId === replyAt.get(slot)) held.get(groups[0].runId)!.push(...groups.shift()!.items)
    if (groups.length && groups.at(-1)!.runId === replyAfter.get(slot)) held.get(groups.at(-1)!.runId)!.push(...groups.pop()!.items)
    // A card holds its Run's last stretch; a closing one only while nothing but later closing cards follows.
    const placed: TurnRow[] = []
    const last: string[] = []
    const seen = new Set<string>()
    let rank = Infinity
    for (const { runId, items: stretch } of groups.reverse()) {
      const card = cards.get(runId)
      const own = card?.slot === slot && !seen.has(runId) && (card.closing ?? 0) <= rank
      seen.add(runId)
      rank = own ? card.closing ?? 0 : 0
      if (own) {
        standing.add(runId)
        held.get(runId)!.push(...stretch)
      }
      if (rank > 0) last.unshift(runId)
      else placed.unshift(own ? { runId } : { runId, segment: segmentOf(runId, stretch) })
    }
    rows.set(slot, placed)
    closing.push(...last)
  }
  // A card whose work all stands elsewhere follows its slot's work.
  for (const { runId, slot, closing: rank } of cards.values()) {
    if (standing.has(runId)) continue
    if (rank) closing.push(runId)
    else rows.set(slot, [...(rows.get(slot) ?? []), { runId }])
  }
  const own = new Map([...held].map(([runId, items]) => [runId, segmentOf(runId, items.sort((a, b) => a.order - b.order))] as const))
  return { own, rows, closing }
}
