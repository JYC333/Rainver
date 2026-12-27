import { renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import { useSameValue } from './useSameValue'

it('gives the object it was first given while it says the same, and the new one once anything in it changed', () => {
  const roster = [{ id: 'writer', name: 'Writer' }, { id: 'checker', name: 'Checker' }]
  const { result, rerender } = renderHook(({ value }) => useSameValue<unknown>(value), { initialProps: { value: roster as unknown } })
  expect(result.current).toBe(roster)
  rerender({ value: structuredClone(roster) })
  expect(result.current).toBe(roster)
  const renamed = [roster[0]!, { id: 'checker', name: 'Reviewer' }]
  rerender({ value: renamed })
  expect(result.current).toBe(renamed)
  rerender({ value: undefined })
  expect(result.current).toBeUndefined()
  rerender({ value: structuredClone(roster) })
  expect(result.current).toEqual(roster)
})
