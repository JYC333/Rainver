import { renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import type { Run } from '../../types/api'
import { run as fixture } from '../agent_work/fixtures.test-support'
import { workspaceChange } from '../runs/workspaceFixtures.test-support'
import { planTurnSummaries, useBusyChangeSets } from './turnWorkspacePresentation'

it.each(['running', 'queued', 'waiting_for_review'] as const)('marks a batch an earlier turn keeps as busy while a later %s Run shares it', status => {
  const shared = workspaceChange({ change_set_id: 'shared' })
  const runs: Record<string, Run> = {
    earlier: fixture({ id: 'earlier', status: 'succeeded', workspace_changes: [shared] }),
    later: fixture({ id: 'later', status, workspace_changes: [shared] }),
  }
  const plans = planTurnSummaries([{ anchorMessageId: 'first', runIds: ['earlier'] }, { anchorMessageId: 'second', runIds: ['later'] }], runs)
  expect([...plans.keys()]).toEqual(['first'])
  expect(plans.get('first')!.exclude.has('shared')).toBe(false)
  const { result, rerender } = renderHook(({ current }) => useBusyChangeSets(current), { initialProps: { current: runs } })
  expect([...result.current]).toEqual(['shared'])
  const first = result.current
  rerender({ current: { ...runs } })
  expect(result.current).toBe(first)
  rerender({ current: { ...runs, later: { ...runs.later!, status: 'succeeded' } } })
  expect(result.current.size).toBe(0)
})
