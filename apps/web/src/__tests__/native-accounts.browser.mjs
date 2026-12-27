// Several accounts for one CLI on a Host, from the Host page to an Agent that names one, in the real pages.
// Every request is mocked; no account, Host, vendor or model is contacted.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, describe, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const shots = process.env.NATIVE_ACCOUNTS_SHOTS ?? '/tmp/rainver-native-accounts-shots'
const space = 'mine', now = '2026-12-20T12:00:00.000Z', WORK = 'own~aaaaaaaaaa', HOME = 'own~bbbbbbbbbb', OLD = 'own~dddddddddd', NEW = 'own~cccccccccc'
const definitions = [['claude_code', 'Claude Code'], ['codex_cli', 'Codex'], ['opencode', 'OpenCode'], ['acp_antigravity_acp', 'Antigravity']]
  .map(([runtime_key, display_name]) => ({ runtime_key, display_name, command: runtime_key, capability_probe: runtime_key, remote_eligible: true, reports_managed_cli_version: true, supports_runtime_native: true, supports_model_provider: true, provider_api: 'vendor' }))
const copy = (id, over = {}) => ({ id, version: '2.1.0', logged_in: true, login_unshareable: false, options: { config_options: [] }, reports_subscription_quota: true, ...over })
const account = (id, label, over = {}, state = {}) => copy(id, { native_account: { id: id.split('~')[1], label, disabled: false, ...state }, ...over })
const quota = (installation, email, used) => ({ host_id: 'desk', runtime_key: 'claude_code', installation, checked_at: now, quota: { available: true, session_pct: used, session_resets: null, week_pct: null, week_resets: null, error: null,
  account: { provider: 'anthropic', product: 'claude', account_id: installation.at(-1).repeat(64), organization_id: null }, account_display: { email, workspace_name: null } } })
const profile = { id: 'rp', space_id: space, agent_id: 'writer', name: 'Default', runtime_key: 'claude_code', backend_mode: 'runtime_native', execution_host_id: 'desk', workspace_location_id: null, workspace_mode: 'managed', runtime_installation: OLD,
  model: null, provider_binding: { state: 'unbound', provider_id: null, model: null }, runtime_config_json: {}, runtime_policy_json: {}, enabled: true, is_default: true, created_at: now, updated_at: now }

let server, browser, baseUrl
before(async () => {
  await mkdir(shots, { recursive: true })
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })

async function open({ locale, theme, width }) {
  const state = { commands: [], creates: [], logins: [], claude: [copy('own'), account(WORK, 'Work'), account(HOME, 'Home', { logged_in: false }), account(OLD, 'Former client with a long account name', {}, { disabled: true })] }
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block', hasTouch: width < 768, isMobile: width < 768 })
  await context.exposeBinding('__login', (_source, url) => { state.logins.push(url) })
  await context.addInitScript(({ locale, theme }) => {
    localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme)
    const real = window.fetch.bind(window)
    let stream = null
    window.__loginSays = event => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
    window.fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!url.includes('/login/stream')) return real(input, init)
      void window.__login(url)
      return Promise.resolve(new Response(new ReadableStream({ start(c) { stream = c; window.__loginSays({ type: 'prompt', prompt: { kind: 'authorize', url: 'https://claude.ai/oauth/authorize?code=true', accepts_code: true, loopback_url: null, problem: null } }) } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))
    }
  }, { locale, theme })
  const page = await context.newPage(), errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(10_000)
  await context.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = decodeURIComponent(url.pathname.replace('/api/v1', '')), method = request.method()
    const installations = { claude_code: state.claude, codex_cli: [copy('own')], opencode: [copy('own', { logged_in: null, login_unshareable: true, reports_subscription_quota: false })], acp_antigravity_acp: [copy('own', { logout_available: true }), account('own~eeeeeeeeee', 'Research', { logged_in: false, logout_available: true }, { identity_unconfirmed: true })] }
    const agent = { id: 'writer', space_id: space, project_id: null, created_by_user_id: 'u1', owner_user_id: 'u1', name: 'Writer', description: null, visibility: 'private', access_level: 'full', status: 'active', agent_kind: 'standard', current_version_id: 'v1', model: null, runtime_key: 'claude_code', can_manage: true, can_configure_runtime: true, created_at: now, updated_at: now }
    let data
    if (path === '/me') data = { id: 'u1', name: 'Tester', email: 'test@example.invalid', default_space_id: space, instance_role: 'member', is_instance_admin: false }
    else if (path === '/me/spaces') data = [{ id: space, name: 'My Space', type: 'personal', role: 'owner' }]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/hosts') data = { items: [{ id: 'desk', owner_user_id: 'u1', machine_id: 'm1', machine_name: 'Desk', environment_kind: 'linux_native', name: 'Desk workstation', kind: 'remote', status: 'online', last_heartbeat_at: now, platform: 'linux', arch: 'x64', daemon_version: '0.5.0', created_at: now, updated_at: now,
      capabilities_json: { runtimes: [], versions: {}, guided_login: 1, native_accounts: { protocol: 1, supported: true, runtimes: ['claude_code', 'codex_cli'], not_isolated: ['acp_antigravity_acp'] }, installations } }] }
    else if (path === '/hosts/runtime-definitions') data = { items: definitions }
    else if (path === '/hosts/execution-targets') data = { targets: [{ host_id: 'desk', host_name: 'Desk workstation', host_kind: 'remote', host_online: true, locations: [], managed_workspace_available: true,
      runtimes: definitions.slice(0, 2).map(d => ({ runtime_key: d.runtime_key, display_name: d.display_name, installations: installations[d.runtime_key] })) }] }
    else if (path === '/hosts/desk/usage') data = { items: [quota('own', 'machine@example.invalid', 12), quota(WORK, 'work@example.invalid', 64)] }
    else if (path === '/hosts/desk/cli-tools') data = { host_id: 'desk', host_state: 'online', can_manage: true, tools: [], operations: [] }
    else if (/^\/hosts\/desk\/installations\/claude_code\/.+\/accounts?$/.test(path) && method !== 'GET') {
      const body = method === 'DELETE' ? {} : request.postDataJSON(), id = path.split('/')[5]
      state.commands.push({ method, id, body })
      if (method === 'POST') state.claude = [...state.claude, account(NEW, body.label, { logged_in: false })]
      else if (method === 'DELETE') state.claude = state.claude.filter(entry => entry.id !== id)
      else state.claude = state.claude.map(entry => entry.id === id ? { ...entry, native_account: { ...entry.native_account, ...body } } : entry)
      return route.fulfill({ status: 202, json: { status: 'succeeded', data: { id: 'c1', space_id: space, host_id: 'desk', kind: 'runtime_account', job_id: 'j1', status: 'pending' } } })
    }
    else if (path === '/hosts/desk/commands/c1') data = { id: 'c1', space_id: space, host_id: 'desk', kind: 'runtime_account', job_id: 'j1', status: 'succeeded', error: null, created_at: now, updated_at: now, result: { host_id: 'desk', runtime_key: 'claude_code', ok: true, error: null, installation: null } }
    else if (path === '/agents/runtime-default') data = null
    else if (path === '/agents/runtime-default/target') data = { state: 'needs_repair', runtime_key: 'opencode', execution_host_id: null, runtime_installation: null, model_provider_id: null, model_name: null }
    else if (/^\/agents\/(new|writer)\/runtime-trials\/check$/.test(path)) data = { fingerprint: url.search, ready: true, cost: 'host_account', native_models: [], items: ['host', 'authorization', 'model'].map(stage => ({ stage, status: 'ok', reason: null })),
      source: { host_id: 'desk', host_name: 'Desk workstation', host_kind: 'remote', runtime_key: 'claude_code', runtime_name: 'Claude Code', runtime_version: '2.1.0', service_name: null, service_owned: null, model: null } }
    else if (path === '/actions/agent.create') { state.creates.push(request.postDataJSON()); data = { status: 'succeeded', data: { agent_id: 'writer', space_id: space } } }
    else if (path === '/agents/writer') data = agent
    else if (path === '/agents/writer/runtime-profiles') data = [profile]
    else if (path === '/agents/writer/versions') data = [{ id: 'v1', agent_id: 'writer', space_id: space, version_label: 'v1', system_prompt: 'Be concise.', prompt_provenance_json: null, risk_level: 'medium', max_run_time_seconds: 300, context_policy_json: {}, memory_policy_json: {}, capabilities_json: [], tool_permissions_json: {}, tool_policy_json: {}, output_policy_json: {}, schedule_config_json: {}, output_schema_json: {}, created_at: now }]
    else if (path === '/providers' || path === '/providers/vendors' || path === '/providers/presets' || path === '/network-profiles' || path === '/agent-roles' || path === '/skills/available' || /^\/agents\/writer\/(runs|proposals)$/.test(path)) data = []
    else if (path.endsWith('/attention')) data = { items: [], counts: { needs_you: 0, unread: 0 } }
    else data = { items: [], total: 0, limit: 100, offset: 0 }
    return route.fulfill({ json: data })
  })
  return { context, page, errors, state }
}

async function capture(page, name, locator) {
  if (locator) await locator.evaluate(element => element.scrollIntoView({ block: 'center' }))
  await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined))))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await page.getByText(/此页面出错了|This page encountered an error/).count(), 0, `${name}: the page crashed`)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${name}: horizontal overflow`)
  await page.screenshot({ path: `${shots}/${name}.png` })
}

const words = {
  en: { add: /^Add an account to own of Claude Code/, submit: 'Add account', name: 'Account name', login: /^Log in Client/, more: /^More for account Work/, disable: 'Disable', disabled: 'Disabled', remove: 'Remove', embedded: /keeps its accounts together/, shared: /no other account is used in its place/, agent: 'New Agent', accountOf: /Account “Work” on Desk workstation \(signed in\)/, installation: 'Runtime installation', create: 'Create agent', agentName: 'Name', change: 'Change Host or runtime', advanced: 'Advanced settings', uses: /Uses the CLI account own · Former client/, blocked: 'The chosen account cannot be used' },
  'zh-CN': { add: /^为 Desk workstation 上 Claude Code 的 own 添加账号/, submit: '添加账号', name: '账号名称', login: /^Log in Client/, more: /账号 Work 的更多操作/, disable: '停用', disabled: '已停用', remove: '移除', embedded: /将账号与自身会话保存在一起/, shared: /也不会改用其他账号/, agent: '新建 Agent', accountOf: /Desk workstation 的账号“Work”（已登录）/, installation: '引擎安装', create: '创建 Agent', agentName: '名称', change: '更改主机或引擎', advanced: '高级配置', uses: /使用 CLI 账号 own · Former client/, blocked: '所选账号无法使用' },
}

describe('added CLI accounts', { concurrency: 4 }, () => {
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 900, 1280]) {
    const tag = `${locale}-${theme}-${width}`, w = words[locale]
    test(tag, async () => {
      const { context, page, errors, state } = await open({ locale, theme, width })
      try {
        await page.goto(`${baseUrl}/spaces/${space}/command-center?host=desk&section=runtime`)
        const row = page.getByTestId('host-agent-desk-claude_code')
        await row.getByText('work@example.invalid').waitFor()
        await capture(page, `host-${tag}`, row)
        const embedded = page.getByTestId('host-agent-desk-opencode')
        await embedded.locator('summary').click()
        await embedded.getByText(w.embedded).waitFor()
        await capture(page, `host-limits-${tag}`, embedded)
        // An account kept from before this Host got a keyring the whole machine shares.
        const shared = page.getByTestId('host-agent-desk-acp_antigravity_acp')
        await shared.getByText(w.shared).waitFor()
        await capture(page, `host-not-isolated-${tag}`, shared)

        await row.getByRole('button', { name: w.add }).click()
        const dialog = page.getByRole('dialog')
        await dialog.getByLabel(w.name).fill('Client')
        await capture(page, `add-${tag}`)
        await dialog.getByRole('button', { name: w.submit, exact: true }).click()
        await dialog.waitFor({ state: 'hidden' })
        assert.deepEqual(state.commands, [{ method: 'POST', id: 'own', body: { label: 'Client' } }])
        await row.getByRole('button', { name: w.login }).click()
        await dialog.getByText(/own · Client/).waitFor()
        await capture(page, `login-${tag}`)
        assert.ok(decodeURIComponent(state.logins[0]).includes(`/claude_code/${NEW}/login/stream`), 'the login is the account\'s own')
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'hidden' })

        await row.getByRole('button', { name: w.more }).click()
        await capture(page, `menu-${tag}`)
        await page.getByRole('menuitem', { name: w.remove }).click()
        await dialog.getByRole('button', { name: w.remove, exact: true }).waitFor()
        await capture(page, `remove-${tag}`)
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'hidden' })
        assert.equal(state.commands.length, 1, 'opening a menu or leaving a question changes nothing')

        const work = page.locator(`[data-runtime-installation="${WORK}"]`)
        await work.getByRole('link', { name: /Work/ }).last().click()
        await page.waitForURL(`**/spaces/${space}/agents/new?**`)
        const card = page.getByTestId('new-agent-source')
        await card.getByText(w.accountOf).first().waitFor()
        await card.getByRole('button', { name: w.change, exact: true }).click()
        const field = card.getByRole('button', { name: w.installation }).or(card.getByRole('combobox', { name: w.installation })).first()
        await field.click()
        await page.getByRole('option', { name: /own · Work/ }).waitFor()
        await capture(page, `agent-choose-${tag}`)
        assert.equal(await page.getByRole('option', { name: /Former client/ }).isDisabled(), true)
        await page.getByRole('option', { name: /own · Work/ }).click()
        await page.getByLabel(w.agentName, { exact: true }).fill('Writer')
        await page.getByRole('button', { name: w.create, exact: true }).click()
        await page.waitForURL(`**/spaces/${space}/agents/writer`)
        assert.equal(state.creates[0].runtime.runtime_installation, WORK)

        // The Agent whose account was disabled keeps it, and its settings say why nothing runs.
        await page.goto(`${baseUrl}/spaces/${space}/agents/writer`)
        await page.getByText(w.uses).waitFor()
        await capture(page, `agent-overview-${tag}`, page.getByText(w.uses))
        await page.getByRole('tab', { name: w.advanced }).or(page.getByRole('button', { name: w.advanced, exact: true })).first().click()
        const blocked = page.getByText(w.blocked).first()
        await blocked.waitFor()
        await capture(page, `agent-blocked-${tag}`, blocked)
        assert.deepEqual(errors, [])
      } catch (error) { await page.screenshot({ path: `${shots}/error-${tag}.png` }); throw error } finally { await context.close() }
    })
  }
})
