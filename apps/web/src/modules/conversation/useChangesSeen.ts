import { useRef } from 'react'

/** Counts how often something already known changed, by id. What is seen for the first time is no change. */
export function useChangesSeen(versions: Readonly<Record<string, unknown>>): number {
  const seen = useRef({ versions, changes: 0 })
  const { versions: before, changes } = seen.current
  if (before !== versions) {
    const moved = Object.keys(versions).some(id => id in before && before[id] !== versions[id])
    seen.current = { versions, changes: changes + Number(moved) }
  }
  return seen.current.changes
}
