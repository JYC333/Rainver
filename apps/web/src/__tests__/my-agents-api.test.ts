// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agentsApi, setSpaceContext } from '../api/client'
import { committedVersionId } from '../api/agents'

// My Agents is person-scoped: a browsed (possibly stale or not yet resolved) Space is never sent.
beforeEach(() => { setSpaceContext('browsed'); vi.stubGlobal('fetch', vi.fn()) })
afterEach(() => vi.unstubAllGlobals())

it('reads /me/agents with its filters and without the browsed Space', async () => {
  vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0, revision: 'empty' }), { headers: { 'Content-Type': 'application/json' } }))
  await agentsApi.listMine({ manage: 'manageable', source: 'plugin', limit: 50, offset: 0 })
  const [url, init] = vi.mocked(fetch).mock.calls[0]!
  expect(url).toBe('/api/v1/me/agents?manage=manageable&source=plugin&limit=50&offset=0')
  expect(new Headers(init!.headers).has('X-Rainver-Space-Id')).toBe(false)
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

it('marks a committed Profile or config command whose read back failed, without replaying the write', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce(json({ status: 'succeeded', data: { id: 'p1', agent_id: 'a1', profile_id: 'p1', space_id: 's1' } }))
    .mockResolvedValueOnce(json({ detail: 'unavailable' }, 503))
    .mockResolvedValueOnce(json({ status: 'succeeded', data: { id: 'a1', agent_id: 'a1', space_id: 's1', created_version_id: 'v2' } }))
    .mockResolvedValueOnce(json({ detail: 'unavailable' }, 503))
  await expect(agentsApi.updateRuntimeProfile('a1', 'p1', { model_name: 'm' })).rejects.toMatchObject({ commandSaved: true })
  await expect(agentsApi.updateConfig('a1', { system_prompt: 'x' })).rejects.toMatchObject({ commandSaved: true })
  expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['POST', 'GET', 'POST', 'GET'])
})

it('does not mark a refused command as saved', async () => {
  vi.mocked(fetch).mockResolvedValueOnce(json({ detail: 'conflict' }, 409))
  const error = await agentsApi.updateRuntimeProfile('a1', 'p1', { model_name: 'm' }).catch(err => err)
  expect(error).toMatchObject({ status: 409 })
  expect(error.commandSaved).toBeUndefined()
})

it('reads and writes a Project Assistant’s preferences on that Project', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce(json({ scope: 'project', project_id: 'proj-a' }))
    .mockResolvedValueOnce(json({ status: 'succeeded', data: { id: 'proj-a', space_id: 's1', project_id: 'proj-a' } }))
    .mockResolvedValueOnce(json({ scope: 'project', project_id: 'proj-a' }))
  await agentsApi.getAssistantSettings('proj-a')
  await agentsApi.updateAssistantSettings({ verbosity: 'concise' }, 'proj-a')
  const calls = vi.mocked(fetch).mock.calls
  expect(calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
    ['/api/v1/agents/default-assistant/settings?project_id=proj-a', 'GET'],
    ['/api/v1/actions/agent.assistant_settings.update', 'POST'],
    ['/api/v1/agents/default-assistant/settings?project_id=proj-a', 'GET'],
  ])
  expect(JSON.parse(String(calls[1]![1]?.body))).toEqual({ verbosity: 'concise', project_id: 'proj-a' })
})

it('names the version a definition command’s own transaction created, whatever its read back finds current', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce(json({ status: 'succeeded', data: { id: 'a1', agent_id: 'a1', space_id: 's1', created_version_id: 'v2' } }))
    .mockResolvedValueOnce(json({ id: 'a1', space_id: 's1', current_version_id: 'v3' }))
    .mockResolvedValueOnce(json({ status: 'succeeded', data: { id: 'a1', agent_id: 'a1', space_id: 's1', version_id: 'v1', created_version_id: 'v4' } }))
    .mockResolvedValueOnce(json({ detail: 'unavailable' }, 503))
  const saved = await agentsApi.updateConfig('a1', { system_prompt: 'x' })
  expect(saved.current_version_id).toBe('v3')
  expect(committedVersionId(saved, null)).toBe('v2')
  // A restore names its new version, not the restored source, also when only its read back failed.
  const error = await agentsApi.restoreVersion('a1', 'v1').catch(err => err)
  expect(error).toMatchObject({ commandSaved: true })
  expect(committedVersionId(undefined, error)).toBe('v4')
})

it('sends no read back after a receipt once the caller says it left, for every detail command', async () => {
  const receipt = { id: 'a1', agent_id: 'a1', space_id: 's1', profile_id: 'p1', created_version_id: 'v2', version_id: 'v1', project_id: null }
  vi.mocked(fetch).mockImplementation(async () => json({ status: 'succeeded', data: receipt }))
  const left = () => false
  const sends = [
    () => agentsApi.updateConfig('a1', { system_prompt: 'x' }, undefined, left),
    () => agentsApi.restoreVersion('a1', 'v1', undefined, left),
    () => agentsApi.update('a1', { status: 'disabled' }, undefined, left),
    () => agentsApi.updateRuntimeProfile('a1', 'p1', { model_name: 'm' }, undefined, left),
    () => agentsApi.createRuntimeProfile('a1', { name: 'P', runtime_key: 'opencode' } as never, undefined, left),
    () => agentsApi.updateAssistantSettings({ verbosity: 'concise' }, null, undefined, left),
  ]
  for (const send of sends) {
    const error = await send().catch(err => err)
    // Not a stale view to retry: nothing was read for a page that is gone.
    expect(error).toMatchObject({ readBackSkipped: true })
    expect(error.commandSaved).toBeUndefined()
  }
  expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(sends.map(() => 'POST'))
})

it('asks before the read back and reads when the caller is still there', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce(json({ status: 'succeeded', data: { id: 'a1', agent_id: 'a1', space_id: 's1', created_version_id: 'v2' } }))
    .mockResolvedValueOnce(json({ id: 'a1', space_id: 's1', current_version_id: 'v2' }))
  const asked = vi.fn(() => true)
  const saved = await agentsApi.updateConfig('a1', { system_prompt: 'x' }, undefined, asked)
  expect(asked).toHaveBeenCalledTimes(1)
  expect(committedVersionId(saved, null)).toBe('v2')
})

it('accepts a replayed definition receipt stored before receipts named their version', async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce(json({ status: 'succeeded', data: { id: 'a1', agent_id: 'a1', space_id: 's1' } }))
    .mockResolvedValueOnce(json({ id: 'a1', space_id: 's1', current_version_id: 'v2' }))
  const saved = await agentsApi.updateConfig('a1', { system_prompt: 'x' })
  expect(saved).not.toHaveProperty('created_version_id')
  expect(committedVersionId(saved, null)).toBeNull()
})
