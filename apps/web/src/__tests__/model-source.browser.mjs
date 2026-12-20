// Model source, guided sign-in and the trial, in their real pages. Every request is mocked; no account, service or Host is contacted.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const shots = process.env.MODEL_SOURCE_SHOTS ?? '/tmp/rainver-model-source-shots'
const space = 'model-space', now = '2026-12-14T12:00:00.000Z'
const agent = { id: 'a1', space_id: space, project_id: null, created_by_user_id: 'u1', owner_user_id: 'u1', name: 'Reviewer', description: 'Reviews text', visibility: 'private', access_level: 'full', role_instruction: null, status: 'active', agent_kind: 'standard', current_version_id: 'v1', source_role_id: null, source_role_version_id: null, model: null, runtime_key: 'opencode', system_prompt: null, created_at: now, updated_at: now, can_manage: true, can_configure_runtime: true }
const version = { id: 'v1', agent_id: 'a1', space_id: space, version_label: 'v1', system_prompt: null, prompt_provenance_json: null, context_policy_json: {}, memory_policy_json: {}, capabilities_json: [], tool_permissions_json: {}, tool_policy_json: {}, output_policy_json: {}, schedule_config_json: {}, output_schema_json: {}, source_proposal_id: null, source_activity_id: null, created_at: now }
const profile = { id: 'p1', agent_id: 'a1', name: 'Default', runtime_key: 'opencode', runtime_config_json: {}, runtime_policy_json: {}, backend_mode: 'runtime_native', model: null, provider_binding: null, enabled: true, is_default: true, execution_host_id: 'desk', workspace_location_id: null, workspace_mode: 'managed', runtime_installation: 'managed:2.0.1', created_at: now, updated_at: now }
const option = (id, name) => ({ value: id, name, description: null })
const opencodeOptions = { config_options: [{ id: 'model', name: 'Model', description: null, category: 'model', type: 'select', current_value: 'opencode/free-one', options: [option('opencode/free-one', 'Free One')] }] }
const installations = {
  opencode: [{ id: 'managed:2.0.1', version: '2.0.1', runtime_version: '2.0.1', logged_in: null, login_unshareable: true, options: opencodeOptions }],
  codex_cli: [{ id: 'managed:1.1.8', version: '1.1.8', runtime_version: '0.160.0', logged_in: false, options: { config_options: [] } }],
  claude_code: [{ id: 'managed:0.62.0', version: '0.62.0', runtime_version: '2.1.300', logged_in: false, options: { config_options: [] } }],
}
const host = { id: 'desk', owner_user_id: 'u1', machine_id: 'm1', machine_name: 'Desk', environment_kind: 'linux_native', name: 'Desk workstation', kind: 'remote', status: 'online', last_heartbeat_at: now, platform: 'linux', arch: 'x64', daemon_version: '0.4.11', created_at: now, updated_at: now, capabilities_json: { runtimes: [], guided_login: 1, installations } }
const definitions = [['opencode', 'OpenCode', true, 'vendor'], ['codex_cli', 'Codex', false, 'openai_compatible'], ['claude_code', 'Claude Code', false, 'claude_compatible']]
  .map(([runtime_key, display_name, supports_model_provider, provider_api]) => ({ runtime_key, display_name, command: runtime_key, capability_probe: runtime_key, remote_eligible: true, reports_managed_cli_version: true, supports_runtime_native: true, supports_model_provider, provider_api }))
const targets = [{ host_id: 'desk', host_name: host.name, host_kind: 'remote', host_online: true, locations: [], managed_workspace_available: true,
  runtimes: definitions.map(d => ({ runtime_key: d.runtime_key, display_name: d.display_name, installations: installations[d.runtime_key].map(({ options, ...copy }) => ({ ...copy, login_unshareable: copy.login_unshareable === true, native_model_count: d.runtime_key === 'opencode' ? 1 : null })) })) }]
const minimax = { id: 'minimax', name: 'MiniMax', provider_type: 'openai_compatible', base_url: 'https://minimax.invalid/v1', enabled: true, is_default: true, has_api_key: true, default_model: 'MiniMax-M2', available_models: ['MiniMax-M2', 'MiniMax-M1'], claude_compatible_base_url: null, openai_compatible_base_url: 'https://minimax.invalid/v1', has_subscription: false, deployment: 'cloud', owner_user_id: 'u1', owner_space_id: space, space_id: space, config_json: {}, created_at: now, updated_at: now }

// Codex' own browser page, returning to an IPv4 address of the Host.
const RETURNING = { kind: 'authorize', url: null, accepts_code: false, loopback_port: 1455, loopback_url: `https://auth.openai.com/oauth/authorize?state=synthetic&redirect_uri=${encodeURIComponent('http://127.0.0.1:1455/auth/callback')}` }
const mechanic = { state: 'disabled', calibration_artifact_id: null, shipped_at: null, eval_gate: { status: 'not_run', metric: null, value: null, threshold: 0, checked_at: null } }
const retrieval = { space_id: space, default_search_mode: 'hybrid', rerank_enabled: false, query_rewrite_enabled: false, query_rewrite_default: false, use_query_cache: true, include_trace: false, external_egress_enabled: false, retrieval_tool_mode: 'off', context_ops_review_mode: 'admins', context_ops_scan_mode: 'admins', embedding_dimensions: 1536, max_results_default: 50, created_at: now, updated_at: now,
  ranking_config: { version: 1, eval_gate: { min_primary_metric_delta: 0, required_evidence_artifacts: 1 }, mechanics: Object.fromEntries(['visible_edge_backlink', 'candidate_owned_salience', 'richer_dedup', 'autocut', 'semantic_results_cache'].map(name => [name, mechanic])) } }

let server, browser, baseUrl
before(async () => {
  await mkdir(shots, { recursive: true })
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })

async function open({ locale, theme, width, state }) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
  await context.addInitScript(({ locale, theme, RETURNING }) => {
    localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme)
    // A login stream stays open until the person leaves; a fulfilled route would end it at once.
    const real = window.fetch.bind(window)
    // What the waiting login says next, sent by the test.
    let stream = null
    window.__loginSays = event => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
    window.fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!url.includes('/login/stream')) return real(input, init)
      const prompt = url.includes('guided_flow=browser') ? RETURNING : url.includes('codex_cli')
        ? { kind: 'device_code', url: 'https://auth.openai.com/codex/device', user_code: 'TEST-12345' }
        : { kind: 'authorize', url: 'https://claude.com/cai/oauth/authorize?state=synthetic', accepts_code: true, loopback_url: 'https://claude.com/cai/oauth/authorize?state=synthetic-local', loopback_port: 45454 }
      return Promise.resolve(new Response(new ReadableStream({ start(c) { stream = c; window.__loginSays({ type: 'prompt', prompt }) } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))
    }
  }, { locale, theme, RETURNING })
  const page = await context.newPage(), errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(10_000)
  // On the context: a link that opens a tab is answered there too.
  await context.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api/v1', ''), method = request.method()
    const checkOf = target => {
      const bound = Boolean(target.model_provider_id)
      return { fingerprint: JSON.stringify(target), ready: !state.broken, cost: bound ? 'service_key' : 'no_sign_in', native_models: bound ? [] : [{ value: 'opencode/free-one', name: 'Free One' }],
        items: state.broken ?? ['host', 'authorization', 'model'].map(stage => ({ stage, status: 'ok', reason: null })),
        source: { host_id: 'desk', host_name: host.name, host_kind: state.member ? 'server' : 'remote', runtime_key: 'opencode', runtime_name: 'OpenCode', runtime_version: '2.0.1', service_name: bound ? 'MiniMax' : null, service_owned: bound ? true : null, model: target.model ?? null } }
    }
    let data
    if (path === '/me') data = { id: 'u1', name: 'Tester', email: 'test@example.invalid', default_space_id: space, instance_role: state.member ? 'member' : 'admin', is_instance_admin: !state.member }
    else if (path === '/me/spaces') data = [{ id: space, name: 'Model Space', type: 'team', role: state.member ? 'member' : 'owner' }]
    else if (path === '/plugins/effective') data = { plugins: {} }
    else if (path === '/agents/runtime-default') data = null
    else if (path === '/agents/a1') data = agent
    else if (path === '/agents/a1/versions') data = [version]
    else if (path === '/agents/a1/runtime-profiles') data = [profile]
    else if (path === '/agents/a1/runtime-trials/check') data = checkOf({ model_provider_id: url.searchParams.get('model_provider_id'), model: url.searchParams.get('model') })
    else if (path === '/agents/a1/runtime-trials' && method === 'POST') { const body = request.postDataJSON(); state.trials.push(body); data = state.trial = { id: 't1', state: 'running', fingerprint: body.fingerprint, model: body.target.model, answered_model: null, reply: null, stage: null, reason: null, detail: null, may_have_spent: false, started_at: now, finished_at: null } }
    else if (path === '/agents/a1/runtime-trials/t1') data = { ...state.trial, finished_at: now, may_have_spent: true, ...(state.unnamed ? { state: 'unverified', stage: 'model', reason: 'model_unconfirmed', reply: 'OK' } : state.refuse ? { state: 'failed', stage: 'authorization', reason: 'service_key_refused' } : { state: 'passed', reply: 'OK', answered_model: state.trial.model }) }
    else if (path === '/agents/a1/runs' || path === '/agents/a1/proposals') data = []
    else if (path === '/hosts') data = { items: [host] }
    else if (path === '/hosts/runtime-definitions') data = { items: definitions }
    else if (path === '/hosts/execution-targets') data = { targets }
    else if (path.endsWith('/login/callback')) { state.returned.push(request.postDataJSON().url); return route.fulfill({ status: 204 }) }
    else if (path === `/spaces/${space}/retrieval-settings`) data = retrieval
    else if (path === '/hosts/desk/usage') data = { items: [] }
    else if (path === '/hosts/desk/cli-tools') data = { tools: [], operations: [], installable: false, availability: 'online' }
    else if (path === '/providers') data = [minimax]
    else if (path === '/providers/vendors') data = [{ id: 'openai_compatible', display_name: 'OpenAI compatible', protocol: 'openai_completions', supports_chat: true, supports_structured_output: true, supports_embedding: true, supports_rerank: false, default_base_url: null, api_key_required: false, subscription_only: false, self_hostable: true }]
    else if (path === '/providers/presets' || path === '/network-profiles' || path === '/providers/task-policies') data = []
    else if (path === '/providers/plan-usage') data = { items: [] }
    else if (path === '/providers/minimax/models') data = { models: minimax.available_models, source: 'live' }
    else if (path.endsWith('/attention')) data = { items: [], counts: { needs_you: 0, unread: 0 } }
    else data = { items: [], total: 0, limit: 100, offset: 0 }
    return route.fulfill({ json: data })
  })
  return { context, page, errors }
}

async function capture(page, name, locator) {
  if (locator) await locator.scrollIntoViewIfNeeded()
  await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined))))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await page.getByText(/此页面出错了|This page encountered an error/).count(), 0, `${name}: the page crashed`)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${name}: horizontal overflow`)
  await page.screenshot({ path: `${shots}/${name}.png` })
}

/** Presses a link that opens a tab and answers where the person really ends up. */
async function follow(page, link, landmark) {
  const [tab] = await Promise.all([page.waitForEvent('popup'), link.click()])
  tab.setDefaultTimeout(10_000)
  await landmark(tab).first().waitFor()
  const at = new URL(tab.url())
  return { tab, at: at.pathname + at.search }
}

const words = {
  en: { advanced: 'Advanced settings', source: 'Model source', add: 'Add a service', check: 'Free check', send: 'Send the trial message', passed: 'Passed', failed: 'Did not pass', outdated: 'No longer valid', model: 'Model', copyCode: 'Copy code and open the official page', space: 'Model source for new Agents', services: /Open Model Services/ },
  'zh-CN': { advanced: '高级配置', source: '模型来源', add: '添加服务', check: '免费检查', send: '发送试运行消息', passed: '已通过', failed: '未通过', outdated: '已失效', model: '模型', copyCode: '复制代码并打开官方页面', space: '新建 Agent 的模型来源', services: /打开模型服务/ },
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 900, 1280]) {
  const tag = `${locale}-${theme}-${width}`, w = words[locale]
  test(`Agent model source and trial ${tag}`, async () => {
    const state = { trials: [], refuse: false }
    const { context, page, errors } = await open({ locale, theme, width, state })
    try {
      await page.goto(`${baseUrl}/spaces/${space}/agents/a1`)
      await page.getByRole('tab', { name: new RegExp(`${w.advanced}|Advanced settings`) }).click()
      const source = page.getByRole('button', { name: w.source, exact: true })
      await source.waitFor()
      const panel = page.locator('[data-runtime-trial]')
      await panel.getByText(/Free One|OpenCode 2\.0\.1/).first().waitFor()
      await capture(page, `agent-native-${tag}`, source)
      await source.click()
      await page.getByRole('option', { name: /MiniMax/ }).click()
      await panel.getByText(/MiniMax-M2/).first().waitFor()
      assert.equal(state.trials.length, 0, 'nothing is sent before the press')
      await capture(page, `agent-service-${tag}`, panel)
      await panel.getByRole('button', { name: w.send }).click()
      await panel.getByText(w.passed, { exact: true }).waitFor()
      assert.equal(state.trials.length, 1)
      await capture(page, `agent-passed-${tag}`, panel.getByText(w.passed, { exact: true }))
      await page.getByRole('button', { name: w.model, exact: true }).click()
      await page.getByRole('option', { name: 'MiniMax-M1' }).click()
      await panel.getByText(w.outdated, { exact: true }).waitFor()
      state.refuse = true
      await panel.getByRole('button', { name: locale === 'en' ? 'Send it again' : '再次发送' }).click()
      await panel.getByText(w.failed, { exact: true }).waitFor()
      await capture(page, `agent-failed-${tag}`, panel.getByText(w.failed, { exact: true }))
      const services = await follow(page, panel.getByRole('link', { name: w.services }), tab => tab.getByText(w.space, { exact: true }))
      assert.equal(services.at, `/spaces/${space}/providers`)
      await services.tab.close()
      state.refuse = false; state.unnamed = true
      await panel.getByRole('button', { name: locale === 'en' ? 'Send it again' : '再次发送' }).click()
      const unnamed = panel.getByText(locale === 'en' ? 'Answered, model not confirmed' : '有回复，未能确认模型', { exact: true })
      await unnamed.waitFor()
      assert.equal(await panel.getByText(w.passed, { exact: true }).count(), 0)
      await capture(page, `agent-unverified-${tag}`, unnamed)
      assert.match(await page.getByRole('button', { name: w.model, exact: true }).textContent(), /MiniMax-M1/, 'the unsaved choice survived the link')
      await page.getByRole('button', { name: w.add, exact: true }).first().click()
      await page.getByRole('dialog').getByRole('textbox', { name: /API Key/i }).or(page.getByRole('dialog').getByLabel(/API Key/i)).first().waitFor()
      assert.equal(await page.getByRole('dialog').getByText(/omma-separated|逗号分隔/).count(), 0, 'no hint for a field this form lacks')
      await capture(page, `agent-add-${tag}`, page.getByRole('dialog').getByText(locale === 'en' ? /^No model is chosen here/ : /^这里不用选择模型/))
      assert.deepEqual(errors, [])
    } catch (error) { await page.screenshot({ path: `${shots}/error-${tag}.png` }); throw error } finally { await context.close() }
  })

  test(`Fix links land on the settings they name ${tag}`, async () => {
    const state = { trials: [], broken: null }
    const { context, page, errors } = await open({ locale, theme, width, state })
    const watch = tab => { tab.on('pageerror', error => errors.push(error.message)); return tab }
    try {
      const routes = [
        ['host', 'host_offline', /Open Host settings|打开主机设置/, `/spaces/${space}/command-center?host=desk&section=runtime`, tab => tab.getByTestId('host-agent-desk-codex_cli')],
        ['host', 'proxy_unreachable', /Open Host settings|打开主机设置/, `/spaces/${space}/command-center?host=desk&section=connection`, tab => tab.getByRole('region', { name: /Connection|连接/ })],
        ['authorization', 'service_key_refused', /Open Model Services|打开模型服务/, `/spaces/${space}/providers`, tab => tab.getByText(w.space, { exact: true })],
        ['authorization', 'egress_disabled', /Open Retrieval Settings|打开检索设置/, `/spaces/${space}/retrieval-settings`, tab => tab.getByText('Allow external egress')],
      ]
      await page.goto(`${baseUrl}/spaces/${space}/agents/a1`)
      await page.getByRole('tab', { name: new RegExp(`${w.advanced}|Advanced settings`) }).click()
      const panel = page.locator('[data-runtime-trial]')
      await page.getByRole('button', { name: w.source, exact: true }).click()
      await page.getByRole('option', { name: /MiniMax/ }).click()
      await panel.getByText(/MiniMax-M2/).first().waitFor()
      for (const [stage, reason, name, expected, landmark] of routes) {
        state.broken = [{ stage, status: 'failed', reason }]
        await panel.getByRole('button', { name: locale === 'en' ? 'Check again' : '重新检查' }).click()
        // The earlier check's link may look the same; its own address tells them apart.
        const link = panel.getByRole('link', { name }).and(page.locator(`[href="${expected}"]`))
        await link.waitFor()
        const { tab, at } = await follow(page, link, landmark)
        watch(tab)
        assert.equal(at, expected, reason)
        assert.equal(await landmark(tab).first().isVisible(), true)
        if (reason === 'egress_disabled' || reason === 'proxy_unreachable') await capture(tab, `land-${reason}-${tag}`, landmark(tab).first())
        await tab.close()
      }
      // Nothing that was filled in is lost: the service chosen above is still unsaved in this form.
      assert.match(await page.getByRole('button', { name: w.source, exact: true }).textContent(), /MiniMax/)

      // Where the person signs in, from the picker above it.
      await page.getByRole('button', { name: locale === 'en' ? 'Runtime' : '引擎', exact: true }).click()
      await page.getByRole('option', { name: 'Codex', exact: true }).click()
      await page.getByRole('button', { name: w.source, exact: true }).click()
      await page.getByRole('option', { name: /Desk workstation/ }).click()
      const signIn = page.getByTestId('host-execution-target-picker').getByRole('link')
      await capture(page, `picker-${tag}`, signIn)
      const { tab, at } = await follow(page, signIn, opened => opened.getByTestId('host-agent-desk-codex_cli'))
      assert.equal(at, `/spaces/${space}/command-center?host=desk&section=runtime`)
      await tab.close()
      assert.match(await page.getByRole('button', { name: locale === 'en' ? 'Runtime' : '引擎', exact: true }).textContent(), /Codex/, 'the draft is still here')
      assert.deepEqual(errors, [])
    } catch (error) { await page.screenshot({ path: `${shots}/error-links-${tag}.png` }); throw error } finally { await context.close() }
  })

  test(`A member is told whom to ask ${tag}`, async () => {
    const state = { trials: [], member: true, broken: [{ stage: 'host', status: 'failed', reason: 'proxy_unreachable' }, { stage: 'authorization', status: 'failed', reason: 'egress_disabled' }] }
    const { context, page, errors } = await open({ locale, theme, width, state })
    try {
      await page.goto(`${baseUrl}/spaces/${space}/agents/a1`)
      await page.getByRole('tab', { name: new RegExp(`${w.advanced}|Advanced settings`) }).click()
      const panel = page.locator('[data-runtime-trial]')
      const hint = panel.getByText(locale === 'en' ? 'Ask an instance administrator to check this Host.' : '请联系实例管理员检查这台主机。')
      await hint.waitFor()
      await panel.getByText(locale === 'en' ? 'Ask a Space owner or admin to change this.' : '请联系空间所有者或管理员更改。').waitFor()
      assert.equal(await panel.getByRole('link').count(), 0)
      await capture(page, `member-${tag}`, hint)
      assert.deepEqual(errors, [])
    } catch (error) { await page.screenshot({ path: `${shots}/error-member-${tag}.png` }); throw error } finally { await context.close() }
  })

  test(`A return address that fails can be corrected ${tag}`, async () => {
    const state = { trials: [], returned: [] }
    const { context, page, errors } = await open({ locale, theme, width, state })
    try {
      await page.goto(`${baseUrl}/spaces/${space}/command-center?host=desk&section=runtime`)
      await page.getByTestId('host-agent-desk-codex_cli').getByRole('button', { name: /^(Log in|登录)/ }).first().click()
      const dialog = page.getByRole('dialog')
      // This browser is on localhost, and still gets the device code first.
      await dialog.getByText('TEST-12345').waitFor()
      await dialog.getByRole('button', { name: /^(This browser runs on|这个浏览器就在)/ }).click()
      const field = dialog.getByRole('textbox')
      const finish = dialog.getByRole('button', { name: locale === 'en' ? 'Finish sign-in' : '完成登录' })
      const right = 'http://127.0.0.1:1455/auth/callback?code=synthetic&state=synthetic'
      await field.fill(right.replace('127.0.0.1', 'localhost'))
      await finish.click()
      await dialog.getByRole('alert').getByText(/not the return address|不是本次登录的返回地址/).waitFor()
      assert.deepEqual(state.returned, [])
      await capture(page, `return-mismatch-${tag}`, dialog.getByRole('alert'))
      await field.fill(right)
      await finish.click()
      await dialog.getByText(/^(Checking the login on|正在 .* 上确认登录)/).waitFor()
      assert.equal(await field.isDisabled(), true)
      await page.evaluate(prompt => window.__loginSays({ type: 'prompt', prompt }), { ...RETURNING, problem: 'address_refused' })
      await dialog.getByRole('alert').getByText(/did not accept that address|没有接受这个地址/).waitFor()
      assert.equal(await field.isEnabled(), true)
      await capture(page, `return-refused-${tag}`, dialog.getByRole('alert'))
      await field.fill(right)
      await finish.click()
      await page.waitForFunction(() => document.querySelector('[role=dialog] input').disabled)
      await page.evaluate(() => window.__loginSays({ type: 'exit', exit_code: 0, logged_in: true, outcome: 'completed', detail: null }))
      await dialog.getByText(/^(Signed in to|已登录)/).waitFor()
      assert.deepEqual(state.returned, [right, right])
      assert.deepEqual(errors, [])
    } catch (error) { await page.screenshot({ path: `${shots}/error-return-${tag}.png` }); throw error } finally { await context.close() }
  })

  test(`Space default and Host sign-in ${tag}`, async () => {
    const { context, page, errors } = await open({ locale, theme, width, state: { trials: [] } })
    try {
      await page.goto(`${baseUrl}/spaces/${space}/providers`)
      const card = page.getByText(w.space, { exact: true }).first()
      await card.waitFor()
      await capture(page, `providers-${tag}`, card)
      for (const runtime of ['codex_cli', 'claude_code']) {
        await page.goto(`${baseUrl}/spaces/${space}/command-center?host=desk&section=runtime`)
        const row = page.getByTestId(`host-agent-desk-${runtime}`)
        await row.waitFor()
        if (runtime === 'codex_cli') await capture(page, `host-${tag}`, row)
        await row.getByRole('button', { name: /^(Log in|登录)/ }).first().click()
        const dialog = page.getByRole('dialog')
        await dialog.getByText(runtime === 'codex_cli' ? 'TEST-12345' : locale === 'en' ? 'Code from the official page' : '官方页面显示的代码').first().waitFor()
        await capture(page, `login-${runtime}-${tag}`)
      }
      assert.deepEqual(errors, [])
    } catch (error) { await page.screenshot({ path: `${shots}/error-${tag}.png` }); throw error } finally { await context.close() }
  })
}
