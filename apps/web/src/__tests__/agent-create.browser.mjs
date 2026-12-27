// From a signed-in Host or an empty Space to the first message of a new Agent, in the real pages.
// Every request is mocked; no account, service, Host or model is contacted.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const shots = process.env.AGENT_CREATE_SHOTS ?? '/tmp/rainver-agent-create-shots'
const now = '2026-12-14T12:00:00.000Z', mine = 'mine', team = 'team'
const definitions = [['opencode', 'OpenCode', true, 'vendor'], ['codex_cli', 'Codex', true, 'openai_compatible']]
  .map(([runtime_key, display_name, supports_model_provider, provider_api]) => ({ runtime_key, display_name, command: runtime_key, capability_probe: runtime_key, remote_eligible: true, reports_managed_cli_version: true, supports_runtime_native: true, supports_model_provider, provider_api }))
const copies = (signedIn, opencode = '2.0.1') => ({ opencode: { id: `managed:${opencode}`, version: opencode, runtime_version: opencode, logged_in: null, login_unshareable: true }, codex_cli: { id: 'managed:1.1.8', version: '1.1.8', runtime_version: '0.160.0', logged_in: signedIn } })
const target = (host_id, host_name, host_kind, keys, signedIn, opencode) => ({ host_id, host_name, host_kind, host_online: true, locations: [], managed_workspace_available: true,
  runtimes: definitions.filter(d => keys.includes(d.runtime_key)).map(d => ({ runtime_key: d.runtime_key, display_name: d.display_name, installations: [{ login_unshareable: false, ...copies(signedIn, opencode)[d.runtime_key], native_model_count: d.runtime_key === 'opencode' ? 1 : null }] })) })
const service = (id, name, space) => ({ id, name, provider_type: 'openai_compatible', base_url: 'https://service.invalid/v1', enabled: true, grant_enabled: true, manageable: true, is_default: false, has_api_key: true, default_model: 'model-one', available_models: ['model-one', 'model-two'], claude_compatible_base_url: null, openai_compatible_base_url: 'https://service.invalid/v1', has_subscription: false, deployment: 'cloud', owner_user_id: 'u1', owner_space_id: space, space_id: space, config_json: {}, created_at: now, updated_at: now })
const role = { id: 'reader', key: 'reader', name: 'Careful Reader', description: 'Reads a text and names its weakest claim.', status: 'published', source_plugin_id: null, current_version_id: 'rv1', created_at: now, updated_at: now }
const roleVersion = { id: 'rv1', role_id: 'reader', version: 1, context_policy_json: {}, memory_policy_json: {}, output_policy_json: {}, tool_policy_json: {}, schedule_defaults_json: {}, execution_constraints: { risk_level: 'low' }, created_at: now }
const project = { id: 'atlas', space_id: team, name: 'Atlas research', status: 'active', current_user_can_read: true, current_user_can_write: true }
const sibling = { ...project, id: 'borealis', name: 'Borealis notes' }
const room = { id: 'main', space_id: team, project_id: 'atlas', project_folder_id: null, created_by_user_id: 'u1', title: 'Project conversation', status: 'active', created_at: now, updated_at: now, archived_at: null, is_mainline: true, roster_revision: 1 }

let server, browser, baseUrl
before(async () => {
  await mkdir(shots, { recursive: true })
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })

const presetOf = state => ({ ...state.preset, runtime_key: 'opencode', execution_host_id: 'srv', model_provider_id: null, model_name: null })

async function open({ locale, theme, width }) {
  // What the synthetic server holds and was asked for.
  const state = { signedIn: false, services: { [mine]: [], [team]: [service('shared', 'Team Gateway', team)] }, answers: [], trialAnswers: [], creates: [], agents: new Map(), trials: [], sends: [], added: [],
    // The copy the Server Host reports, and what the Space's default would bind right now: during an upgrade they differ.
    reported: '2.0.1', preset: { state: 'ready', runtime_installation: 'managed:2.0.1' }, trialRuns: false, left: [] }
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block', hasTouch: width < 768, isMobile: width < 768 })
  await context.addInitScript(({ locale, theme }) => {
    localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme)
    const real = window.fetch.bind(window)
    let stream = null
    window.__loginSays = event => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
    window.fetch = (input, init) => String(input instanceof Request ? input.url : input).includes('/login/stream')
      ? Promise.resolve(new Response(new ReadableStream({ start(c) { stream = c; window.__loginSays({ type: 'prompt', prompt: { kind: 'device_code', url: 'https://auth.openai.com/codex/device', user_code: 'TEST-12345' } }) } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))
      : real(input, init)
  }, { locale, theme })
  const page = await context.newPage(), errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(10_000)
  await context.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api/v1', ''), method = request.method()
    const space = request.headers()['x-rainver-space-id']
    // Where the server places what is not created yet, whatever Space is on screen.
    const placed = url.searchParams.get('project_id') ? team : mine
    const host = { id: 'desk', owner_user_id: 'u1', machine_id: 'm1', machine_name: 'Desk', environment_kind: 'linux_native', name: 'Desk workstation', kind: 'remote', status: 'online', last_heartbeat_at: now, platform: 'linux', arch: 'x64', daemon_version: '0.4.11', created_at: now, updated_at: now,
      capabilities_json: { runtimes: [], guided_login: 1, installations: Object.fromEntries(Object.entries(copies(state.signedIn)).map(([key, copy]) => [key, [{ ...copy, options: { config_options: [] } }]])) } }
    const agent = state.agents.get(path.split('/')[2])
    let data
    if (path === '/me') data = { id: 'u1', name: 'Tester', email: 'test@example.invalid', default_space_id: mine, instance_role: 'member', is_instance_admin: false }
    else if (path === '/me/spaces') data = [{ id: mine, name: 'My Space', type: 'personal', role: 'owner' }, { id: team, name: 'Team Space', type: 'team', role: 'member' }]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/agents/runtime-default') data = null
    else if (path === '/agents/runtime-default/target') data = presetOf(state)
    else if (path === '/agent-roles') data = [role]
    else if (path === '/agent-roles/reader') data = role
    else if (path === '/agent-roles/reader/versions/rv1') data = roleVersion
    else if (path === '/projects') data = space === team ? { items: [project, sibling], total: 2, limit: 100, offset: 0 } : { items: [], total: 0, limit: 100, offset: 0 }
    else if (path === '/projects/atlas') data = project
    else if (path === '/projects/borealis') data = sibling
    else if (path === '/projects/atlas/overview') data = { project, brief: null, attention: [] }
    else if (path === '/projects/atlas/agents') data = { items: [], total: 0, limit: 50, offset: 0, viewer_can_write: true }
    else if (path === '/projects/atlas/agent-candidates') data = { items: [...state.agents.values()].map(a => ({ agent_id: a.id, name: a.name, description: null, visibility: 'private', private: true, linked: false })), total: state.agents.size, limit: 50, offset: 0 }
    else if (path === '/projects/atlas/mainline-room') data = { room, joined: true, viewer_can_write: true }
    else if (path === '/rooms/main') data = { room, viewer_can_write: true, other_member_names: [], agent_count: 0, user_members: [], agent_members: [] }
    else if (path === '/projects/atlas/readers') data = { readers: [] }
    else if (path === '/hosts') data = { items: [host] }
    else if (path === '/hosts/runtime-definitions') data = { items: definitions }
    else if (path === '/hosts/execution-targets') data = { targets: [target('srv', 'Rainver server', 'server', ['opencode'], false, state.reported), target('desk', 'Desk workstation', 'remote', ['opencode', 'codex_cli'], state.signedIn)] }
    else if (path === '/hosts/srv/runtime-provisioning/opencode') data = { host_id: 'srv', runtime_key: 'opencode', installation: { state: 'ready', desired_version: '2.0.1', installed_version: '2.0.1', active_version: '2.0.1', error: null, attempts: 1 }, native_account: { installation_id: 'managed:2.0.1', logged_in: null, accounts: null, login_unshareable: true } }
    else if (path === '/hosts/desk/usage') data = { items: [] }
    else if (path === '/hosts/desk/cli-tools') data = { tools: [], operations: [], installable: false, availability: 'online' }
    else if (path === '/providers') data = state.services[space] ?? []
    else if (path === '/providers/vendors') data = [{ id: 'openai_compatible', display_name: 'OpenAI compatible', protocol: 'openai_completions', supports_chat: true, supports_structured_output: true, supports_embedding: true, supports_rerank: false, default_base_url: null, api_key_required: true, subscription_only: false, self_hostable: true }]
    else if (path === '/providers/presets') data = [{ id: 'sample', label: 'Sample Gateway', name: 'Sample Gateway', mode: 'chat', provider_type: 'openai_compatible', base_url: 'https://service.invalid/v1', api_key_required: true, models: [], default_model: 'model-one', claude_compatible_base_url: null, openai_compatible_base_url: 'https://service.invalid/v1' }]
    else if (path === '/network-profiles' || path === '/providers/task-policies') data = []
    else if (path === '/providers/plan-usage') data = { items: [] }
    else if (/^\/providers\/[^/]+\/models$/.test(path)) data = { models: ['model-one', 'model-two'], source: 'live' }
    else if (path === '/providers/from-preset') {
      const added = service('added', 'Sample Gateway', space)
      state.added.push({ space }); state.services[space].push(added)
      data = { status: 'succeeded', data: { provider: added } }
    }
    else if (path === '/agents/new/runtime-trials/check') {
      const bound = url.searchParams.get('model_provider_id'), model = url.searchParams.get('model'), key = url.searchParams.get('runtime_key')
      const on = url.searchParams.get('execution_host_id') === 'srv' ? ['srv', 'Rainver server', 'server'] : ['desk', 'Desk workstation', 'remote']
      const signedIn = key !== 'codex_cli' || state.signedIn || bound
      data = { fingerprint: url.search, ready: Boolean(signedIn), cost: bound ? 'service_key' : key === 'codex_cli' ? 'host_account' : 'no_sign_in', native_models: [],
        items: ['host', 'authorization', 'model'].map(stage => stage === 'authorization' && !signedIn ? { stage, status: 'failed', reason: 'not_signed_in' } : { stage, status: 'ok', reason: null }),
        source: { host_id: on[0], host_name: on[1], host_kind: on[2], runtime_key: key, runtime_name: key === 'opencode' ? 'OpenCode' : 'Codex', runtime_version: copies(true, state.reported)[key].runtime_version, service_name: bound ? state.services[placed].find(s => s.id === bound)?.name ?? null : null, service_owned: bound ? true : null, model } }
    }
    else if (path === '/agents/new/runtime-trials' && method === 'POST') { const body = request.postDataJSON(); state.trials.push({ placed, ...body }); data = state.trial = { id: `t${state.trials.length}`, state: 'running', fingerprint: body.fingerprint, model: body.target.model, answered_model: null, reply: null, stage: null, reason: null, detail: null, may_have_spent: false, started_at: now, finished_at: null } }
    else if (path.startsWith('/agents/new/runtime-trials/') && method === 'DELETE') {
      state.left.push({ id: path.split('/').at(-1), space, project: url.searchParams.get('project_id'), holder: url.searchParams.get('holder') })
      state.trial = { ...state.trial, state: 'cancelled', may_have_spent: true, finished_at: now }
      return route.fulfill({ status: 204 })
    }
    else if (path === `/agents/new/runtime-trials/${state.trial?.id}` && (state.trialRuns || state.trial.state === 'cancelled')) data = state.trial
    else if (path === `/agents/new/runtime-trials/${state.trial?.id}`) data = { ...state.trial, finished_at: now, may_have_spent: true, ...(state.trialAnswers.shift() ?? { state: 'passed', reply: 'OK', answered_model: state.trial.model }) }
    else if (path === '/actions/agent.create' || path === '/actions/agent.role.instantiate') {
      const body = request.postDataJSON(), key = request.headers()['idempotency-key']
      state.creates.push({ path, key, body })
      const answer = state.answers.shift()
      if (answer === 'refused') return route.fulfill({ status: 422, json: { detail: 'This service cannot be used here.', error: { code: 'validation_error', message: 'This service cannot be used here.' } } })
      const expected = body.expected_default_runtime, { state: ready, ...now_ } = presetOf(state)
      if (expected && (ready !== 'ready' || Object.keys(now_).some(field => now_[field] !== expected[field]))) {
        const code = ready === 'ready' ? 'space_runtime_default_changed' : 'space_runtime_default_not_ready'
        return route.fulfill({ status: 409, json: { status: 'failed', error: { code: 'conflict', message: code, metadata: { code } } } })
      }
      // As the server does: one key makes one Agent, whether or not its answer arrives.
      if (![...state.agents.values()].some(a => a.key === key)) { const id = `made-${state.agents.size + 1}`; state.agents.set(id, { key, id, space_id: body.project_id ? team : mine, project_id: body.project_id ?? null, created_by_user_id: 'u1', owner_user_id: 'u1', name: body.name, description: body.description, visibility: 'private', access_level: 'full', status: 'active', agent_kind: 'standard', current_version_id: 'v1', model: null, runtime_key: body.runtime?.runtime_key ?? 'opencode', system_prompt: null, created_at: now, updated_at: now, can_manage: true, can_configure_runtime: true }) }
      if (answer === 'lost') return route.abort()
      const made = [...state.agents.values()].find(a => a.key === key)
      data = { status: 'succeeded', data: { agent_id: made.id, space_id: made.space_id } }
    }
    else if (path === '/actions/agent.chat.send') { state.sends.push(request.postDataJSON()); data = { status: 'succeeded', data: { space_id: space, schema_version: 'chat_turn_accepted.v1', session_id: 's1', run_id: 'r1', user_message_id: 'mu1', status: 'queued', event_stream_url: '/api/v1/runs/r1/turn/stream', backend: { runtime_profile_id: 'p1', runtime_key: 'opencode' } } } }
    else if (path === '/runs/r1/turn/stream') return route.fulfill({ contentType: 'text/event-stream', body: `event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', turn: { schema_version: 'run_turn.v1', run_id: 'r1', state: 'completed', source: 'run_events', parts: [], blocked_on: null, cursor: 0, updated_at: null } })}\n\n` })
    else if (agent && path === `/agents/${agent.id}`) data = agent
    else if (agent && path.endsWith('/conversation-backends')) data = { options: [{ runtime_profile_id: 'p1', name: 'Default', runtime_key: agent.runtime_key, usable: true, host_bound: true, host_id: 'srv', host_name: 'Rainver server', workspace_mode: 'managed', host_owner_is_me: false, host_online: true, session_config_options: [] }], binding: null, session_config: [] }
    else if (path.endsWith('/retrieval')) data = { enabled: false, preferred_domains: [] }
    else if (path.endsWith('/messages') || path === '/skills/available' || (agent && /\/(versions|runtime-profiles|runs|proposals)$/.test(path))) data = []
    else if (path.endsWith('/attention')) data = { items: [], counts: { needs_you: 0, unread: 0 } }
    else data = { items: [], total: 0, limit: 100, offset: 0 }
    return route.fulfill({ json: data })
  })
  return { context, page, errors, state }
}

async function settle(page) {
  await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined))))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}
async function capture(page, name, locator) {
  if (locator) await locator.evaluate(element => element.scrollIntoView({ block: 'center' }))
  await settle(page)
  assert.equal(await page.getByText(/此页面出错了|This page encountered an error/).count(), 0, `${name}: the page crashed`)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${name}: horizontal overflow`)
  await page.screenshot({ path: `${shots}/${name}.png` })
}
/** With the page scrolled to its end, no part of these buttons lies under the Shell's floating ones. */
async function clearOfFloating(page, name, buttons) {
  // Again while the page still grows: a section just opened, the free check's answer.
  const onScreen = async button => { const box = await button.boundingBox(); return box.y >= 0 && box.y + box.height <= 900 }
  for (let tries = 0; tries < 40; tries++) {
    await buttons.at(-1).evaluate(element => { for (let at = element.parentElement; at; at = at.parentElement) at.scrollTop = at.scrollHeight })
    await settle(page)
    if ((await Promise.all(buttons.map(onScreen))).every(Boolean)) break
    await page.waitForTimeout(50)
  }
  const floating = await page.locator('[data-floating-launcher]').evaluateAll(all => all.map(e => e.getBoundingClientRect()).filter(r => r.width).map(({ left, right, top, bottom }) => ({ left, right, top, bottom })))
  assert.ok(floating.length > 0, `${name}: the floating buttons are on this page`)
  for (const button of buttons) {
    const box = await button.boundingBox(), label = await button.textContent()
    assert.ok(box.y >= 0 && box.y + box.height <= 900, `${name}: ${label} is on screen`)
    assert.ok(!floating.some(f => box.x < f.right && box.x + box.width > f.left && box.y < f.bottom && box.y + box.height > f.top), `${name}: ${label} is under a floating button`)
    await button.click({ trial: true })
  }
}

const words = {
  en: { name: 'Name', own: /^Choose for this Agent/, standard: /^Default of "My Space"/, add: 'Add a service', apiKey: /API Key/i, submit: 'Add', send: 'Send the trial message', again: 'Send it again', waiting: 'Waiting for the model to answer…', none: 'No Project — personal Agent', project: 'Project (optional)', preparing: /^Rainver is installing or upgrading OpenCode on Rainver server/, changed: /^The default changed while this page was open, so no Agent was created/, leftSent: /^The trial you left has ended.*may still be charged/, passed: 'Passed', failed: 'Did not pass', create: 'Create agent', chat: 'Create and start chatting', ask: 'Ask again', cancel: 'Cancel', model: 'Model', source: 'Model source', from: 'New Agent with this', placedMine: /^Created in your Personal Space, "My Space"/, placedTeam: /^Created in "Team Space"/, defaultIs: /^On Rainver server with OpenCode/, carried: 'Set to the copy you chose on Desk workstation.', advanced: /^Advanced settings/ },
  'zh-CN': { name: '名称', own: /^为此 Agent 单独选择/, standard: /^使用“My Space”的默认设置/, add: '添加服务', apiKey: /API Key|API 密钥/i, submit: '添加', send: '发送试运行消息', again: '再次发送', waiting: '正在等待模型回复…', none: '不属于项目 — 个人 Agent', project: '项目（可选）', preparing: /^Rainver 正在 Rainver server 上安装或升级 OpenCode/, changed: /^页面打开期间默认设置有变化，因此没有创建 Agent/, leftSent: /^你离开的那次试运行已结束.*仍可能产生费用/, passed: '已通过', failed: '未通过', create: '创建 Agent', chat: '创建并开始对话', ask: '再次确认', cancel: '取消', model: '模型', source: '模型来源', from: '用它新建 Agent', placedMine: /^将创建在你的个人空间“My Space”/, placedTeam: /^将创建在“Team Space”/, defaultIs: /^在 Rainver server 上使用 OpenCode/, carried: '已选中你在 Desk workstation 上指定的副本。', advanced: /^高级设置/ },
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 900, 1280]) {
  const tag = `${locale}-${theme}-${width}`, w = words[locale]
  const run = (title, body) => test(`${title} ${tag}`, async () => {
    const session = await open({ locale, theme, width })
    try { await body(session); assert.deepEqual(session.errors, []) } catch (error) { await session.page.screenshot({ path: `${shots}/error-${title.split(' ')[0]}-${tag}.png` }); throw error } finally { await session.context.close() }
  })
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  // Scrolled to first: its list opens below it, and would end outside a window it stands at the end of.
  const pick = async (page, name) => {
    const field = page.getByRole('combobox', { name: w.project }).or(button(page, w.project)).first()
    await field.evaluate(element => element.scrollIntoView({ block: 'center' }))
    await field.click()
    await page.getByRole('option', { name, exact: true }).click()
  }

  run('New person: add a service, try it, create once, talk', async ({ page, state }) => {
    await page.goto(`${baseUrl}/spaces/${team}/agents/new`)
    await page.getByText(w.defaultIs).waitFor()
    await page.getByText(w.placedMine).waitFor()
    await capture(page, `start-${tag}`)
    const name = page.getByLabel(w.name, { exact: true })
    await name.fill('Writer')
    await name.press('Enter')
    assert.equal(state.creates.length, 0, 'Enter creates nothing')
    await page.getByRole('radio', { name: w.standard }).waitFor()
    await capture(page, `default-${tag}`, page.getByTestId('new-agent-source'))
    await page.getByRole('radio', { name: w.own }).click()
    await button(page, w.add).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.locator('select').first().selectOption('sample')
    await dialog.locator('input[type=password]').fill('synthetic-not-a-key')
    await dialog.getByText(/“My Space”|"My Space"/).waitFor()
    await capture(page, `add-service-${tag}`, dialog.locator('input[type=password]'))
    await dialog.locator('button[type=submit]').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(state.added.map(item => item.space), [mine], 'the service is added where the Agent will be, not to the Space on screen')
    await page.getByTestId('new-agent-source').getByText('Sample Gateway').first().waitFor()
    assert.equal(await name.inputValue(), 'Writer')
    const panel = page.locator('[data-runtime-trial]')
    await panel.getByText(/model-one/).first().waitFor()
    assert.equal(state.trials.length, 0, 'nothing is sent before the press')
    await capture(page, `own-${tag}`, panel)
    state.trialAnswers = [{ state: 'failed', stage: 'authorization', reason: 'service_key_refused' }]
    await button(panel, w.send).click()
    await panel.getByText(w.failed, { exact: true }).waitFor()
    await capture(page, `trial-failed-${tag}`, panel.getByText(w.failed, { exact: true }))
    await button(panel, w.again).click()
    await panel.getByText(w.passed, { exact: true }).waitFor()
    await capture(page, `trial-passed-${tag}`, panel.getByText(w.passed, { exact: true }))
    assert.deepEqual(state.trials.map(item => item.placed), [mine, mine])
    assert.equal(state.agents.size + state.sends.length, 0, 'the trial needs no Agent and no conversation')

    const last = page.locator('form').getByRole('link', { name: w.cancel, exact: true })
    await clearOfFloating(page, `end-${tag}`, [button(page, w.chat), button(page, w.create), last])
    await capture(page, `end-${tag}`)

    state.answers = ['refused', 'lost']
    await button(page, w.chat).click()
    const alert = page.locator('form').getByRole('alert').filter({ hasText: /This service cannot be used here/ })
    await alert.waitFor()
    await capture(page, `refused-${tag}`, alert)
    assert.equal(await name.inputValue(), 'Writer')
    assert.match(await button(page, w.source).textContent(), /Sample Gateway/)
    await button(page, w.chat).click()
    const ask = button(page, w.ask)
    await ask.waitFor()
    assert.equal(await name.isDisabled(), true)
    assert.equal(await button(page, w.chat).count(), 0, 'nothing else can create meanwhile')
    await clearOfFloating(page, `lost-${tag}`, [ask])
    await capture(page, `lost-${tag}`)
    await ask.click()
    await page.waitForURL(`**/spaces/${mine}/agents/made-1/chat`)
    const [refused, lost, asked] = state.creates
    assert.equal(state.creates.length, 3)
    assert.notEqual(lost.key, refused.key); assert.equal(asked.key, lost.key); assert.deepEqual(asked.body, lost.body)
    assert.equal(state.agents.size, 1, 'one Agent')
    assert.deepEqual(asked.body.runtime, { runtime_key: 'opencode', execution_host_id: 'srv', runtime_installation: 'managed:2.0.1', model_provider_id: 'added', model_name: 'model-one' })
    await page.getByRole('heading', { name: /Writer/ }).waitFor()
    const composer = page.locator('[data-conversation-input]').locator('textarea, [contenteditable=true]').first()
    await composer.waitFor()
    await capture(page, `chat-${tag}`)
    await composer.click()
    await page.keyboard.type('Hello')
    const send = page.getByRole('button', { name: /^(Send|发送)$/ }).last()
    await clearOfFloating(page, `chat-send-${tag}`, [send])
    await send.click()
    await page.waitForURL(/session=s1/)
    assert.equal(state.sends.length, 1)
    assert.equal(state.sends[0].agent_id, 'made-1')
  })

  run('Host: sign in, take the copy along, create', async ({ page, state }) => {
    await page.goto(`${baseUrl}/spaces/${mine}/command-center?host=desk&section=runtime`)
    const row = page.getByTestId('host-agent-desk-codex_cli')
    const link = row.getByRole('link', { name: locale === 'en' ? /^New Agent with/ : /^用 .*新建 Agent$/ })
    await link.waitFor()
    await capture(page, `host-row-${tag}`, link)
    await row.getByRole('button', { name: /^(Log in|登录)/ }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('TEST-12345').waitFor()
    state.signedIn = true
    await page.evaluate(() => window.__loginSays({ type: 'exit', exit_code: 0, logged_in: true, outcome: 'completed', detail: null }))
    const next = dialog.getByRole('link', { name: w.from, exact: true })
    await next.waitFor()
    await capture(page, `signed-in-${tag}`, next)
    await next.click()
    await page.waitForURL(`**/spaces/${mine}/agents/new?**`)
    const card = page.getByTestId('new-agent-source')
    await card.getByText(w.carried, { exact: true }).waitFor()
    assert.equal(await page.getByRole('radio', { name: w.own }).isChecked(), true)
    await card.getByText(/Codex 0\.160\.0/).first().waitFor()
    await capture(page, `carried-${tag}`, card)
    await page.getByLabel(w.name, { exact: true }).fill('Coder')
    await page.getByRole('button', { name: w.advanced }).click()
    await capture(page, `advanced-${tag}`, page.getByRole('button', { name: w.advanced }))
    assert.equal(state.creates.length, 0)
    await clearOfFloating(page, `carried-end-${tag}`, [button(page, w.chat), button(page, w.create)])
    await button(page, w.create).click()
    await page.waitForURL(`**/spaces/${mine}/agents/made-1`)
    assert.deepEqual(state.creates[0].body.runtime, { runtime_key: 'codex_cli', execution_host_id: 'desk', runtime_installation: 'managed:1.1.8', model_provider_id: null, model_name: null })
  })

  run('Project: a Role, the way back, the Space it is placed in', async ({ page, state }) => {
    const back = '/projects/atlas/agents'
    await page.goto(`${baseUrl}/spaces/${team}/agents/new?${new URLSearchParams({ project: 'atlas', return_to: back })}`)
    await page.getByText(w.placedTeam).waitFor()
    await page.getByRole('button', { name: /Careful Reader/ }).click()
    await page.waitForURL(url => url.pathname === `/spaces/${team}/agents/roles/reader/use` && url.searchParams.get('project') === 'atlas' && url.searchParams.get('return_to') === back)
    await page.getByRole('heading', { name: /Careful Reader/ }).waitFor()
    await page.getByText(w.placedTeam).waitFor()
    assert.equal(await page.getByLabel(w.name, { exact: true }).inputValue(), 'Careful Reader')
    await page.getByRole('radio', { name: w.own }).click()
    await button(page, w.source).click()
    await page.getByRole('option', { name: /Team Gateway/ }).click()
    await capture(page, `role-${tag}`, page.getByTestId('new-agent-source'))
    assert.equal(await button(page, w.chat).count(), 0)
    await clearOfFloating(page, `role-end-${tag}`, [button(page, w.create)])
    await capture(page, `role-end-${tag}`)
    state.answers = ['lost']
    await button(page, w.create).click()
    await button(page, w.ask).click()
    await page.waitForURL(url => url.pathname === `/spaces/${team}${back}` && url.searchParams.get('created_agent') === 'made-1')
    assert.equal(state.creates.length, 2); assert.equal(state.agents.size, 1); assert.equal(state.creates[1].key, state.creates[0].key)
    assert.equal(state.creates[0].path, '/actions/agent.role.instantiate')
    assert.equal(state.creates[0].body.project_id, 'atlas')
    assert.equal(state.creates[0].body.runtime.model_provider_id, 'shared')
    await page.getByText(/Careful Reader was created|已创建 Careful Reader/).waitFor()
    await capture(page, `returned-${tag}`)
  })

  run('Upgrade: the default waits, is tried as it would be created, and is never swapped', async ({ page, state }) => {
    // The old copy still answers on the Host, but it is not what a new Agent would be bound to.
    state.preset = { state: 'preparing', runtime_installation: null }
    await page.goto(`${baseUrl}/spaces/${mine}/agents/new`)
    const card = page.getByTestId('new-agent-source')
    const waits = card.getByText(w.preparing)
    await waits.waitFor()
    await page.getByLabel(w.name, { exact: true }).fill('Patient')
    assert.equal(await button(page, w.send).count(), 0, 'the old copy is not offered for a trial')
    await capture(page, `upgrade-${tag}`, waits)
    await button(page, w.create).click()
    await page.locator('form').getByRole('alert').filter({ hasText: w.preparing }).waitFor()
    await capture(page, `upgrade-refused-${tag}`)
    assert.equal(state.creates.length + state.trials.length, 0, 'nothing was sent')

    state.reported = '2.1.0'; state.preset = { state: 'ready', runtime_installation: 'managed:2.1.0' }
    await button(page, w.send).waitFor()
    assert.equal(await page.getByRole('alert').filter({ hasText: w.preparing }).count(), 0)
    await button(page, w.send).click()
    await card.getByText(w.passed, { exact: true }).waitFor()
    assert.equal(state.trials[0].target.runtime_installation, 'managed:2.1.0')

    state.reported = '2.2.0'; state.preset = { state: 'ready', runtime_installation: 'managed:2.2.0' }
    await button(page, w.create).click()
    const changed = page.locator('form').getByRole('alert').filter({ hasText: w.changed })
    await changed.waitFor()
    await capture(page, `default-changed-${tag}`, changed)
    assert.equal(state.agents.size, 0)
    assert.equal(await page.getByLabel(w.name, { exact: true }).inputValue(), 'Patient')
    await card.getByText(/2\.2\.0/).first().waitFor()
    await button(page, w.create).click()
    await page.waitForURL(`**/spaces/${mine}/agents/made-1`)
    assert.deepEqual(state.creates.map(item => item.body.expected_default_runtime.runtime_installation), ['managed:2.1.0', 'managed:2.2.0'])
    assert.ok(state.creates.every(item => item.body.runtime === undefined))
  })

  run('Leaving: a running trial is stopped where it was started, and the next one is not', async ({ page, state }) => {
    state.trialRuns = true
    await page.goto(`${baseUrl}/spaces/${team}/agents/new?project=atlas`)
    await page.getByText(w.placedTeam).waitFor()
    const start = async () => { await button(page, w.send).click(); await page.getByText(w.waiting, { exact: true }).waitFor() }
    await start()
    await pick(page, 'Borealis notes')
    assert.equal(await page.getByText(w.waiting, { exact: true }).count(), 1, 'another Project of the same Space goes on with it')
    assert.equal(state.left.length, 0)
    await pick(page, w.none)
    await page.getByText(w.placedMine).waitFor()
    await page.getByText(w.leftSent).waitFor()
    await capture(page, `left-space-${tag}`)
    assert.deepEqual(state.left.map(({ id, space, project }) => ({ id, space, project })), [{ id: 't1', space: team, project: 'atlas' }])
    assert.ok(state.left[0].holder)

    await start()
    assert.equal(state.trials[1].placed, mine)
    assert.equal(state.left.length, 1, 'the new one runs on')
    await page.locator('form').getByRole('link', { name: w.cancel, exact: true }).click()
    await page.waitForURL(url => !url.pathname.endsWith('/agents/new'))
    await page.getByText(w.leftSent).last().waitFor()
    await capture(page, `left-page-${tag}`)
    assert.deepEqual(state.left.map(({ id, space, project }) => ({ id, space, project }))[1], { id: 't2', space: mine, project: null })
    assert.equal(state.left.length, 2)
  })

  run('Elsewhere: an Agent made for another Project does not go back to the first, also after a lost answer', async ({ page, state }) => {
    await page.goto(`${baseUrl}/spaces/${team}/agents/new?${new URLSearchParams({ project: 'atlas', return_to: '/projects/atlas/agents' })}`)
    await page.getByText(w.placedTeam).waitFor()
    await page.getByLabel(w.name, { exact: true }).fill('Moved')
    await pick(page, 'Borealis notes')
    await page.getByText(w.defaultIs).waitFor()
    state.answers = ['lost']
    await button(page, w.create).click()
    await button(page, w.ask).click()
    await page.waitForURL(url => url.pathname === `/spaces/${team}/agents/made-1` && !url.searchParams.has('created_agent'))
    assert.equal(state.agents.size, 1)
    assert.deepEqual(state.creates.map(item => item.body.project_id), ['borealis', 'borealis'])
    await capture(page, `elsewhere-${tag}`)
  })
}
