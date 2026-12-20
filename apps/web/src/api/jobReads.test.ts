import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiRequestError } from './transport'

const request = vi.hoisted(() => vi.fn())
vi.mock('./transport', async original => ({ ...(await original<typeof import('./transport')>()), request, get: (path: string, options: unknown) => request('GET', path, undefined, options) }))
const { systemCommandJoiningOwnActive } = await import('./jobReads')

const busy = (metadata: Record<string, unknown>) => new ApiRequestError('Another request for this is already in progress.', 409, 'operation_conflict',
  { error: { code: 'operation_conflict', message: 'Another request for this is already in progress.', metadata } })
const status = (state: string, extra: Record<string, unknown> = {}) => ({ id: 'cmd-1', space_id: 'space-2', kind: 'provider_plan_usage_refresh', job_id: 'j', status: state, error: null, result: null, created_at: '', updated_at: '', ...extra })

beforeEach(() => { vi.useFakeTimers(); request.mockReset() })
afterEach(() => vi.useRealTimers())

it('waits for my own active command of the same scope instead of failing, without resubmitting', async () => {
  request.mockRejectedValueOnce(busy({ code: 'system_command_busy', command_id: 'cmd-1' }))
    .mockResolvedValueOnce(status('dispatched'))
    .mockResolvedValueOnce(status('succeeded', { result: { provider_id: 'p1', windows: [] } }))
  const result = systemCommandJoiningOwnActive('POST', '/providers/p1/plan-usage', {}, 'Plan usage refresh', 'k', 60_000, { spaceId: 'space-2' })
  await vi.runAllTimersAsync()
  await expect(result).resolves.toEqual({ provider_id: 'p1', windows: [] })
  expect(request.mock.calls.filter(call => call[0] === 'POST')).toHaveLength(1)
  expect(request.mock.calls.slice(1).map(call => [call[0], call[1], call[3].spaceId])).toEqual([
    ['GET', '/system/commands/cmd-1', 'space-2'], ['GET', '/system/commands/cmd-1', 'space-2']])
})

it('surfaces the joined command failure, another person\'s busy command and other refusals as they are', async () => {
  request.mockRejectedValueOnce(busy({ code: 'system_command_busy', command_id: 'cmd-1' }))
    .mockResolvedValueOnce(status('failed', { error: { code: 'plan_usage_query_failed', detail: 'vendor down' } }))
  const failed = systemCommandJoiningOwnActive('POST', '/p', {}, 'Plan usage refresh', 'k', 60_000, { spaceId: 'space-2' })
  const settled = expect(failed).rejects.toThrow('Plan usage refresh did not complete: vendor down')
  await vi.runAllTimersAsync(); await settled
  request.mockRejectedValueOnce(busy({ code: 'system_command_busy' }))
  await expect(systemCommandJoiningOwnActive('POST', '/p', {}, 'Plan usage refresh')).rejects.toMatchObject({ status: 409 })
  request.mockRejectedValueOnce(new ApiRequestError('nope', 422, 'operation_invalid_input', { error: { metadata: { code: 'plan_usage_unsupported', command_id: 'x' } } }))
  await expect(systemCommandJoiningOwnActive('POST', '/p', {}, 'Plan usage refresh')).rejects.toMatchObject({ status: 422 })
  expect(request.mock.calls.filter(call => call[0] === 'GET')).toHaveLength(1)
})

it('after a joined command ended superseded, submits once more and joins a newer active command without further recovery', async () => {
  const superseded = vi.fn(() => true)
  request.mockRejectedValueOnce(busy({ code: 'system_command_busy', command_id: 'cmd-1' }))
    .mockResolvedValueOnce(status('succeeded', { result: { source_revision: 'rev:1' } }))
    .mockRejectedValueOnce(busy({ code: 'system_command_busy', command_id: 'cmd-2' }))
    .mockResolvedValueOnce(status('succeeded', { id: 'cmd-2', result: { source_revision: 'rev:3' } }))
  const result = systemCommandJoiningOwnActive('POST', '/p', {}, 'Plan usage refresh', 'k', 60_000, { spaceId: 'space-2' }, { superseded })
  await vi.runAllTimersAsync()
  await expect(result).resolves.toEqual({ source_revision: 'rev:3' })
  expect(superseded).toHaveBeenCalledTimes(1)
  const posts = request.mock.calls.filter(call => call[0] === 'POST')
  expect(posts).toHaveLength(2)
  expect(posts[1]![3]).toMatchObject({ spaceId: 'space-2' })
  expect(posts[1]![3].idempotencyKey).not.toBe('k')
})

it('never applies recovery to its own accepted command', async () => {
  const superseded = vi.fn(() => true)
  request.mockResolvedValueOnce({ status: 'succeeded', data: { id: 'cmd-1', job_id: null, space_id: 'space-2' } })
    .mockResolvedValueOnce(status('succeeded', { result: { source_revision: 'rev:9' } }))
  const result = systemCommandJoiningOwnActive('POST', '/p', {}, 'Plan usage refresh', 'k', 60_000, { spaceId: 'space-2' }, { superseded })
  await vi.runAllTimersAsync()
  await expect(result).resolves.toEqual({ source_revision: 'rev:9' })
  expect(superseded).not.toHaveBeenCalled()
  expect(request.mock.calls.filter(call => call[0] === 'POST')).toHaveLength(1)
})
