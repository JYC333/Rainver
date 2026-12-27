// The accounts of a CLI in a Room conversation of the built app: one model menu
// for all of them, their usage once each, and the choice per CLI and per Agent.
// Every request is mocked. No account, Host or model call is made.
import { AGENT_OPERATION_SCHEMAS } from '@rainver/protocol'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const shots = process.env.ACCOUNT_MODEL_SHOTS ?? '/tmp/rainver-account-models'
const now = '2026-12-26T09:00:00.000Z', space = 'space-a', agent = 'agent-a', paid = 'aaaaaaaaaa'
const project = { id: 'project-a', space_id: space, name: 'Parser', status: 'active', current_user_can_read: true, current_user_can_write: true }
const room = { id: 'room-a', space_id: space, project_id: project.id, project_folder_id: null, created_by_user_id: 'user-a', title: 'Parser', status: 'active', is_mainline: true, created_at: now, updated_at: now }
const conversation = { id: 'session-a', space_id: space, room_id: room.id, project_id: project.id, project_folder_id: null, title: 'Split the tokenizer', status: 'active', created_at: now, updated_at: now }
const detail = { room, viewer_can_write: true, other_member_names: [], agent_count: 1,
  user_members: [{ id: 'member-u', space_id: space, room_id: room.id, user_id: 'user-a', role: 'owner', status: 'active', created_at: now, updated_at: now }],
  agent_members: [{ id: 'member-a', space_id: space, room_id: room.id, agent_id: agent, agent_name: 'Antigravity', agent_kind: 'standard', role: 'manager', status: 'active', trigger_policy: 'owner_only', created_at: now, updated_at: now }] }
const pin = { agent_id: agent, runtime_profile_id: 'profile-a', runtime_key: 'acp_antigravity_acp', runtime_installation: 'own' }
const message = { id: 'message-a', space_id: space, session_id: conversation.id, user_id: 'user-a', sender_agent_id: null, role: 'user', content: 'Split the tokenizer out of the parser.', metadata_json: {}, created_at: now }
const pageOf = items => ({ items, total: items.length, limit: 100, offset: 0 })
const choice = (value, name) => ({ value, name, description: null, group: null })
const common = [choice('gemini-helium', 'Gemini Helium'), choice('gemini-4-hydrogen', 'Gemini 4 Hydrogen')]
const extra = [choice('gemini-4-neon', 'Gemini 4 Neon'), choice('gemini-4-carbon', 'Gemini 4 Carbon'), choice('claude-opus-5-5', 'Claude Opus 5.5'), choice('claude-sonnet-5-5', 'Claude Sonnet 5.5')]
const text = {
  'zh-CN': { settings: '对话设置 · 1', heading: '仅「付费账号」可用', some: '部分账号可用', label: 'Antigravity 换账号', confirm: '换到「付费账号」', paid: '付费账号', other: '工作账号',
    usage: /^用量与账号/, help: '这些数字怎么看', choose: 'Antigravity 使用的账号', save: '保存', own: 'Reviewer · 单独指定', follow: /^跟随统一设置/, ownOne: '单独指定 · 付费账号' },
  en: { settings: 'Conversation settings · 1', heading: 'Only “Paid”', some: 'Some accounts only', label: 'Change the account of Antigravity', confirm: 'Change to “Paid”', paid: 'Paid', other: 'Work',
    usage: /^Usage and accounts/, help: 'About these figures', choose: 'Account for Antigravity', save: 'Save', own: 'Reviewer · Set separately', follow: /^Same as the CLI/, ownOne: 'Set separately · Paid' },
}

let server, browser, origin
before(async () => {
  await mkdir(shots, { recursive: true })
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

/** Two Agents on one Codex login, two on Antigravity's accounts; one of those has its own. */
function sharedAccounts(L) {
  const window = (id, group, utilization, hours) => ({ id, label: id, group, utilization, resets: new Date(Date.now() + hours * 3600_000).toISOString(), checked_at: new Date().toISOString() })
  const account = (ref, label, in_use, windows) => ({ account: ref, installation: ref === 'default' ? 'own' : `own~${ref}`, label, problem: null, in_use, windows })
  const entry = { host_id: 'host-a', host_name: 'laptop', copy: 'own', choice: null, source: 'agent', cli_choice: null, cli_source: 'agent', idle_summary: { enabled: false, min_tokens: 200_000 }, idle_summary_source: 'default',
    idle_summary_available: true, can_refresh: true, can_summarize: true }
  const codex = { ...entry, runtime_key: 'codex_cli', runtime_name: 'Codex', accounts: [account('default', null, true, [window('five_hour', 'account', 42, 2.5), window('seven_day', 'account', 61, 70)])] }
  const both = { mode: 'auto', accounts: ['default', paid], strategy: 'balanced', new_max_pct: 90, keep_max_pct: 98 }
  const google = { ...entry, runtime_key: 'acp_antigravity_acp', runtime_name: 'Antigravity', choice: both, source: 'cli', cli_choice: both, cli_source: 'cli',
    accounts: [account('default', null, false, [window('gemini-weekly', 'native', 100, 50), window('3p-weekly', 'third_party', 20, 50)]),
      account(paid, L.paid, true, [window('gemini-5h', 'native', 12, 3), window('gemini-weekly', 'native', 30, 90), window('3p-5h', 'third_party', 0, 4.9), window('3p-weekly', 'third_party', 93, 160)]), account('bbbbbbbbbb', L.other, false, [window('gemini-weekly', 'native', 55, 90)])] }
  return [{ ...google, agent_id: agent }, { ...google, agent_id: 'agent-b', choice: { mode: 'fixed', account: paid }, source: 'conversation' }, { ...codex, agent_id: 'agent-c' }, { ...codex, agent_id: 'agent-d' },
    { ...entry, agent_id: 'agent-e', runtime_key: 'acp_minimax_code', runtime_name: 'MiniMax Code', can_refresh: false, accounts: [account('default', null, true, [])] }]
}
const otherAgents = [['agent-b', 'Reviewer'], ['agent-c', 'Codex'], ['agent-d', 'Assistant'], ['agent-e', 'MiniMax'], ['agent-f', 'Opencode']]
/** One plan: linked to MiniMax Code, whose own login nothing can read, and used directly by Opencode. */
const linkedPlan = { key: 'provider:plan-mini', state: 'available', provider_id: 'plan-mini', label: 'MiniMax', agent_ids: ['agent-e', 'agent-f'], via: ['cli_link', 'model_provider'] }

const planRead = (status, result) => ({ id: 'plan-read', space_id: space, kind: 'provider_plan_usage_refresh', job_id: 'job-plan', status, error: null, created_at: now, updated_at: now, result })

async function open({ locale, theme, width, mode, three = false, shared = false }) {
  const L = text[locale], saves = [], errors = []
  const agentAccounts = shared ? sharedAccounts(L) : []
  const members = shared ? [...detail.agent_members, ...otherAgents.map(([id, name]) => ({ ...detail.agent_members[0], id: `member-${id}`, agent_id: id, agent_name: name, role: 'member' }))] : detail.agent_members
  const pins = members.map(member => ({ ...pin, agent_id: member.agent_id }))
  const state = { mode, onPaid: false, model: common[0].value }
  const page = await browser.newPage({ viewport: { width, height: 820 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(10_000)
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(([locale, theme, id]) => {
    localStorage.setItem('rainver:locale', locale)
    localStorage.setItem('rainver:theme', theme)
    localStorage.setItem(`project.sidecar.${id}.open`, 'false')
  }, [locale, theme, project.id])
  const catalog = () => ({
    options: [{ runtime_profile_id: pin.runtime_profile_id, runtime_key: pin.runtime_key, name: 'Antigravity', usable: true, model_name: null,
      session_config_options: [{ id: 'model', name: 'Model', description: null, category: 'model', type: 'select', current_value: 'default',
        options: [choice('default', null), ...common, ...(state.onPaid ? extra : [])] }],
      account_models: { mode: state.mode, accounts: [{ account: 'default', label: null }, { account: paid, label: L.paid }, ...(three ? [{ account: 'bbbbbbbbbb', label: L.other }] : [])],
        models: [...common.map(model => ({ ...model, accounts: ['default', paid, ...(three ? ['bbbbbbbbbb'] : [])] })), ...extra.map(model => ({ ...model, accounts: [paid] }))] } }],
    binding: { runtime_profile_id: pin.runtime_profile_id, runtime_key: pin.runtime_key },
    session_config: [{ id: 'model', type: 'select', category: 'model', value: state.model }],
  })
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v1', '')
    const json = (data, status = 200) => route.fulfill({ json: data, status })
    if (path === '/actions/conversation.session_config.save') {
      const body = route.request().postDataJSON()
      AGENT_OPERATION_SCHEMAS['conversation.session_config.save'].input.parse(body)
      saves.push(body)
      if (body.account_choice) {
        const { scope, choice } = body.account_choice
        for (const entry of agentAccounts.filter(entry => entry.runtime_key === pin.runtime_key)) {
          if (scope === 'cli') Object.assign(entry, { cli_choice: choice, cli_source: 'cli' }, entry.source === 'conversation' ? {} : { choice, source: 'cli' })
          else if (entry.agent_id === body.agent_id) Object.assign(entry, choice ? { choice, source: 'conversation' } : { choice: entry.cli_choice, source: 'cli' })
          if (entry.choice?.mode === 'fixed') for (const account of entry.accounts) account.in_use = account.account === entry.choice.account
        }
      }
      if (body.account_model) { state.onPaid = true; state.mode = 'fixed'; state.model = body.account_model.model }
      if (body.session_config) state.model = body.session_config.find(item => item.category === 'model').value
      return json({ status: 'succeeded', data: { id: conversation.id, session_id: conversation.id, space_id: space, agent_id: agent } })
    }
    if (path.endsWith('/conversation-backends')) return json(catalog())
    const session = `/rooms/${room.id}/conversations/${conversation.id}`
    const known = {
      '/me': { id: 'user-a', display_name: 'Casey', default_space_id: space, account_handle: 'account-a' },
      '/me/summary': { spaces: [], accessible_spaces_count: 1, recent_runs: [], recent_participation: [], pending_proposals_count: 0, assigned_tasks_count: 0 },
      '/me/spaces': [{ id: space, name: 'Personal', type: 'personal', role: 'owner' }],
      '/me/tasks': pageOf([]), '/me/timeline': [], '/me/pending': [], '/agents': [], '/skills/available': [],
      '/me/plugins/effective': { spaces: [] }, '/conversation-inputs/voice': { available: false },
      '/me/keyboard-shortcuts/voice_record': { binding: 'default' }, '/me/agent-attention/views': { status: 'succeeded', data: { read_count: 0, read_states: [] } },
      '/me/agent-attention/conversation-status': { items: [] }, '/me/assistant/latest-reply': { reply_id: null }, [`/spaces/${space}/members`]: [],
      [`/sessions/${conversation.id}/workspace-changes`]: { items: [] },
      '/rooms': pageOf([room]), '/projects': pageOf([project]), '/rooms/pending-approvals': pageOf([]), '/proposals': pageOf([]),
      [`/projects/${project.id}`]: project, [`/projects/${project.id}/overview`]: { project, brief: null, attention: [] }, [`/projects/${project.id}/readers`]: { readers: [] },
      [`/projects/${project.id}/rooms`]: { ...pageOf([{ room, other_member_names: [], person_count: 1, agent_count: 1, conversation_count: 1, last_activity_at: null }]), viewer_can_write: true },
      [`/projects/${project.id}/conversations`]: { items: [], empty_rooms: [], total: 0, limit: 3, offset: 0, viewer_can_write: true },
      [`/rooms/${room.id}`]: { ...detail, agent_members: members }, [`/rooms/${room.id}/conversations`]: pageOf([conversation]),
      [`${session}/messages`]: { ...pageOf([message]), conversation, task_group_ids: [], queued: [] },
      [`${session}/discussions`]: { items: [] }, [`${session}/quota`]: { warn_pct: 80, reserve_pct: 90, logins: [], holds: [], agent_accounts: agentAccounts, plan_sources: shared ? [linkedPlan] : [] },
      '/providers/plan-mini/plan-usage': { status: 'succeeded', data: planRead('pending', null) },
      '/system/commands/plan-read': planRead('succeeded', { provider_id: 'plan-mini', checked_at: new Date().toISOString(), windows: [
        { id: 'session-0', label: '5h', used_pct: 22, resets_at: new Date(Date.now() + 3 * 3600_000).toISOString() }, { id: 'week-0', label: '7d', used_pct: 4, resets_at: new Date(Date.now() + 90 * 3600_000).toISOString() }] }),
      [`/sessions/${conversation.id}/input-files`]: { items: [], truncated: false },
      [`/sessions/${conversation.id}/execution-context`]: { summary: { session_id: conversation.id, state: 'initialized', participant_agent_ids: pins.map(entry => entry.agent_id), host: null, runtime: pin, runtimes: pins,
        primary: null, attachments: [], dispatch_locked: false, queue_paused_at: null, can_send: true, blocked_reason: null }, available_hosts: [], available_runtime_profiles: [], available_primary_locations: [] },
      [`/runtime-context/room-conversations/${conversation.id}/retrieval`]: { work_context_scope_id: null, enabled: false, preferred_domains: [], setup_version: null },
    }
    return path in known ? json(known[path]) : json({ detail: 'Not in this fixture' }, 404)
  })
  await page.goto(`${origin}/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${conversation.id}`)
  if (!shared) await page.getByRole('button', { name: L.settings, exact: true }).click()
  const model = page.getByRole('dialog').getByRole('button', { name: 'Model', exact: true })
  const shot = async name => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${name}: horizontal overflow`)
    await page.screenshot({ path: `${shots}/${name}-${locale}-${theme}-${width}.png`, animations: 'disabled' })
  }
  return { page, model, saves, errors, shot, L }
}

for (const [locale, theme, width] of [['zh-CN', 'dark', 1280], ['zh-CN', 'light', 390], ['zh-CN', 'dark', 390], ['zh-CN', 'light', 1280], ['en', 'dark', 390]]) {
  test(`one menu for both accounts (${locale}, ${theme}, ${width}px)`, async () => {
    const auto = await open({ locale, theme, width, mode: 'auto' })
    try {
      await auto.model.click()
      await auto.page.getByText(auto.L.heading, { exact: true }).waitFor()
      assert.equal(await auto.page.getByRole('option').count(), 1 + common.length + extra.length, 'each model once')
      await auto.shot('auto-menu')
      await auto.page.getByRole('option', { name: 'Claude Opus 5.5', exact: true }).click()
      await auto.model.filter({ hasText: 'Claude Opus 5.5' }).waitFor()
      await auto.page.waitForFunction(() => !document.querySelector('[role=dialog] [role=status]'))
      assert.equal(auto.saves[0].session_config.at(-1).value, 'claude-opus-5-5')
      assert.equal(await auto.page.getByRole('dialog').getByRole('note').count(), 0, 'a ticked account\'s model is not called missing')
      await auto.shot('auto-chosen')
      assert.deepEqual(auto.errors, [])
    } finally { await auto.page.close() }

    const fixed = await open({ locale, theme, width, mode: 'fixed' })
    try {
      await fixed.model.click()
      await fixed.page.getByRole('option', { name: 'Claude Opus 5.5', exact: true }).click()
      const panel = fixed.page.getByRole('group', { name: fixed.L.label })
      await panel.waitFor()
      assert.equal(fixed.saves.length, 0, 'nothing moves before the person confirms')
      await fixed.shot('fixed-confirm')
      await panel.getByRole('button', { name: fixed.L.confirm, exact: true }).click()
      await fixed.model.filter({ hasText: 'Claude Opus 5.5' }).waitFor()
      assert.deepEqual(fixed.saves.map(save => save.account_model), [{ account: paid, model: 'claude-opus-5-5' }])
      assert.deepEqual(fixed.errors, [])
    } finally { await fixed.page.close() }
  })
}

test('three accounts share one heading that names none of them', async () => {
  const { page, model, shot, L } = await open({ locale: 'zh-CN', theme: 'dark', width: 1280, mode: 'auto', three: true })
  try {
    await model.click()
    await page.getByText(L.some, { exact: true }).waitFor()
    await shot('three-menu')
  } finally { await page.close() }
})

for (const [locale, theme, width] of [['zh-CN', 'dark', 1280], ['zh-CN', 'light', 1280], ['zh-CN', 'dark', 390], ['zh-CN', 'light', 390], ['en', 'light', 390], ['en', 'dark', 1280]]) {
  test(`each account once, chosen per CLI and for one Agent (${locale}, ${theme}, ${width}px)`, async () => {
    const { page, saves, errors, shot, L } = await open({ locale, theme, width, mode: 'auto', shared: true })
    try {
      await page.getByRole('button', { name: L.usage }).click()
      const cli = page.getByRole('region', { name: 'Antigravity', exact: true })
      await cli.waitFor()
      assert.equal(await page.getByRole('region', { name: 'Codex', exact: true }).count(), 1, 'one card for the two Agents on Codex')
      const mini = page.getByRole('region', { name: 'MiniMax', exact: true })
      await mini.getByText('22%').first().waitFor()
      assert.equal(await page.getByRole('region', { name: /MiniMax/ }).count(), 1, 'one plan, one card')
      await mini.getByText('Opencode', { exact: true }).waitFor()
      await mini.getByText(/ · MiniMax Code$/).waitFor()
      await shot('usage')
      await mini.scrollIntoViewIfNeeded()
      await shot('usage-linked-plan')
      // Compact: an allowance's windows stay whole, and side by side where there is room.
      const lines = cli.getByText('Gemini', { exact: true }).first().locator('..').locator('span.whitespace-nowrap')
      const [short, week] = await Promise.all([lines.nth(0).boundingBox(), lines.nth(1).boundingBox()])
      assert.ok(short.height < 24 && week.height < 24, 'a window is one line')
      if (width >= 1280) assert.equal(short.y, week.y, 'one line per allowance')
      // How much is used and how much of the time has passed, both without a click.
      await lines.nth(0).getByText(/^(时间|Time) 40%$/).waitFor()
      await cli.getByRole('button', { name: L.paid, exact: true }).click()
      await page.getByRole('button', { name: L.help, exact: true }).click()
      await shot('usage-open')
      await page.getByRole('button', { name: L.help, exact: true }).click()
      await cli.getByRole('button', { name: L.paid, exact: true }).click()
      await cli.getByRole('button', { name: L.choose, exact: true }).click()
      const ticks = cli.getByRole('checkbox')
      await cli.getByRole('checkbox', { name: L.other }).check()
      await shot('usage-choose')
      assert.equal(saves.length, 0, 'nothing changes before it is saved')
      assert.ok(await ticks.count() >= 3)
      await cli.getByRole('button', { name: L.save, exact: true }).click()
      await ticks.first().waitFor({ state: 'detached' })
      await cli.getByRole('button', { name: L.own, exact: true }).click()
      // The Agent's own settings, open at the Agent that was asked for.
      const dialog = page.getByRole('dialog').locator('[data-agent-settings="agent-b"]')
      const account = dialog.getByRole('button', { name: L.choose, exact: true })
      await account.filter({ hasText: L.ownOne }).waitFor()
      // In view, still and not covered.
      await account.click({ trial: true })
      await shot('agent-own')
      await account.click()
      await page.getByRole('option', { name: L.follow }).click()
      await dialog.getByRole('status').waitFor()
      assert.deepEqual(saves.map(save => [save.agent_id, save.account_choice.scope, save.account_choice.choice?.accounts ?? null]),
        [[agent, 'cli', ['default', paid, 'bbbbbbbbbb']], ['agent-b', 'agent', null]])
      assert.deepEqual(errors, [])
    } finally { await page.close() }
  })
}
