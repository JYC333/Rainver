import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { hostInstallationAuthMethods, hostInstallationCliLoginAvailable, hostInstallationOptions, normalizeHostCapabilities } from '../src/modules/hosts/capabilities.js'
import { serverOpenCodeProvisioningStatus } from '../src/modules/hosts/serverOpenCodeProvisioner.js'

describe('host capability normalization', () => {
  it.each(['linux', 'darwin'] as const)('preserves the actual %s daemon workspace offer for conversation admission', async platform => {
    const daemonCapabilities = fileURLToPath(new URL('../../packages/host-daemon/src/capabilities.ts', import.meta.url))
    const { executionWorkspaceCapability } = await import(daemonCapabilities)
    const offered = executionWorkspaceCapability(platform)
    const current = normalizeHostCapabilities({ execution_workspaces: offered })
    expect(current.execution_workspaces).toEqual(offered)
    expect(current.execution_workspaces?.version).toBe(2)
  })

  it.each([1, 2])('ignores retired publication metadata %s without losing workspace readiness', publication => {
    const current = normalizeHostCapabilities({ execution_workspaces: { version: 2, reclaim: 4, publication } })
    expect(current.execution_workspaces).toEqual({ version: 2, reclaim: 4 })
  })

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('preserves additive workspace reclamation level %s', reclaim => {
    const offered = { version: 2, reclaim }
    expect(normalizeHostCapabilities({ execution_workspaces: offered }).execution_workspaces).toEqual(offered)
  })

  it.each([{ version: 3 }, { version: '2' }, {}])('refuses unsupported execution protocols %j', offered => {
    expect(normalizeHostCapabilities({ execution_workspaces: offered }).execution_workspaces).toBeUndefined()
  })

  it.each([
    { reclaim: 0, shared_review: 1, preserve_source: 1, lifecycle: 1 },
    { reclaim: 1.5, shared_review: 1, preserve_source: 1, lifecycle: 1 },
    { reclaim: 2147483648, shared_review: 1, preserve_source: 1, lifecycle: 1 },
    { reclaim: '7', shared_review: 1, preserve_source: 1, lifecycle: 1 },
    { reclaim: 7, shared_review: 2, preserve_source: 1, lifecycle: 1 },
    { reclaim: 7, shared_review: 1, preserve_source: 2, lifecycle: 1 },
    { reclaim: 7, shared_review: 1, preserve_source: 1, lifecycle: 2 },
  ])('keeps isolated execution and valid extensions when one extension is unknown: %j', extensions => {
    const current = normalizeHostCapabilities({ execution_workspaces: { version: 2, ...extensions } })
    const valid = Object.fromEntries(Object.entries(extensions).filter(([key, value]) => key === 'reclaim' ? value === 7 : value === 1))
    expect(current.execution_workspaces).toEqual({ version: 2, ...valid })
  })

  it('keeps modern generic ACP options and drops obsolete top-level option maps', () => {
    const current = normalizeHostCapabilities({
      runtimes: ['codex'], versions: { codex: '1.0' },
      installations: { codex_cli: [{
        id: 'own', version: '1.0', logged_in: true,
        options: { config_options: [{
          id: 'fast', name: 'Fast mode', category: 'model_config', description: null,
          type: 'boolean', current_value: true,
        }] },
      }] },
    })
    expect(hostInstallationOptions(current, 'codex_cli', 'own')).toEqual([
      expect.objectContaining({ id: 'fast', type: 'boolean', current_value: true }),
    ])

    expect(normalizeHostCapabilities({
      runtimes: ['codex'], versions: { codex: '1.0' },
      options: { codex: { models: [], current_model: 'old' } },
    }).installations).toEqual({})
  })

  it('keeps the marker of a login no Agent session can use, and only a literal true', () => {
    const report = (login_unshareable: unknown) => normalizeHostCapabilities({
      runtimes: [], versions: {}, installations: { opencode: [{ id: 'own', version: '2.5.1', logged_in: null, options: null, login_unshareable }] },
    }).installations.opencode![0]!
    expect(report(true)).toMatchObject({ logged_in: null, login_unshareable: true })
    expect(report('yes')).not.toHaveProperty('login_unshareable')
    expect(report(undefined)).not.toHaveProperty('login_unshareable')
  })

  it.each([['2.5.1', true], ['1.18.31', undefined]] as const)('reports on the Server Runtime status whether %s keeps its account from Agents', (version, login_unshareable) => {
    const status = serverOpenCodeProvisioningStatus('host-1', {
      state: 'ready', desired_version: version, installed_version: version, error: null, attempts: 1,
    } as Parameters<typeof serverOpenCodeProvisioningStatus>[1], {
      runtimes: [], versions: {}, installations: { opencode: [{ id: `managed:${version}`, version, logged_in: null, options: null, login_unshareable }] },
    })
    expect(status.native_account.login_unshareable).toBe(login_unshareable)
  })

  it('preserves ACP authentication methods and the separate managed CLI fallback', () => {
    const current = normalizeHostCapabilities({
      runtimes: [], versions: {}, installations: { acp_dynamic: [{
        id: 'managed:1', version: '1', logged_in: false,
        options: {
          config_options: [], session_available: false,
          auth_methods: [
            { id: 'browser', name: 'Browser', description: 'Web flow', type: 'agent', args: [], env: {} },
            { id: 'device', name: 'Device', description: null, type: 'terminal', args: ['login'], env: { MODE: 'device' } },
            // A method that is not `agent` or `terminal` is discarded.
            // Do not treat it as executable.
            { id: 'rainver_cli_login', name: 'CLI login', description: null, type: 'command', args: ['login'], env: {} },
          ],
          cli_login_available: true,
        },
      }] },
    })
    expect(hostInstallationAuthMethods(current, 'acp_dynamic', 'managed:1')).toEqual([
      expect.objectContaining({ id: 'browser', type: 'agent' }),
      expect.objectContaining({ id: 'device', type: 'terminal', args: ['login'], env: { MODE: 'device' } }),
    ])
    expect(hostInstallationCliLoginAvailable(current, 'acp_dynamic', 'managed:1')).toBe(true)
  })

  it('drops or shortens one over-long Agent option instead of refusing the whole report', () => {
    const long = (n: number) => 'x'.repeat(n)
    const current = normalizeHostCapabilities({
      runtimes: [], versions: {}, installations: { acp_dynamic: [{
        id: 'managed:1', version: '1', logged_in: true,
        options: {
          config_options: [
            { id: long(300), name: 'Too long an id', type: 'boolean', current_value: true },
            { id: 'verbose', name: 'Verbose', description: long(5000), category: long(200), type: 'boolean', current_value: false },
          ],
          auth_methods: [
            { id: 'device', name: 'Device', type: 'terminal', args: [long(3000)], env: {} },
            { id: 'browser', name: 'Browser', description: long(5000), type: 'agent', args: [], env: {} },
          ],
        },
      }] },
    })
    expect(hostInstallationOptions(current, 'acp_dynamic', 'managed:1')).toEqual([
      expect.objectContaining({ id: 'verbose', description: long(2000), category: null }),
    ])
    expect(hostInstallationAuthMethods(current, 'acp_dynamic', 'managed:1')).toEqual([
      expect.objectContaining({ id: 'browser', description: long(2000) }),
    ])
  })

  it('drops one over-long held account instead of refusing the whole report', () => {
    const current = normalizeHostCapabilities({
      runtimes: [], versions: {}, installations: { opencode: [{
        id: 'own', version: '1', logged_in: true,
        accounts: [
          { id: 'x'.repeat(300), kind: 'api' },
          { id: 'anthropic', kind: 'k'.repeat(100) },
          { id: 'openai', kind: 'api' },
        ],
      }] },
    })
    expect(current.installations.opencode?.[0]?.accounts).toEqual([{ id: 'openai', kind: 'api' }])
  })
})

it('gates read-only personal Host execution on its normalized capability, never an old or forged mechanism',async()=>{
 const {readOnlyWorkspaceHostRefusal:refuse}=await import('../src/modules/runs/workspaceAccessPolicy.js');
 const supported=normalizeHostCapabilities({workspace_read_only:{supported:true,mechanism:'bwrap-v1',reason:null}});
 expect(refuse('read','codex_cli','remote',supported)).toBeNull();
 expect(refuse('read','codex_cli','remote',normalizeHostCapabilities({}))).toMatch(/bubblewrap/);
 expect(refuse('read','claude_code','remote',normalizeHostCapabilities({workspace_read_only:{supported:true,mechanism:'native-prompt'}}))).toMatch(/bubblewrap/);
 expect(refuse('read','acp_antigravity_acp','remote',{workspace_read_only:{supported:false,mechanism:'bwrap-v1'}})).toMatch(/bubblewrap/);
 expect(refuse('write','codex_cli','remote',{})).toBeNull();
});

it('keeps native integration independent from the v2 worktree offer for rolling upgrades',()=>{
 const capabilities=normalizeHostCapabilities({runtimes:[],versions:{},installations:{},execution_workspaces:{version:2},native_workspace_integration:true});
 expect(capabilities.execution_workspaces).toEqual({version:2});expect(capabilities.native_workspace_integration).toBe(true);
 // An older Host makes no controlled-replay offer; a malformed one is not an offer.
 expect(capabilities.controlled_workspace_rebase).toBeUndefined();
 expect(normalizeHostCapabilities({runtimes:[],versions:{},controlled_workspace_rebase:'yes'}).controlled_workspace_rebase).toBeUndefined();
 expect(normalizeHostCapabilities({runtimes:[],versions:{},controlled_workspace_rebase:true}).controlled_workspace_rebase).toBe(true);
 expect(normalizeHostCapabilities({runtimes:[],versions:{},execution_workspaces:{version:2}}).execution_workspaces).toEqual({version:2});
});
