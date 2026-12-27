// Cursor native model settings: temporary empty model list vs recovered
// selectable model catalog vs truly absent model, in dark/light and zh-CN/en.
// Every API request is mocked; no account, Host, or vendor CLI is touched.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const shots = process.env.CURSOR_MODEL_SHOTS ?? '/tmp/rainver-cursor-model-shots'
const space = 'space-cursor-ui'
const sessionId = 'session-cursor-ui'
const now = '2026-12-20T01:00:00.000Z'
const pageOf = items => ({ items, total: items.length, limit: 100, offset: 0 })

const modeOnlyOptions = [
  {
    id: 'mode', name: 'Mode', description: null, category: 'mode', type: 'select', current_value: 'agent',
    options: [
      { value: 'agent', name: 'Agent', description: null, group: null },
      { value: 'plan', name: 'Plan', description: null, group: null },
    ],
  },
]

const recoveredOptions = [
  ...modeOnlyOptions,
  {
    id: 'model', name: 'Model', description: null, category: 'model', type: 'select', current_value: 'default',
    options: [
      { value: 'default', name: 'Auto', description: null, group: null },
      { value: 'claude-4.5-sonnet', name: 'Claude 4.5 Sonnet', description: null, group: null },
      { value: 'gpt-5.2', name: 'GPT-5.2', description: null, group: null },
    ],
  },
]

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

async function runScenario({ locale, theme, width }) {
  const state = {
    phase: 'partial', // 'partial' (mode-only) -> 'transient_503' -> 'recovered'
    liveBackendsCalls: 0,
    saved: [{ id: 'model', type: 'select', category: 'model', value: 'default[]' }],
  }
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
    if (path === '/me') data = { id: 'user-1', name: 'Tester', email: 'tester@example.test', default_space_id: space, instance_role: 'member' }
    else if (path === '/me/spaces') data = [{ id: space, name: 'Personal', type: 'personal', role: 'owner' }]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/me/summary') data = { pending_proposals_count: 0, assigned_tasks_count: 0, recent_runs: [], recent_participation: [], accessible_spaces_count: 1, spaces: [{ space_id: space, name: 'Personal', type: 'personal', pending_proposals_count: 0, assigned_tasks_count: 0, recent_failed_runs_count: 0 }] }
    else if (path === '/me/timeline' || path === '/me/pending' || path === '/agents' || path.endsWith('/members')) data = []
    else if (path === '/me/tasks' || path === '/projects' || path === '/rooms' || path === '/proposals') data = pageOf([])
    else if (path === '/agents/agent-cursor') data = { id: 'agent-cursor', space_id: space, name: 'Cursor', status: 'active', agent_kind: 'standard', created_at: now, updated_at: now }
    else if (path.endsWith('/conversation-backends')) {
      const isLive = new URL(route.request().url()).searchParams.get('catalog') !== 'local'
      if (isLive) {
        state.liveBackendsCalls += 1
        // After the dialog opens with mode-only partial options, the first automatic
        // retry fails transiently with 503 and the next retry recovers to 200 in place.
        if (state.phase === 'transient_503') {
          state.phase = 'recovered'
          return route.fulfill({ status: 503, json: { detail: 'Host temporarily unavailable' } })
        }
      }
      data = {
        options: [{
          runtime_profile_id: 'profile-cursor',
          name: 'Cursor Native',
          runtime_key: 'acp_cursor',
          runtime_name: 'Cursor',
          runtime_installation: 'managed:2026.12.15',
          model_name: null,
          usable: true,
          reason: null,
          host_bound: true,
          host_id: 'host-1',
          host_name: 'Personal Host',
          host_online: true,
          host_owner_is_me: true,
          workspace_mode: 'managed',
          session_config_options: state.phase === 'recovered' ? recoveredOptions : modeOnlyOptions,
        }],
        binding: { runtime_profile_id: 'profile-cursor', runtime_key: 'acp_cursor' },
        session_config: state.saved,
        allow_quota_model_switch: false,
        allow_quota_auto_continue: false,
      }
    }
    else if (path === '/hosts') data = { items: [{ id: 'host-1', name: 'Personal Host', kind: 'remote', status: 'online', managed_workspaces_json: [] }] }
    else if (path.endsWith('/messages')) data = []
    else if (path.endsWith('/retrieval')) data = { enabled: false, preferred_domains: [] }
    else if (path === '/skills/available') data = []
    else if (path === '/actions/conversation.session_config.save' && method === 'POST') {
      const body = route.request().postDataJSON()
      saves.push(body)
      state.saved = body.session_config
      return route.fulfill({ json: { status: 'succeeded', data: { id: sessionId, session_id: sessionId, space_id: space, agent_id: 'agent-cursor' } } })
    }
    else if (path.endsWith('/attention')) data = { items: [], counts: { needs_you: 0, unread: 0 } }
    else return route.fulfill({ status: 404, json: { detail: 'Mocked 404' } })
    return route.fulfill({ json: data })
  })

  await page.goto(`${baseUrl}/spaces/${space}/agents/agent-cursor/chat?session=${sessionId}`)
  const trigger = page.getByRole('button', { name: locale === 'zh-CN' ? /对话设置/ : /Conversation settings/ })
  await trigger.waitFor({ state: 'visible' })
  await trigger.click()

  const dialog = page.getByRole('dialog')
  await dialog.waitFor({ state: 'visible' })
  const unavailableNote = dialog.getByRole('note')
  await unavailableNote.waitFor({ state: 'visible' })
  const noteText = await unavailableNote.textContent()
  if (locale === 'zh-CN') {
    assert.match(noteText ?? '', /暂时无法获取模型列表.*default\[\]/)
    assert.doesNotMatch(noteText ?? '', /最新模型列表未列出/)
  } else {
    assert.match(noteText ?? '', /Model list is temporarily unavailable.*default\[\]/)
    assert.doesNotMatch(noteText ?? '', /absent from the latest model list/)
  }
  await page.screenshot({ path: `${shots}/cursor-unavailable-${locale}-${theme}-${width}.png`, animations: 'disabled' })

  // Arm transient 503 on the first automatic retry, followed by 200 recovery WITHOUT
  // closing and reopening the dialog! Bounded open-dialog recovery survives the 503,
  // loads the model list in place, preserves `default[]` with the calm legacy-format
  // note (NOT a retirement/absent warning), and opens the menu cleanly.
  state.phase = 'transient_503'
  const modelButton = dialog.getByRole('button', { name: 'Model' })
  await modelButton.waitFor({ state: 'visible', timeout: 10_000 })
  assert.ok(state.liveBackendsCalls >= 3, `expected open + 503 retry + 200 recovery, got ${state.liveBackendsCalls}`)
  assert.match((await modelButton.textContent()) ?? '', /default\[\]/)
  const legacyText = await dialog.getByRole('note').textContent()
  if (locale === 'zh-CN') {
    assert.match(legacyText ?? '', /已保留旧格式模型.*default\[\]/)
    assert.doesNotMatch(legacyText ?? '', /最新模型列表未列出/)
  } else {
    assert.match(legacyText ?? '', /Saved legacy model format.*default\[\].*kept for compatibility/)
    assert.doesNotMatch(legacyText ?? '', /absent from the latest model list/)
  }
  await page.screenshot({ path: `${shots}/cursor-recovered-${locale}-${theme}-${width}.png`, animations: 'disabled' })

  // Open the model switcher menu while `default[]` is current and verify choices are selectable.
  await modelButton.click()
  const gptOption = page.getByRole('option', { name: 'GPT-5.2' })
  await gptOption.waitFor({ state: 'visible' })
  await page.screenshot({ path: `${shots}/cursor-menu-${locale}-${theme}-${width}.png`, animations: 'disabled' })

  await gptOption.click()
  await dialog.getByRole('button', { name: 'Model' }).filter({ hasText: 'GPT-5.2' }).waitFor({ state: 'visible' })
  await dialog.getByRole('note').first().waitFor({ state: 'detached' })
  assert.equal(saves.length, 1)
  assert.equal(await dialog.getByRole('note').count(), 0)
  await page.screenshot({ path: `${shots}/cursor-switched-${locale}-${theme}-${width}.png`, animations: 'disabled' })

  assert.deepEqual(errors, [])
  await context.close()
}

test('Cursor model list temporary unavailability and recovery across themes and locales', async () => {
  await runScenario({ locale: 'zh-CN', theme: 'dark', width: 1280 })
  await runScenario({ locale: 'zh-CN', theme: 'light', width: 1280 })
  await runScenario({ locale: 'en', theme: 'dark', width: 1280 })
  await runScenario({ locale: 'en', theme: 'light', width: 390 })
})
