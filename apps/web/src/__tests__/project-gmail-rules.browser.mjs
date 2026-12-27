import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { phdPluginId, phdDescriptor } from './phd-plugin-fixture.mjs'
import { gmailUiEn } from '../i18n/gmailUi.en.ts'
import { gmailUiZhCN } from '../i18n/gmailUi.zh-CN.ts'

// The built app's Project Gmail rules (ADR 0040) on the PhD Application board with synthetic APIs only (no Google, no
// mailbox): every Project rule — the editor's own mailbox's too — with the server's controls, a new rule on a mailbox the
// editor chooses among two offers, and the in-place change form with its missed-mail check. Both themes and bundled
// locales at a phone and a desktop width. Screenshots go to GMAIL_RULE_SHOTS (default /tmp/rainver-gmail-rule-shots).
const shots = process.env.GMAIL_RULE_SHOTS ?? '/tmp/rainver-gmail-rule-shots'
mkdirSync(shots, { recursive: true })
const now = '2026-12-20T09:00:00.000Z'
const space = { id: 'space-rules', name: 'Lab Space', type: 'team', role: 'member' }
const projectFor = canWrite => ({ id: 'project-rules', space_id: space.id, owner_user_id: 'user-other', name: 'PhD applications 2027', description: null, status: 'active', current_focus: null,
  settings_json: null, active_brief_version_id: null, created_at: now, updated_at: now, archived_at: null, current_user_can_read: true, current_user_can_write: canWrite })
const project = projectFor(true)
const authority = allowed => ({ ownership: 'project',
  manage: { capability: 'manage', allowed, reason: allowed ? null : 'project_write_required', next_step: allowed ? 'none' : 'ask_project_editor' },
  execute: { capability: 'execute', allowed: true, reason: null, next_step: 'none' }, notify: { capability: 'notify', allowed: true, reason: null, next_step: 'none' } })
const rule = over => ({ digest_id: 'rule-own', owner_user_id: 'user-avery', owner_name: 'Avery', mine: true, status: 'active', effects: ['interview', 'deadline'],
  agent_name: 'Mail Assistant', model_label: 'synthetic-model-a (Default)', covered_until: now, last_delivered_at: now,
  last_run: { status: 'delivered', finished_at: now, error_code: null }, last_error_code: null, retry_at: null, failure_count: 0,
  monitoring: { mode: 'scheduled', check_interval_seconds: 300, action: 'none', daily_check: { local_time: '08:00', time_zone: 'Europe/Berlin' } },
  ownership: 'project', include_sent: false, waiting_on: null, authority: authority(true),
  can_pause: true, can_resume: false, can_stop: true, can_change_schedule: true, can_check_now: true, mailbox_tag: 'a1b2c3', ...over })
const offer = over => ({ grant_id: 'grant-a', project_id: project.id, owner_user_id: 'user-avery', owner_name: 'Avery', mine: true, resource_kind: 'gmail_mailbox',
  resource_id: 'conn-a', resource_label: 'Gmail (avery@example.test) · a1b2c3', purposes: ['application_update'], member_scope: 'future', member_user_ids: null, task_ids: null,
  hidden_task_count: 0, read_scope: {}, outputs: null, max_tasks: null, max_runs_per_day: null, expires_at: null, status: 'active', end_reason: null, revision: 1,
  created_at: now, updated_at: now, can_use: true, unavailable_reason: null, tasks_in_use: 1, runs_last_day: 0, execution_label: 'Mail Assistant · synthetic-model-a',
  execution_agent_id: 'agent-mail', ...over })

/** `editor` false: Avery only reads the Project — their own offer is then `project_write_required`, as the server says. */
async function mockApi(page, calls, missed, editor = true) {
  const project = projectFor(editor)
  // The Project's mainline Room, which the desktop board shows beside it (nothing in it).
  const mainline = { id: 'room-rules', space_id: space.id, project_id: project.id, created_by_user_id: 'user-other', title: project.name, status: 'active',
    created_at: now, updated_at: now, archived_at: null }
  const readOnly = { can_pause: false, can_resume: false, can_stop: false, can_change_schedule: false, can_check_now: false, authority: authority(false) }
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return route.abort()
    if (!url.pathname.startsWith('/api/v1/')) return route.fallback()
    const path = url.pathname.replace('/api/v1', '')
    const method = route.request().method()
    const ok = data => route.fulfill({ json: data, headers: { 'cache-control': 'private, no-store' } })
    const receipt = data => ok({ status: 'succeeded', data })
    if (path === '/me') return ok({ id: 'user-avery', name: 'Avery', email: 'avery@example.test', default_space_id: space.id, instance_role: 'member' })
    if (path === '/me/spaces') return ok([space])
    if (path === '/me/agent-attention' || path === '/me/agent-attention/snapshot') return ok({ type: 'attention.snapshot', seq: 1, version: 'f', unread_count: 0, notices: [], page: { items: [], total: 0, limit: 50, offset: 0 }, items: [], total: 0, limit: 50, offset: 0 })
    if (path === '/me/agent-attention/stream') return route.fulfill({ contentType: 'text/event-stream', body: '' })
    if (path === '/me/assistant/latest-reply') return ok({ reply_id: null })
    if (path === '/me/project-updates/stream') return route.fulfill({ contentType: 'text/event-stream', body: '' })
    if (path === `/projects/${project.id}/mainline-room`) return ok({ room: mainline, joined: true, viewer_can_write: editor })
    if (path === '/me/keyboard-shortcuts/voice_record') return ok({ binding: 'default' })
    if (path === '/conversation-inputs/voice') return ok({ available: false })
    if (path === '/rooms/room-rules') return ok({ room: mainline, user_members: [], agent_members: [], viewer_can_write: editor, other_member_names: [], agent_count: 0 })
    if (path === '/rooms/room-rules/conversations') return ok({ items: [], total: 0, limit: 100, offset: 0 })
    if (path === '/agent-roles') return ok([])
    if (path === '/me/plugins/effective') return ok({ spaces: [] })
    if (path === '/plugins') return ok({ items: [{ descriptor: phdDescriptor, effective: { enabled: true } }] })
    if (path === '/queries/official_plugin.project_binding.list') return receipt({ project_id: project.id, can_manage: false, items: [{
      plugin_id: phdPluginId, name: 'PhD Application', version: phdDescriptor.version, status: 'bound', plugin_enabled: true, effective: true, bound_at: now, unbound_at: null,
    }] })
    if (path.startsWith('/queries/plugin.phd_application.')) return receipt({ items: [] })
    if (path === '/projects') return ok({ items: [project], total: 1, limit: 50, offset: 0 })
    if (path === `/projects/${project.id}`) return ok(project)
    if (path === `/projects/${project.id}/overview`) return ok({ project, brief: null, attention: [] })
    // The editor's own mailbox's Project rule is in their own list too, marked as the Project's (not shown as theirs).
    // The editor's own mailbox's Project rule is listed with the Project's rules below, never as a personal rule.
    if (path === '/sources/gmail/digests') return ok({ digests: [] })
    // Dana offered two mailboxes, both processed by the same Agent: only the stable marker tells their rules apart.
    if (path === '/queries/source.gmail.application_updates.project_list') return receipt({ ended: [], automations: [
      rule(editor ? {} : readOnly),
      rule({ digest_id: 'rule-dana', owner_user_id: 'user-dana', owner_name: 'Dana Li', mine: false, effects: ['rejected'], monitoring: { mode: 'realtime', check_interval_seconds: 300, action: 'none' },
        mailbox_tag: 'd4e5f6', ...(editor ? {} : readOnly) }),
      rule({ digest_id: 'rule-waiting', owner_user_id: 'user-dana', owner_name: 'Dana Li', mine: false, status: 'paused', waiting_on: 'gmail_resource_authorization_ended',
        monitoring: { mode: 'paused', check_interval_seconds: null, action: 'owner' }, can_pause: false, can_resume: false, can_check_now: false, mailbox_tag: '0f9e8d',
        ...(editor ? {} : readOnly) }),
    ] })
    if (path === '/queries/project.resource_grant.list') return receipt({ grants: [
      offer(editor ? {} : { can_use: false, unavailable_reason: 'project_write_required' }),
      offer({ grant_id: 'grant-d', owner_user_id: 'user-dana', owner_name: 'Dana Li', mine: false, resource_id: 'conn-d', resource_label: 'Gmail mailbox · d4e5f6', read_scope: { mail: 'inbox' }, outputs: ['rejected', 'interview'],
        execution_label: 'Codex · synthetic-model-b (a deliberately long Agent and model label)', ...(editor ? {} : { can_use: false, unavailable_reason: 'project_write_required' }) }),
      offer({ grant_id: 'grant-d2', owner_user_id: 'user-dana', owner_name: 'Dana Li', mine: false, resource_id: 'conn-d2', resource_label: 'Gmail mailbox · 0f9e8d', read_scope: { mail: 'inbox' }, outputs: ['rejected', 'interview'],
        execution_label: 'Codex · synthetic-model-b (a deliberately long Agent and model label)', ...(editor ? {} : { can_use: false, unavailable_reason: 'project_write_required' }) })],
      options: [], events: [], requests: [], can_write: editor, writers: [], tasks: [] })
    if (path === '/queries/source.gmail.monitoring.status' || path.startsWith('/sources/gmail/monitoring')) return ok({ connections: [] })
    if (path === '/actions/source.gmail.application_updates.project_create' && method === 'POST') {
      calls.push(['create', route.request().postDataJSON()])
      return receipt({ state: 'requested', project_id: project.id, digest_id: null, request_id: 'req-1', exceeded: ['read_scope'], explanation: '' })
    }
    if (path === '/actions/source.gmail.application_updates.project_change' && method === 'POST') {
      calls.push(['change', route.request().postDataJSON()])
      return receipt({ state: 'changed', project_id: project.id, digest_id: 'rule-own', request_id: null, exceeded: [], explanation: '' })
    }
    if (path === '/actions/source.gmail.application_updates.project_set_schedule' && method === 'POST') {
      calls.push(['schedule', route.request().postDataJSON()])
      return receipt({ digest_id: 'rule-own', project_id: project.id, status: 'active', changed: true, description: '' })
    }
    if (method !== 'GET') { missed.push(`${method} ${path}`); return route.fulfill({ status: 404, json: { detail: 'Unavailable in Gmail rules fixture' } }) }
    const page0 = { items: [], total: 0, limit: 50, offset: 0 }
    if (path === '/proposals' || path === '/activity') return ok(path === '/activity' ? [] : page0)
    if (path.startsWith('/sources/') || path.includes('/sources/')) return ok([])
    missed.push(`${method} ${path}`)
    return route.fulfill({ status: 404, json: { detail: 'Unavailable in Gmail rules fixture' } })
  })
}

let server, browser
let baseUrl = process.env.LAYOUT_BASE_URL
before(async () => {
  if (!baseUrl) {
    server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
    baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

const noOverflow = async (page, label) => {
  const o = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }))
  assert.ok(o.document <= o.viewport + 1, JSON.stringify({ label, ...o }))
}

for (const locale of ['en', 'zh-CN']) {
  const L = (locale === 'en' ? gmailUiEn : gmailUiZhCN).gmail_ui
  const R = L.digests.rules
  for (const theme of ['light', 'dark']) {
    for (const width of [390, 1280]) {
      test(`Project Gmail rules on the board (${locale}, ${theme}, ${width})`, async () => {
        const page = await browser.newPage({ viewport: { width, height: width < 600 ? 844 : 900 }, serviceWorkers: 'block' })
        page.setDefaultTimeout(10_000)
        const calls = []
        try {
          await page.addInitScript(([nextLocale, nextTheme]) => {
            localStorage.setItem('rainver:locale', nextLocale)
            localStorage.setItem('rainver:theme', nextTheme)
          }, [locale, theme])
          const missed = []
          await mockApi(page, calls, missed)
          const shot = async name => { await page.evaluate(() => document.fonts.ready); await noOverflow(page, `${name} ${width}`); await page.screenshot({ path: `${shots}/${name}-${locale}-${theme}-${width}.png`, animations: 'disabled' }) }
          await page.goto(`${baseUrl}/spaces/${space.id}/projects/${project.id}/plugins/phd_application/board`)
          const card = page.locator('#gmail-application-updates')
          await card.getByText(L.digests.project.title, { exact: true }).waitFor({ timeout: 15_000 })
          assert.equal(await card.getByText(L.digests.application_load_failed, { exact: true }).count(), 0)
          // All three Project rules, the editor's own mailbox's included, each with the server's controls; the waiting one names why.
          assert.equal(await card.getByText(L.digests.project.project_rule, { exact: true }).count(), 3)
          assert.equal(await card.getByRole('button', { name: R.edit, exact: true }).count(), 3)
          await card.getByText(L.digests.project.waiting_authorization, { exact: true }).waitFor()
          // Dana's two mailboxes on the same Agent are told apart by the server's marker alone.
          const owner = name => L.digests.project.owner.replace('{{owner}}', name)
          for (const tag of ['d4e5f6', '0f9e8d']) await card.getByText(`${owner('Dana Li')} · ${R.mailbox_tag.replace('{{tag}}', tag)}`, { exact: true }).waitFor()
          assert.equal(await card.getByText('avery@example.test').count(), 0, 'no mailbox address on the Project page')
          await card.scrollIntoViewIfNeeded()
          await shot('rules-list')
          // A new rule: three offers — the editor's own among them (the server's can_use) — none chosen for them.
          await card.getByRole('button', { name: R.new, exact: true }).click()
          const form = card.getByRole('form', { name: R.new })
          assert.equal(await form.getByRole('button', { name: R.create, exact: true }).isDisabled(), true)
          await form.getByRole('button', { name: R.offer, exact: true }).click()
          assert.equal(await page.getByRole('option').count(), 4)
          await page.getByRole('option', { name: /a1b2c3/ }).waitFor()
          await page.getByRole('option', { name: /d4e5f6/ }).click()
          await form.getByText(R.include_sent_request, { exact: true }).waitFor()
          await form.getByRole('button', { name: R.create, exact: true }).scrollIntoViewIfNeeded()
          await shot('rules-new')
          await form.getByRole('button', { name: R.create, exact: true }).click()
          await card.getByText(R.requested, { exact: true }).waitFor()
          assert.deepEqual(calls.at(-1), ['create', { project_id: project.id, grant_id: 'grant-d', effects: ['rejected', 'interview'], include_sent: false, fallback_check: { mode: 'frequent' } }])
          // Change the own rule's facts, then — a separate save — its daily missed-mail time.
          await card.getByRole('button', { name: R.edit, exact: true }).first().click()
          const facts = card.getByRole('form', { name: R.effects })
          const schedule = card.getByRole('form', { name: R.missed_mail })
          await facts.getByRole('checkbox', { name: L.execution.effects.offer, exact: true }).check()
          await schedule.locator('input[type="time"]').fill('07:30')
          await schedule.getByRole('button', { name: R.save_schedule, exact: true }).scrollIntoViewIfNeeded()
          await shot('rules-edit')
          await facts.getByRole('button', { name: R.save_facts, exact: true }).click()
          await facts.getByText(R.changed, { exact: true }).waitFor()
          assert.deepEqual(calls.find(([kind]) => kind === 'change'), ['change', { project_id: project.id, digest_id: 'rule-own', effects: ['interview', 'deadline', 'offer'], include_sent: false }])
          assert.equal(calls.some(([kind]) => kind === 'schedule'), false, 'saving the facts never saves the schedule')
          await schedule.getByRole('button', { name: R.save_schedule, exact: true }).click()
          await schedule.getByText(R.schedule_changed, { exact: true }).waitFor()
          assert.deepEqual(calls.find(([kind]) => kind === 'schedule')[1].fallback_check, { mode: 'daily', local_time: '07:30', time_zone: 'Europe/Berlin' })
          await schedule.getByText(R.check_time.replace('{{zone}}', 'Europe/Berlin'), { exact: true }).waitFor()
          await shot('rules-edited')
          assert.deepEqual(missed, [], 'every API the page calls is answered')
        } finally { await page.close() }
      })
    }
  }
}

// A member who only reads the Project: their own offer is not usable by them (the server's `project_write_required`), so
// nothing can be set up or changed; every rule is shown read-only.
for (const locale of ['en', 'zh-CN']) {
  const L = (locale === 'en' ? gmailUiEn : gmailUiZhCN).gmail_ui
  for (const theme of ['light', 'dark']) {
    for (const width of [390, 1280]) {
      test(`Project Gmail rules for a reader (${locale}, ${theme}, ${width})`, async () => {
        const page = await browser.newPage({ viewport: { width, height: width < 600 ? 844 : 900 }, serviceWorkers: 'block' })
        page.setDefaultTimeout(10_000)
        const missed = []
        try {
          await page.addInitScript(([nextLocale, nextTheme]) => {
            localStorage.setItem('rainver:locale', nextLocale)
            localStorage.setItem('rainver:theme', nextTheme)
          }, [locale, theme])
          await mockApi(page, [], missed, false)
          await page.goto(`${baseUrl}/spaces/${space.id}/projects/${project.id}/plugins/phd_application/board`)
          const card = page.locator('#gmail-application-updates')
          await card.getByText(L.digests.project.title, { exact: true }).waitFor({ timeout: 15_000 })
          assert.equal(await card.getByText(L.digests.project.read_only_project_rule, { exact: true }).count(), 3)
          for (const name of [L.digests.rules.new, L.digests.rules.edit, L.digests.pause, L.digests.project.stop])
            assert.equal(await card.getByRole('button', { name, exact: true }).count(), 0, name)
          await card.scrollIntoViewIfNeeded()
          await page.evaluate(() => document.fonts.ready)
          await noOverflow(page, `reader ${width}`)
          await page.screenshot({ path: `${shots}/rules-reader-${locale}-${theme}-${width}.png`, animations: 'disabled' })
          assert.deepEqual(missed, [], 'every API the page calls is answered')
        } finally { await page.close() }
      })
    }
  }
}
