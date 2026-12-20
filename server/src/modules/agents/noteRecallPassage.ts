import { mergeIndexRanges } from './indexRanges.js'

/**
 * Where in one Note automatic recall looks (`noteRecall.ts`). Pure: it sees the
 * Note's text and the topic terms only, never a reader, and decides nothing
 * about release. The caller still reads the chosen span through the Note's
 * own gate and verifies every excerpt against the released text.
 *
 * The text is cut into units: a paragraph (one line), or — when a paragraph is
 * longer than `UNIT_TARGET` — each of its sentences. A unit scores the topic
 * terms it covers, each weighted by how rare it is among the Note's units, so a
 * word repeated throughout the Note (or a generic one appearing once beside an
 * unrelated remark) cannot outweigh a unit that covers more of the topic.
 * The best unit seeds the first excerpt; other units scoring at least half as
 * well seed further excerpts, so evidence split across a long Note can arrive
 * together. Such a unit right before or after another seed (say, the next
 * paragraph naming the same subject) joins that seed's excerpt instead of being
 * dropped; it still takes one of the `maxExcerpts` seed places, so a word
 * shared by every paragraph cannot chain the whole Note together.
 *
 * An excerpt grows only by the neighbouring units its text depends on, never
 * merely to spend the budget: the rest of a hard-cut sentence; a sentence of the
 * same paragraph that also holds a topic term; the unit before
 * one that opens by referring back (`这`, `该`, `this`, `however`, …); a
 * following unit that opens with a reason, condition, limit, contrast, next step
 * or back-reference (`因为`, `仅`, `除非`, `but`, `only`, `next`, …); a heading
 * paragraph directly above; and the body after a heading or a `:` lead-in. A
 * unit that opens by naming its subject — a topic term, or the same name its
 * neighbour opens with (`AmberSignal 仅适用于…`) — is judged by what follows
 * that name, in both directions.
 * Every growth step keeps all excerpts within the shared text budget, the
 * primary excerpt growing first. Unrelated text around a hit stays out.
 *
 * A sentence longer than `UNIT_TARGET` is hard-cut, but never inside a topic
 * term, a surrogate pair or a combining sequence: a term on an unpunctuated
 * run is found wherever it falls.
 */

const UNIT_TARGET = 240
const SECONDARY_SCORE_RATIO = 0.5
const SENTENCE_END = /[。！？；!?;]+["'”’」』)）]*|\.(?=\s)/gu

export interface RecallExcerpt { start: number; end: number }

export interface RecallPassagePlan {
  /** Disjoint ranges of the text in reading order, together within the budget. */
  excerpts: RecallExcerpt[]
  /** Index into `excerpts` of the range holding the best-scoring unit. */
  primary: number
  /** False when no unit holds a term: one range from the start, as before. */
  matched: boolean
  /** The best-scoring unit (inside the primary range); the primary range itself when nothing matched. */
  seed: RecallExcerpt
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff
/** Never split a surrogate pair: move a cut that would back to the pair's start. */
function snap(text: string, at: number) {
  return at > 0 && at < text.length && isLow(text.charCodeAt(at)) && isHigh(text.charCodeAt(at - 1)) ? at - 1 : at
}

/** Joins a character to the one before it: a mark, a joiner or variation selector, or after a zero-width joiner. */
const JOINS = /^[\p{M}\u200c\u200d\ufe00-\ufe0f]/u
/**
 * Where to hard-cut a run that starts at `from` near `at`: moved back to the start of any term occurrence the cut
 * would split and off a surrogate pair or a combining sequence, but always past `from`.
 */
function hardCut(text: string, lower: string | null, from: number, at: number, terms: string[]) {
  for (let moved = true; moved;) {
    moved = false
    const shifted = snap(text, at)
    if (shifted > from && shifted < at) { at = shifted; moved = true }
    if (at > from + 1 && (JOINS.test(text.slice(at, at + 2)) || text.charCodeAt(at - 1) === 0x200d)) { at -= 1; moved = true; continue }
    for (const term of terms) {
      for (let p = Math.max(from + 1, at - term.length + 1); p < at; p += 1) {
        if (lower ? lower.startsWith(term, p) : text.slice(p, p + term.length).toLowerCase() === term) { at = p; moved = true; break }
      }
    }
  }
  return at
}

/** A unit, with the paragraph and sentence it belongs to (hard-cut pieces of one sentence share `sentence`). */
export interface RecallUnit extends RecallExcerpt { paragraph: number; sentence: number }

/**
 * Paragraph units, long paragraphs cut into their sentences (hard-cut only when one sentence is too long, and then
 * never inside one of the lower-case `terms`).
 */
export function recallUnits(text: string, terms: string[] = []): RecallUnit[] {
  const units: RecallUnit[] = []
  // Offsets carry over to the lower-cased text unless lower-casing changed a length.
  const folded = terms.length ? text.toLowerCase() : text
  const lower = folded.length === text.length ? folded : null
  const paragraph = /[^\n]+/g
  let paragraphs = 0, sentences = 0
  for (let line = paragraph.exec(text); line; line = paragraph.exec(text)) {
    const start = line.index, end = start + line[0].length
    if (!line[0].trim()) continue
    const p = paragraphs++
    if (end - start <= UNIT_TARGET) { units.push({ start, end, paragraph: p, sentence: sentences++ }); continue }
    const bounds: RecallExcerpt[] = []
    let from = start
    SENTENCE_END.lastIndex = 0
    for (let mark = SENTENCE_END.exec(line[0]); mark; mark = SENTENCE_END.exec(line[0])) {
      const to = start + mark.index + mark[0].length
      if (to > from) bounds.push({ start: from, end: to })
      from = to
    }
    if (from < end) bounds.push({ start: from, end })
    for (const sentence of bounds) {
      if (!text.slice(sentence.start, sentence.end).trim()) continue
      const id = sentences++
      for (let s = sentence.start; s < sentence.end;) {
        const e = s + UNIT_TARGET >= sentence.end ? sentence.end : Math.max(s + 1, hardCut(text, lower, s, s + UNIT_TARGET, terms))
        units.push({ start: s, end: e, paragraph: p, sentence: id })
        s = e
      }
    }
  }
  return units
}

function span(ranges: Array<[number, number]>, units: RecallExcerpt[]) {
  const merged = mergeIndexRanges(ranges)
  return merged.reduce((sum, [lo, hi]) => sum + units[hi]!.end - units[lo]!.start, 0)
}

/** Opens by pointing back at what precedes it: a pronoun, demonstrative or connective. */
const REFERS_BACK = /^(?:这|那|该|此|其|它|他们|她们|上述|前述|以上|两者|二者|前者|后者|因此|所以|于是|因而|但|不过|然而|而且|并且|同时|另外|此外|否则|对此|为此|(?:this|that|these|those|it|its|they|their|such|both|so|thus|therefore|hence|however|but|also|otherwise|instead|the former|the latter)\b)/iu
/** Opens by qualifying what precedes it: a reason, condition, limit, exception, caveat or next step. */
const QUALIFIES = /^(?:因为|由于|原因|理由|为了|以便|以免|避免|仅|只|除非|除了|如果|若|假如|前提|条件|例外|注意|接下来|然后|随后|之后|下一步|(?:because|since|as long as|so that|only|unless|except|if|provided|when|while|note|next|then|after that)\b)/iu
const LIST_ITEM = /^(?:[-*+•]|\d+[.)、])\s/u
const HEADING_MAX = 80

/** A unit's text without leading space, quotes, Markdown markers or list bullets. */
function lead(text: string) {
  return text.trimStart().replace(LIST_ITEM, '').replace(/^[#>\s"'“‘「『(（*_]+/u, '')
}

/** A leading name: a run of letters, digits and joiners up to the first space or punctuation. */
const LEADING_NAME = /^[\p{L}\p{N}][\p{L}\p{N}_.\-]*/u
/** Leading words that are not a subject's name, so a shared one never hides the next word. */
const NOT_A_NAME = /^(?:a|an|the|we|i|you|he|she|our|my|your|in|on|at|for|to|of|and|or|with|from|by)$/iu

/**
 * The opening of unit text `opening` after the subject it names: a leading topic term, or the same leading name
 * as `neighbour`'s opening. Null when it opens with neither.
 */
function afterSubject(opening: string, neighbour: string, terms: string[]) {
  const lower = opening.toLowerCase()
  const term = terms.filter(t => lower.startsWith(t)).sort((a, b) => b.length - a.length)[0]
  let cut = term?.length ?? 0
  if (!cut) {
    const name = LEADING_NAME.exec(opening)?.[0]
    if (!name || NOT_A_NAME.test(name) || LEADING_NAME.exec(neighbour)?.[0]?.toLowerCase() !== name.toLowerCase()) return null
    cut = name.length
  }
  return opening.slice(cut).replace(/^[\s,，:：、的]+/u, '')
}

/** Planned growth from a seed run: only into neighbouring units its text depends on. */
function dependsOn(text: string, units: RecallUnit[], relevant: (index: number) => boolean, terms: string[]) {
  const body = (i: number) => text.slice(units[i]!.start, units[i]!.end)
  /** Whether unit `i`, beside unit `neighbour`, opens with a pattern — directly or after naming its subject. */
  const opens = (i: number, neighbour: number, patterns: RegExp[]) => {
    const opening = lead(body(i))
    const rest = afterSubject(opening, lead(body(neighbour)), terms)
    return patterns.some(pattern => pattern.test(opening) || (rest !== null && pattern.test(rest)))
  }
  const whole = (i: number) => units[i - 1]?.paragraph !== units[i]!.paragraph && units[i + 1]?.paragraph !== units[i]!.paragraph
  const heading = (i: number) => {
    const line = body(i).trim()
    if (!whole(i) || line.length > HEADING_MAX) return false
    return /^#{1,6}\s/u.test(line) || (!LIST_ITEM.test(line) && (/[:：]$/u.test(line) || !/[。！？；.!?;]/u.test(line)))
  }
  const introduces = (i: number) => heading(i) || /[:：]$/u.test(body(i).trimEnd())
  return {
    /** Whether the run ending at unit `hi` should take unit `hi + 1`. */
    forward(hi: number) {
      const next = hi + 1
      if (next >= units.length) return false
      if (units[next]!.sentence === units[hi]!.sentence) return true
      if (introduces(hi)) return true
      if (units[next]!.paragraph === units[hi]!.paragraph && relevant(next)) return true
      return opens(next, hi, [REFERS_BACK, QUALIFIES])
    },
    /** Whether the run starting at unit `lo` should take unit `lo - 1`. */
    backward(lo: number) {
      const previous = lo - 1
      if (previous < 0) return false
      if (units[previous]!.sentence === units[lo]!.sentence) return true
      if (units[previous]!.paragraph !== units[lo]!.paragraph) { if (heading(previous)) return true }
      else if (relevant(previous)) return true
      return opens(lo, previous, [REFERS_BACK])
    },
  }
}

/**
 * Choose up to `maxExcerpts` ranges of `text` whose lengths sum to at most
 * `budget`, around the units that best cover `terms` (lower-case). Ranges never
 * overlap or touch, and cover whole units: the seeds plus the neighbouring units
 * they depend on.
 */
export function planRecallPassage(text: string, terms: string[], budget: number, maxExcerpts: number): RecallPassagePlan {
  const topics = [...new Set(terms.filter(Boolean))]
  const units = recallUnits(text, topics)
  const lowered = units.map(unit => text.slice(unit.start, unit.end).toLowerCase())
  const weight = new Map<string, number>()
  for (const term of topics) {
    const df = lowered.filter(unit => unit.includes(term)).length
    if (df > 0) weight.set(term, 1 / df)
  }
  const scored = lowered.map((unit, index) => {
    let score = 0, covered = 0
    for (const [term, w] of weight) if (unit.includes(term)) { score += w; covered += 1 }
    return { index, score, covered }
  }).filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.covered - a.covered || a.index - b.index)
  if (!scored.length || budget <= 0) {
    const opening = { start: 0, end: snap(text, Math.min(text.length, Math.max(0, budget))) }
    return { excerpts: [opening], primary: 0, matched: false, seed: { ...opening } }
  }

  const best = scored[0]!.score
  const seeds: Array<[number, number]> = []
  let placed = 0
  for (const { index, score } of scored) {
    if (seeds.length + placed >= maxExcerpts || score < best * SECONDARY_SCORE_RATIO) break
    // A qualifying unit beside a seed (the next paragraph on the same subject) joins that seed's run.
    const beside = seeds.findIndex(([lo, hi]) => index >= lo - 1 && index <= hi + 1)
    const run: [number, number] = beside < 0 ? [index, index]
      : [Math.min(seeds[beside]![0], index), Math.max(seeds[beside]![1], index)]
    const next = beside < 0 ? [...seeds, run] : seeds.map((other, j) => j === beside ? run : other)
    if (span(next, units) > budget) continue
    if (beside < 0) seeds.push(run)
    else { seeds[beside] = run; placed += 1 }
  }
  // Each seed in rank order takes the units it depends on, following text first, while everything fits.
  const matching = new Set(scored.map(entry => entry.index))
  const depends = dependsOn(text, units, index => matching.has(index), topics)
  for (let i = 0; i < seeds.length; i += 1) {
    for (let grew = true; grew;) {
      grew = false
      for (const forward of [true, false]) {
        const [lo, hi] = seeds[i]!
        if (forward ? !depends.forward(hi) : !depends.backward(lo)) continue
        const run: [number, number] = forward ? [lo, hi + 1] : [lo - 1, hi]
        const trial = seeds.map((other, j) => j === i ? run : other)
        if (span(trial, units) <= budget) { seeds[i] = run; grew = true }
      }
    }
  }
  const primarySeed = scored[0]!.index
  const runs = mergeIndexRanges(seeds)
  const excerpts = runs.map(([lo, hi]) => ({ start: units[lo]!.start, end: units[hi]!.end }))
  const primary = Math.max(0, runs.findIndex(([lo, hi]) => primarySeed >= lo && primarySeed <= hi))
  const seed = units[primarySeed]!
  return { excerpts, primary, matched: true, seed: { start: seed.start, end: seed.end } }
}

export interface PlannedExcerpt extends RecallExcerpt { primary: boolean }

/**
 * The excerpts of `plan` one gated read can release whole, and that read's span (first start to last end).
 * `releasedEnd(offset, limit)` is where the gate ends a read of the same Note version (`notePassageRange`): it can
 * stop before `offset + limit` when block spans or escaped text run out of room. Excerpts give way — far ones while
 * the span exceeds `spanLimit`, then the ones after the primary, then before it — so the primary is never lost to a
 * secondary. A primary the gate still cuts ends where the gate does, starting at its best unit if the cut would
 * otherwise lose that unit.
 */
export function fitRecallRead(plan: RecallPassagePlan, spanLimit: number,
  releasedEnd: (offset: number, limit: number) => number): PlannedExcerpt[] {
  let planned = plan.excerpts.map((range, index) => ({ ...range, primary: index === plan.primary }))
  while (planned.length > 1) {
    const first = planned[0]!, last = planned[planned.length - 1]!
    const main = planned.find(range => range.primary)!
    let drop: PlannedExcerpt
    if (last.end - first.start > spanLimit) drop = main.start - first.start > last.end - main.end ? first : last
    else if (releasedEnd(first.start, last.end - first.start) >= last.end) return planned
    else drop = last.primary ? first : last
    planned = planned.filter(range => range !== drop)
  }
  const main = { ...planned[0]! }
  let end = releasedEnd(main.start, main.end - main.start)
  if (end < plan.seed.end && plan.seed.start > main.start) {
    main.start = plan.seed.start
    end = releasedEnd(main.start, main.end - main.start)
  }
  main.end = Math.max(main.start, Math.min(main.end, end))
  return [main]
}
