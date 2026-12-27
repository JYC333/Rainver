// The model control of an OpenCode conversation already on a model service.
// Every request is mocked. No account, service, Host or model call is made.
import assert from 'node:assert/strict'
import { mkdir, copyFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const shots = process.env.OPENCODE_FREE_MODEL_SHOTS ?? '/tmp/rainver-opencode-free-model'
const space = 'space-layout'
const sessionId = 'session-layout'
const now = '2026-12-15T01:00:00.000Z'
const serviceModels = [
  { value: 'MiniMax-M4', name: 'MiniMax-M4', description: null, group: null },
  { value: 'MiniMax-M2', name: 'MiniMax-M2', description: null, group: null },
]
// What OpenCode 2.5.1 itself prices at zero without an account (offline, empty
// state root). All but Big Pickle are unknown to the bundled pi-ai catalog.
const freeModels = [
  'Big Pickle', 'DeepSeek V4.1 Flash Free', 'Flint 40B Free', 'Hy4 flash Free', 'Iceman Free', 'MiMo-V2.6-Flash Free',
  'Muse Ember 1.1 Free', 'Nemotron 3.5 Lightning Free', 'Nemotron 3.5 Super VL Free', 'Seaglass Alpha Free',
  'SubQ Savant 1.4 Free', 'Tidepool Alpha Free', 'Tinsel Alpha Free',
].map(name => ({ value: `opencode/${name.toLowerCase().replace(/ /g, '-')}`, name }))
const lastFree = freeModels.at(-1)
const pageOf = items => ({ items, total: items.length, limit: 100, offset: 0 })

let server, browser, baseUrl
before(async () => {
  await mkdir(shots, { recursive: true })
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

function catalog({ current, usable, service, free = { models: freeModels, unavailable: null } }) {
  const onFree = current === 'native_free'
  const modelOptions = onFree
    ? freeModels.map(model => ({ ...model, description: null, group: null }))
    : service.unavailable ? [] : serviceModels
  return {
    options: [{
      runtime_profile_id: 'runtime-layout', name: 'OpenCode', runtime_key: 'opencode', usable,
      reason: usable ? null : 'The bound model Provider is unavailable in this Space.',
      session_config_options: [
        { id: 'mode', name: 'Mode', description: null, category: 'mode', type: 'select', current_value: 'build', options: [
          { value: 'build', name: 'Build', description: null, group: null },
          { value: 'plan', name: 'Plan', description: null, group: null },
        ] },
        { id: 'model', name: 'Model', description: null, category: 'model', type: 'select', current_value: modelOptions[0]?.value ?? '', options: modelOptions },
      ],
      model_sources: {
        current,
        service,
        native_free: free,
      },
    }],
    binding: { runtime_profile_id: 'runtime-layout', runtime_key: 'opencode', backend_mode: onFree ? 'runtime_native' : 'model_provider' },
    session_config: [
      { id: 'mode', type: 'select', category: 'mode', value: 'build' },
      ...(modelOptions[0] ? [{ id: 'model', type: 'select', category: 'model', value: modelOptions[0].value }] : []),
    ],
    backend_change: null,
  }
}

async function openChat({ locale, theme, width, state }) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
  await context.addInitScript(({ locale, theme }) => {
    localStorage.setItem('rainver:locale', locale)
    localStorage.setItem('rainver:theme', theme)
  }, { locale, theme })
  const page = await context.newPage()
  const errors = []
  const saves = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(12_000)
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
    const method = route.request().method()
    let data
    if (path === '/me') data = { id: 'user-layout', name: 'Layout tester', email: 'layout@example.test', default_space_id: space, instance_role: 'member' }
    else if (path === '/me/spaces') data = [{ id: space, name: 'Layout Space', type: 'personal', role: 'owner' }]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/me/summary') data = { pending_proposals_count: 0, assigned_tasks_count: 0, recent_runs: [], recent_participation: [], accessible_spaces_count: 1, spaces: [{ space_id: space, name: 'Layout Space', type: 'personal', pending_proposals_count: 0, assigned_tasks_count: 0, recent_failed_runs_count: 0 }] }
    else if (path === '/me/timeline' || path === '/me/pending' || path === '/agents' || path.endsWith('/members')) data = []
    else if (path === '/me/tasks' || path === '/projects' || path === '/rooms' || path === '/proposals') data = pageOf([])
    else if (path === '/agents/agent-layout') data = { id: 'agent-layout', space_id: space, name: 'Assistant', status: 'active', agent_kind: 'system_assistant', created_at: now, updated_at: now }
    else if (path.endsWith('/conversation-backends')) data = catalog(state)
    else if (path.endsWith('/messages')) data = []
    else if (path.endsWith('/retrieval')) data = { enabled: false, preferred_domains: [] }
    else if (path === '/skills/available') data = []
    else if (path === '/actions/conversation.session_config.save' && method === 'POST') {
      const body = route.request().postDataJSON()
      saves.push(body)
      if (body.model_source?.source === 'native_free') state.current = 'native_free'
      if (body.model_source?.source === 'service') state.current = 'service'
      return route.fulfill({ json: { status: 'succeeded', data: { id: sessionId, session_id: sessionId, space_id: space, agent_id: 'agent-layout' } } })
    }
    else if (path.endsWith('/attention')) data = { items: [], counts: { needs_you: 0, unread: 0 } }
    else return route.fulfill({ status: 404, json: { detail: 'Unavailable in free-model fixture' } })
    return route.fulfill({ json: data })
  })
  await page.goto(`${baseUrl}/spaces/${space}/agents/agent-layout/chat?session=${sessionId}`)
  return { context, page, errors, saves }
}

async function shot(page, name) {
  await page.evaluate(() => Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => undefined))))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await page.getByText(/此页面出错了|This page encountered an error/).count(), 0, `${name}: the page crashed`)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${name}: horizontal overflow`)
  await page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' })
}

const copy = {
  en: {
    settings: 'Conversation settings · 1',
    service: 'This model service · MiniMax (2)',
    free: 'OpenCode free models (13)',
    freeBare: 'OpenCode free models',
    model: 'Big Pickle',
    confirm: 'Use Big Pickle',
    confirmLast: `Use ${lastFree.name}`,
    cancel: 'Keep the current source',
    unavailable: 'You cannot use this model service in this Space now. This conversation stays on the free model until you can.',
    unverified: 'This Host has not reported which OpenCode models are free, so none is offered here. Update the Host daemon and OpenCode, then refresh.',
  },
  'zh-CN': {
    settings: '对话设置 · 1',
    service: '当前模型服务 · MiniMax（2 个）',
    free: 'OpenCode 免费模型（13 个）',
    freeBare: 'OpenCode 免费模型',
    model: 'Big Pickle',
    confirm: '使用 Big Pickle',
    confirmLast: `使用 ${lastFree.name}`,
    cancel: '保持当前来源',
    unavailable: '你现在不能在此空间使用该模型服务。此对话会留在免费模型，直到你可以再用。',
    unverified: '这台主机还没有报告哪些 OpenCode 模型免费，所以这里不提供免费模型。请更新主机守护进程和 OpenCode 后刷新。',
  },
}

test('an API-bound OpenCode conversation distinguishes its service from free models and confirms a source switch', async () => {
  const variants = []
  for (const locale of ['en', 'zh-CN']) for (const theme of ['light', 'dark']) for (const width of [390, 1280]) variants.push({ locale, theme, width })
  for (const { locale, theme, width } of variants) {
    const state = { current: 'service', usable: true, service: { provider_id: 'provider-shown', provider_name: 'MiniMax', models: serviceModels.map(({ value, name }) => ({ value, name })), unavailable: null } }
    const { context, page, errors, saves } = await openChat({ locale, theme, width, state })
    const text = copy[locale]
    try {
      await page.getByRole('button', { name: text.settings, exact: true }).click()
      const dialog = page.getByRole('dialog', { name: locale === 'en' ? 'Conversation settings' : '对话设置' })
      const model = dialog.getByRole('button', { name: 'Model', exact: true })
      await model.click()
      await page.getByText(text.service, { exact: true }).waitFor()
      await page.getByText(text.free, { exact: true }).waitFor()
      await page.getByRole('option', { name: text.model, exact: true }).waitFor()
      assert.equal(await page.getByRole('option').count(), serviceModels.length + freeModels.length)
      await shot(page, `${locale}-${theme}-${width}-groups`)
      // The menu scrolls; the last free model is reachable and selectable.
      const last = page.getByRole('option', { name: lastFree.name, exact: true })
      await last.scrollIntoViewIfNeeded()
      assert.ok(await last.isVisible() && await last.isEnabled(), 'the last free model is reachable')
      await shot(page, `${locale}-${theme}-${width}-groups-end`)
      await page.getByRole('option', { name: text.model, exact: true }).click()
      assert.equal(saves.length, 0, 'selecting a free model must not save before confirmation')
      await page.getByRole('button', { name: 'Model', exact: true }).filter({ hasText: 'MiniMax-M4' }).waitFor()
      const panel = page.getByRole('group', { name: locale === 'en' ? 'Model source of Assistant' : 'Assistant 的模型来源' })
      await panel.getByText(locale === 'en' ? 'not billed through this service' : '不通过该服务计费').waitFor()
      await shot(page, `${locale}-${theme}-${width}-confirm`)
      await panel.getByRole('button', { name: text.cancel, exact: true }).click()
      await panel.waitFor({ state: 'hidden' })
      assert.equal(saves.length, 0)
      await model.click()
      const lastAgain = page.getByRole('option', { name: lastFree.name, exact: true })
      await lastAgain.scrollIntoViewIfNeeded()
      await lastAgain.click()
      await panel.getByRole('button', { name: text.confirmLast, exact: true }).click()
      await page.getByRole('button', { name: 'Model', exact: true }).filter({ hasText: 'Big Pickle' }).waitFor()
      assert.equal(saves.length, 1)
      assert.deepEqual(saves[0].model_source, { source: 'native_free', model: lastFree.value })
      assert.equal(saves[0].session_config, undefined)
      assert.equal(saves[0].adopt_backend, undefined)
      assert.equal(errors.length, 0, errors.join('\n'))
    } finally {
      await context.close()
    }
  }

  const state = {
    current: 'service', usable: false,
    service: { provider_id: null, provider_name: null, models: [], unavailable: 'provider_unavailable' },
  }
  const { context, page, errors, saves } = await openChat({ locale: 'zh-CN', theme: 'dark', width: 390, state })
  try {
    await page.getByRole('button', { name: copy['zh-CN'].settings, exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Model', exact: true }).click()
    const blocked = page.getByRole('option', { name: copy['zh-CN'].unavailable, exact: true })
    await blocked.waitFor()
    assert.ok(await blocked.isDisabled())
    await page.getByRole('option', { name: copy['zh-CN'].model, exact: true }).click()
    await shot(page, 'zh-CN-dark-390-service-unavailable')
    await page.getByRole('button', { name: copy['zh-CN'].confirm, exact: true }).click()
    await page.getByRole('button', { name: 'Model', exact: true }).filter({ hasText: 'Big Pickle' }).waitFor()
    assert.deepEqual(saves[0].model_source, { source: 'native_free', model: 'opencode/big-pickle' })
    assert.equal(errors.length, 0, errors.join('\n'))
  } finally {
    await context.close()
  }
})

test('a Host that did not report OpenCode prices offers no free model and says why', async () => {
  for (const [locale, theme, width] of [['zh-CN', 'dark', 390], ['en', 'light', 1280], ['en', 'dark', 390], ['zh-CN', 'light', 1280]]) {
    const state = {
      current: 'service', usable: true,
      service: { provider_id: 'provider-shown', provider_name: 'MiniMax', models: serviceModels.map(({ value, name }) => ({ value, name })), unavailable: null },
      free: { models: [], unavailable: 'prices_unverified' },
    }
    const { context, page, errors, saves } = await openChat({ locale, theme, width, state })
    const text = copy[locale]
    try {
      await page.getByRole('button', { name: text.settings, exact: true }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Model', exact: true }).click()
      await page.getByText(text.freeBare, { exact: true }).waitFor()
      const notice = page.getByRole('option', { name: text.unverified, exact: true })
      await notice.waitFor()
      assert.ok(await notice.isDisabled())
      assert.equal(await page.getByRole('option').count(), serviceModels.length + 1)
      await shot(page, `${locale}-${theme}-${width}-prices-unverified`)
      assert.equal(saves.length, 0)
      assert.equal(errors.length, 0, errors.join('\n'))
    } finally {
      await context.close()
    }
  }
})
