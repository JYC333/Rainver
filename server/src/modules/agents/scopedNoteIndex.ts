import { stableJsonStringify } from '../evolution/hash.js'
import { mergeIndexRanges } from './indexRanges.js'

type Range = [number, number]
type Entry = [receipt: string, proof: number]
export type NoteIndex = { entries: Entry[]; proofs: unknown[] }

/** Both arrays belong to one Session. Slots never move or change meaning,
 * even when another reader inherits a different proof of the same receipt. */
export function resolveNoteReferences(index: NoteIndex | null, references: unknown[]) {
  const ranges: Range[] = []
  for (const ref of references) {
    if (!Array.isArray(ref)) return null
    for (const range of ref) {
      if (!Array.isArray(range) || range.length !== 2) return null
      const [lo, hi] = range
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || lo > hi ||
          !Array.isArray(index?.entries) || hi >= index.entries.length) return null
      ranges.push([lo, hi])
    }
  }
  const result: Array<{ receipt: string; proof: unknown }> = []
  // Resolve overlapping histories once. Distinct versions of a receipt
  // still participate separately in the reader and Source checks.
  for (const [lo, hi] of mergeIndexRanges(ranges)) {
    for (let slot = lo; slot <= hi; slot++) {
      const entry = index?.entries[slot]
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' ||
          !Number.isInteger(entry[1]) || !Array.isArray(index?.proofs) ||
          entry[1] < 0 || entry[1] >= index.proofs.length) return null
      result.push({ receipt: entry[0], proof: index.proofs[entry[1]] })
    }
  }
  return result
}

/** Under the Session lock, append new facts and replace only this Run's
 * ranges. A failed merge (null) is evidence too, never a missing entry. */
export function indexNoteReferences(index: NoteIndex, record: Map<string, unknown>) {
  const proofs = new Map(index.proofs.map((proof, i) => [stableJsonStringify(proof), i]))
  const entries = new Map(index.entries.map((entry, i) => [JSON.stringify(entry), i]))
  const ranges: Range[] = []
  for (const [receipt, proof] of record) {
    const key = stableJsonStringify(proof)
    let id = proofs.get(key)
    if (id === undefined) {
      id = index.proofs.push(proof) - 1
      proofs.set(key, id)
    }
    const pair: Entry = [receipt, id]
    const slot = entries.get(JSON.stringify(pair)) ?? index.entries.push(pair) - 1
    ranges.push([slot, slot])
  }
  return mergeIndexRanges(ranges)
}
