import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { phdPluginId, phdDescriptor } from './phd-plugin-fixture.mjs'
import { gmailUiEn } from '../i18n/gmailUi.en.ts'
import { gmailUiZhCN } from '../i18n/gmailUi.zh-CN.ts'
import { activityUiEn } from '../i18n/activityUi.en.ts'
import { activityUiZhCN } from '../i18n/activityUi.zh-CN.ts'
import { shellUiEn } from '../i18n/shellUi.en.ts'
import { shellUiZhCN } from '../i18n/shellUi.zh-CN.ts'

// The built app's personal Gmail surfaces with synthetic APIs only (no Google,
// no real mailbox): the Sources page entry beside its neighbours, the Access
// page (connections, consent link, not configured, disconnect receipt, new-mail
// monitoring with a draft to accept), the OAuth callback landing, the Project
// Sources panel (earlier selections only; manual search was retired) and the
// thread reader.
// Both themes and bundled locales at a phone and a desktop width. Screenshots
// go to GMAIL_SHOTS (default /tmp/rainver-gmail-shots) for visual inspection.
const shots = process.env.GMAIL_SHOTS ?? '/tmp/rainver-gmail-shots'
mkdirSync(shots, { recursive: true })
const now = '2026-11-16T09:00:00.000Z'
const space = { id: 'space-mail', name: 'Family Space', type: 'team', role: 'member' }
const project = { id: 'project-mail', space_id: space.id, owner_user_id: 'user-other', name: 'House renovation', description: null, status: 'active', current_focus: null,
  settings_json: null, active_brief_version_id: null, created_at: now, updated_at: now, archived_at: null, current_user_can_read: true, current_user_can_write: true }
const other = { ...project, id: 'project-other', name: 'Holiday plans' }
const agent = { id: 'agent-manager', space_id: space.id, name: 'Mail Assistant', status: 'active', agent_kind: 'system_assistant' }
const room = { id: 'room-mail', space_id: space.id, project_id: project.id, title: 'House renovation', status: 'active', is_mainline: true }
const privateSession = 'session-private-mail'
const roomSession = { id: 'room-session-mail', room_id: room.id, space_id: space.id, project_id: project.id, title: 'Work updates',
  status: 'active', created_at: now, updated_at: now }
const summary = 'The builder sent the revised quote.'
const link = id => `https://mail.google.com/mail/u/?authuser=avery@example.test#all/${id}`
const conn = (id, email, status) => ({ id, mailbox_email: email, status, granted_scopes: ['openid', 'https://www.googleapis.com/auth/gmail.readonly'],
  last_error_class: status === 'reauth_required' ? 'invalid_grant' : null, connected_at: '2026-11-02T08:30:00.000Z',
  disconnected_at: status === 'disconnected' ? '2026-11-10T10:00:00.000Z' : null, agent_read_enabled: false, agent_read_grants: [], updated_at: now })
const legacySelection = { id: 'sel-1', project_id: project.id, connection_id: 'conn-active', google_thread_id: '18c1a', read_after: null, read_before: null,
  project_readable: true, gmail_url: link('18c1a'), created_at: '2026-11-03T10:00:00.000Z', updated_at: now }
const criteria = { from_any: ['@builders.example', 'permits@city.example'], subject_any: ['quote', 'inspection'], label_any: [] }
const monitorRow = (id, purpose, status = 'active') => ({ id, connection_id: 'conn-active', project_id: project.id, purpose, criteria, status, active_since: '2026-11-15T08:00:00.000Z',
  match_count: 4, last_matched_at: now, created_at: now, updated_at: now })
const draftRow = { id: 'prop-1', created_at: now, title: 'Gmail new-mail monitor', payload_json: { proposal_type: 'gmail_monitor_create', action_id: 'source.gmail.monitor.propose',
  connection_id: 'conn-active', purpose: 'Tell me when the builder sends a revised kitchen quote or the city confirms the inspection — an unusually long purpose to check wrapping', criteria, target_project_id: project.id } }
const health = (id, over = {}) => ({ connection_id: id, state: 'ok', mode: 'realtime', push: 'confirmed', last_push_at: '2026-11-16T08:58:40.000Z', push_expires_at: '2026-11-23T08:30:00.000Z',
  last_success_at: now, last_attempt_at: now, next_check_at: '2026-11-16T09:05:00.000Z', check_interval_seconds: 300, quota_paced: false, cooling_down: false, failure_count: 0,
  recovery_partial: false, last_error_code: null, push_error_code: null, application_updates_need_new_card: 0, ...over })
const message = (id, from, text, extra = {}) => ({ google_message_id: id, internal_date: now, subject: 'Kitchen quote', from, to: 'Avery <avery@example.test>', cc: null,
  date_header: null, text, text_format: 'plain', text_truncated: false, attachment_count: 0, omitted: null, gmail_url: link(id), ...extra })
const readPage = (messages, next) => ({ selection_id: 'sel-1', project_id: project.id, connection_id: 'conn-active', google_thread_id: '18c1a', gmail_url: link('18c1a'),
  subject: 'Kitchen quote', messages_in_window: 23, messages, next_cursor: next, truncated: true, truncation: ['page_text_bytes'] })

async function mockApi(page) {
  const fixture = { configured: true, connections: [conn('conn-active', 'avery@example.test', 'active'), conn('conn-expired', 'avery.work@example.test', 'reauth_required'),
    conn('conn-old', 'old.address@example.test', 'disconnected')], selections: [legacySelection], readFailure: null, external: [], disconnects: [],
    monitors: [monitorRow('mon-1', 'Replies from the city about the permit', 'paused')], drafts: [draftRow], accepted: [], partial: true, agentRead: [],
    digestTime: '09:00', digestStatus: 'paused', applicationReauth: false, shared: [], audience: ['Avery', 'Morgan'], projectAutomationStatus: 'paused', projectStatusCalls: [],
    health: {}, sharedMode: 'realtime', sharedInterval: 300, alerts: [], application: {}, ended: [], faults: {}, needNewCard: {} }
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) { fixture.external.push(url.href); return route.abort() }
    if (!url.pathname.startsWith('/api/v1/')) return route.fallback()
    const path = url.pathname.replace('/api/v1', '')
    const method = route.request().method()
    const ok = data => route.fulfill({ json: data, headers: { 'cache-control': 'private, no-store' } })
    const receipt = data => ok({ status: 'succeeded', data })
    if (path === '/me') return ok({ id: 'user-mail', name: 'Avery', email: 'avery@example.test', default_space_id: space.id, instance_role: 'member' })
    if (path === '/me/spaces') return ok([space])
    if (path === '/me/connectors/wechat') return ok({ status: 'disconnected' })
    if (path === '/me/connectors/browser') return ok({ hosts: [], agents: [], runs: [], grants: [] })
    if (path === '/me/agent-attention' || path === '/me/agent-attention/snapshot') return ok({ type: 'attention.snapshot', seq: 1, version: 'f', unread_count: 0, notices: [], page: { items: [], total: 0, limit: 50, offset: 0 }, items: [], total: 0, limit: 50, offset: 0 })
    if (path === '/me/agent-attention/stream') return route.fulfill({ contentType: 'text/event-stream', body: '' })
    if (path === '/plugins/effective') return ok({ plugins: {} })
    if (path === '/plugins') return ok({ items: [{ descriptor: phdDescriptor, effective: { enabled: true } }] })
    if (path === '/queries/official_plugin.project_binding.list') return receipt({ project_id: project.id, can_manage: false, items: [{
      plugin_id: phdPluginId, name: 'PhD Application', version: phdDescriptor.version, status: 'bound', plugin_enabled: true, effective: true, bound_at: now, unbound_at: null,
    }] })
    if (path.startsWith('/queries/plugin.phd_application.')) return receipt({ items: [] })

    if (path === '/projects') return ok({ items: [project, other], total: 2, limit: 50, offset: 0 })
    if (path === `/projects/${project.id}`) return ok(project)
    if (path === `/projects/${other.id}`) return ok(other)
    if (path === `/projects/${project.id}/overview`) return ok({ project, brief: null, attention: [] })
    if (path === `/projects/${other.id}/overview`) return ok({ project: other, brief: null, attention: [] })
    if (path === `/agents/${agent.id}`) return ok(agent)
    if (path === `/projects/${project.id}/agents/${agent.id}`) return ok({ agent_id: agent.id })
    if (path.endsWith('/conversation-backends')) return ok({
      options: [{ runtime_profile_id: 'mail-fixture-runtime', name: 'Test backend', runtime_key: 'opencode', usable: true }], binding: null,
    })
    if (path === `/projects/${project.id}/mainline-room`) return ok({ room })
    if (path.endsWith('/retrieval')) return ok({ enabled: false, preferred_domains: [] })
    if (path === `/sessions/${privateSession}/messages`) return ok([{
      id: 'gmail-summary', session_id: privateSession, space_id: space.id, role: 'assistant', run_id: null,
      content: summary, metadata_json: { gmail_result: true }, created_at: now,
    }])
    if (path === '/rooms') return ok({ items: [room], total: 1, limit: 100, offset: 0 })
    if (path === `/rooms/${room.id}/conversations`) {
      const items = url.searchParams.get('limit') === '100' ? [roomSession] : []
      return ok({ items, total: items.length, limit: 100, offset: 0 })
    }
    if (path === '/queries/source.gmail.summary.preview') return receipt({
      readers: fixture.audience.map(display_name => ({ display_name })),
      audience_version: (fixture.audience.length === 2 ? 'a' : 'b').repeat(64),
    })
    if (path === '/actions/source.gmail.summary.share') {
      const body = route.request().postDataJSON()
      if (body.audience_version === 'a'.repeat(64)) {
        fixture.audience.push('Jordan')
        return route.fulfill({ status: 409, json: { error: { code: 'operation_conflict', request_id: 'fixture' } } })
      }
      fixture.shared.push(body.content)
      return receipt({ ...body, content: undefined, audience_version: undefined, message_id: 'shared-gmail-summary' })
    }
    if (path === '/actions/source.gmail.digest.set_time') {
      fixture.digestTime = route.request().postDataJSON().local_time
      return receipt({ digest_id: 'digest-browser', space_id: space.id, status: 'paused' })
    }
    // ADR 0034 §8: another member's shared automation, as this Project editor sees it (content-free).
    if (path === '/queries/source.gmail.application_updates.project_list') return receipt({ automations: [{
      digest_id: 'shared-browser', owner_user_id: 'user-morgan', owner_name: 'Morgan', mine: false, status: fixture.projectAutomationStatus,
      effects: ['interview'], agent_name: 'Mail Assistant', model_label: 'Original model', covered_until: now, last_delivered_at: now,
      last_run: { status: 'delivered', finished_at: now, error_code: null }, last_error_code: null, retry_at: null, failure_count: 0,
      monitoring: { mode: fixture.projectAutomationStatus === 'paused' ? 'paused' : fixture.sharedMode, check_interval_seconds: fixture.sharedInterval, action: fixture.sharedMode === 'delayed' ? 'owner' : 'none',
        ...(fixture.sharedDaily ? { daily_check: fixture.sharedDaily } : {}), ...(fixture.sharedScheduled ? { scheduled_check: fixture.sharedScheduled } : {}) },
      can_pause: fixture.projectAutomationStatus === 'active', can_resume: fixture.projectAutomationStatus === 'paused',
    }], ended: fixture.ended })
    if (path === '/actions/source.gmail.application_updates.project_set_status') {
      const body = route.request().postDataJSON()
      fixture.projectStatusCalls.push(body)
      fixture.projectAutomationStatus = body.status
      return receipt({ digest_id: body.digest_id, project_id: body.project_id, status: body.status })
    }
    if (path === '/sources/gmail/digests/digest-browser/status') {
      fixture.digestStatus = route.request().postDataJSON().status
      return receipt({ digest_id: 'digest-browser', space_id: space.id, status: fixture.digestStatus })
    }
    if (path === '/sources/gmail/digests') return ok({ digests: [...(fixture.siblingDaily ? [{
      // ADR 0039 §3: an identical second summary of the same mailbox and Project, set up earlier.
      id: 'digest-browser-2', connection_id: 'conn-active', project_id: project.id, project_name: project.name,
      session_id: privateSession, agent_id: agent.id, kind: 'daily', local_time: '08:00', time_zone: 'Europe/London',
      status: 'active', covered_until: now, next_run_at: '2026-11-17T08:00:00.000Z', retry_at: null, last_delivered_at: null,
      failure_count: 0, last_error_code: null, last_delivery: null, created_at: '2026-11-02T08:00:00.000Z',
    }] : []), {
      id: 'digest-browser', connection_id: 'conn-active', project_id: project.id, project_name: project.name,
      session_id: privateSession, agent_id: agent.id, kind: 'daily', local_time: fixture.digestRule ? null : fixture.digestTime, time_zone: 'Europe/London',
      ...(fixture.digestRule ? { delivery_schedule: fixture.digestRule } : {}),
      status: fixture.digestStatus, covered_until: now,
      next_run_at: fixture.digestStatus === 'active' ? '2026-11-17T10:30:00.000Z' : null, retry_at: null, last_delivered_at: null,
      failure_count: fixture.digestStatus === 'active' ? 0 : 1,
      last_error_code: fixture.digestStatus === 'active' ? null : 'gmail_digest_read_limit',
      last_delivery: { status: 'failed', window_start: '2026-11-15T09:00:00.000Z', window_end: now, message_count: 50, gap_before: false,
        error_code: 'gmail_digest_read_limit', finished_at: now }, created_at: now,
    }, {
      id: 'application-browser', connection_id: fixture.applicationReauth ? 'conn-expired' : 'conn-active', project_id: project.id, project_name: project.name,
      session_id: privateSession, agent_id: agent.id, kind: 'application', local_time: null, time_zone: null,
      status: fixture.applicationReauth ? 'ended' : 'active', covered_until: now, next_run_at: null, retry_at: null, last_delivered_at: now,
      failure_count: 0, last_error_code: fixture.applicationReauth ? 'gmail_reauth_required' : null, last_delivery: null, created_at: now,
      // As the server marks a rule a Google refusal ended (GMAIL_REAUTH_ENDED_SQL): it needs a new card, before and after a reconnect.
      ...(fixture.applicationReauth ? { attention: 'new_card' } : {}),
      runtime: { agent_name: 'Mail Assistant', model_label: 'Original model' }, mail_items: { pending: 2, review: 1, failed: 0 },
      ...(fixture.applicationReauth ? {} : { mail_recovery: 'partial', monitoring: health('conn-active', fixture.health) }),
      ...(!fixture.applicationReauth && url.searchParams.get('application_review_project_id') === project.id ? {
        review_items: [{ message_id: 'abc321', received_at: now, reason: 'no_matching_application', gmail_url: 'https://mail.google.com/mail/u/0/#all/abc321' }],
      } : {}),
      ...fixture.application,
    }] })
    if (path === '/me/connectors/gmail') return ok({
      owner_user_id: 'user-mail',
      configured: fixture.configured,
      projects: [project, other].map(item => ({ id: item.id, space_id: space.id, name: item.name, space_name: space.name })),
      mailboxes: fixture.connections.map(connection => ({
        connection: { ...connection, faults: fixture.faults[connection.id] ?? [], application_updates_need_new_card: fixture.needNewCard[connection.id] ?? 0 }, project_ids: connection.agent_read_grants.map(grant => grant.project_id),
        owner_only_project_ids: connection.id === 'conn-active' && !fixture.projectAccess ? [project.id] : [],
      })),
    })
    if (/^\/me\/connectors\/gmail\/[^/]+\/projects$/.test(path) && method === 'PUT') {
      const change = route.request().postDataJSON()
      fixture.projectAccess = change
      const selected = path.split('/')[4]
      fixture.connections = fixture.connections.map(connection => connection.id === selected ? {
        ...connection, agent_read_enabled: true, agent_read_grants: change.allow.map(id => ({
          grant_id: 'grant-' + id, project_id: id, project_name: [project, other].find(item => item.id === id).name,
          purpose: 'on_demand_read', created_at: now, last_used_at: null,
        })),
      } : connection)
      return route.fulfill({ status: 204 })
    }
    if (path === '/sources/gmail/connections') return ok({ configured: fixture.configured, connections: fixture.connections })
    if (path === '/sources/gmail/oauth/start' || path === '/me/connectors/gmail/oauth/start') return ok({ authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture&state=fixture' })
    if (path === '/actions/source.gmail.connection.set_agent_read' && method === 'POST') {
      const body = route.request().postDataJSON(); fixture.agentRead.push([body.connection_id, body.enabled])
      // Turning reads on shows the Project the owner allowed earlier in a conversation (ADR 0033); off ends it.
      fixture.connections = fixture.connections.map(c => c.id === body.connection_id ? { ...c, agent_read_enabled: body.enabled,
        agent_read_grants: body.enabled ? [{ grant_id: 'grant-1', project_id: project.id, project_name: project.name, purpose: 'on_demand_read', created_at: '2026-11-04T09:00:00.000Z', last_used_at: '2026-11-15T18:30:00.000Z' }] : [] } : c)
      return receipt({ connection_id: body.connection_id, space_id: space.id, agent_read_enabled: body.enabled })
    }
    if (path.endsWith('/disconnect') && method === 'POST') {
      const id = path.split('/')[4]; fixture.disconnects.push(id)
      fixture.connections = fixture.connections.map(c => c.id === id ? { ...c, status: 'disconnected', disconnected_at: now } : c)
      return ok({ connection_id: id, space_id: space.id, status: 'disconnected', generation: 4, remote_revocation: 'not_requested', manual_revocation_url: 'https://myaccount.google.com/connections' })
    }
    if (path === '/sources/gmail/selections' && method === 'GET') {
      const projectId = url.searchParams.get('project_id')
      return ok({ selections: fixture.selections.filter(s => s.project_id === projectId && s.connection_id === url.searchParams.get('connection_id')) })
    }
    if (path === '/sources/gmail/monitors' && method === 'GET') return ok({ push_configured: true, monitors: fixture.monitors,
      sync: [health('conn-active', { recovery_partial: fixture.partial, ...fixture.health }),
        health('conn-expired', { mode: 'stopped', push: 'starting', next_check_at: null, last_error_code: 'gmail_reauth_required', last_success_at: '2026-11-12T22:10:00.000Z' })],
      recent_matches: fixture.monitors.length ? [{ monitor_id: 'mon-1', google_message_id: '18c2f', gmail_url: link('18c2f'), matched_at: now }] : [],
      // Pending cards come with the monitor list: the generic Proposal list carries no payload.
      drafts: fixture.drafts.map(d => ({ id: d.id, created_at: d.created_at, connection_id: d.payload_json.connection_id, purpose: d.payload_json.purpose,
        criteria: d.payload_json.criteria, chooses_mailbox: Array.isArray(d.payload_json.mailbox_choices) })) })
    if (path === '/activity' && method === 'GET') return ok(fixture.alerts)
    if (path === '/proposals' && method === 'GET') return ok({ items: [], total: 0, limit: 50, offset: 0 })
    if (path === '/proposals/prop-1/accept' && method === 'POST') {
      fixture.accepted.push('prop-1'); fixture.drafts = []
      fixture.monitors = [monitorRow('mon-2', draftRow.payload_json.purpose), ...fixture.monitors]
      return receipt({ proposal: { id: 'prop-1', status: 'accepted' }, result_type: 'gmail_monitor', result: { monitor_id: 'mon-2' } })
    }
    if (/^\/sources\/gmail\/monitors\/[^/]+\/status$/.test(path) && method === 'POST') {
      const id = path.split('/')[4]; const status = route.request().postDataJSON().status
      fixture.monitors = fixture.monitors.map(m => m.id === id ? { ...m, status } : m)
      return receipt({ monitor_id: id, space_id: space.id, status })
    }
    if (path === '/sources/gmail/selections' && method === 'POST') { fixture.external.push('retired selection add'); return route.fulfill({ status: 404, json: {} }) }
    if (path.startsWith('/sources/gmail/selections/') && method === 'DELETE') {
      const id = path.split('/')[4]; fixture.selections = fixture.selections.filter(s => s.id !== id)
      return receipt({ selection_id: id, space_id: space.id, removed: true })
    }
    if (path.endsWith('/search')) { fixture.external.push('retired search'); return route.fulfill({ status: 404, json: {} }) }
    if (path.endsWith('/read')) {
      if (fixture.readFailure) return route.fulfill({ status: fixture.readFailure.status, json: { error: { code: fixture.readFailure.code, request_id: 'r' } } })
      const body = route.request().postDataJSON()
      return ok(body.cursor ? readPage([message('a3', 'Jordan Builder', 'Earlier: we can start on the 4th.')], null) : readPage([
        message('a1', 'Jordan Builder <jordan@builders.example>', 'Hi Avery,\n\nThe revised quote is below. Quartz adds two weeks.\n<img src="https://tracker.example/pixel.png"> <script>alert(1)</script>\n\nThanks,\nJordan',
          { text_format: 'html_converted', attachment_count: 2, cc: 'Sam <sam@example.test>' }),
        message('a2', 'Avery <avery@example.test>', 'Thanks — can you split the countertop line item?', { text_truncated: true }),
        message('a2b', 'Jordan Builder', '', { omitted: 'too_large' }),
      ], 'read.2'))
    }
    if (method !== 'GET') return route.fulfill({ status: 404, json: { detail: 'Unavailable in Gmail fixture' } })
    // Neighbouring surfaces (Sources monitors, Project source manager) render their empty states.
    const page0 = { items: [], total: 0, limit: 50, offset: 0 }
    if (['/sources/evidence', '/sources/project-items', '/sources/post-processing/decisions', '/reader/annotations'].includes(path)) return ok(page0)
    if (path === '/prompts/reading-method/entry') return ok({ can_manage: false, project_id: project.id })
    if (path.startsWith('/sources/') || path.includes('/sources/')) return ok([])
    return route.fulfill({ status: 404, json: { detail: 'Unavailable in Gmail fixture' } })
  })
  return fixture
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
  const nav = (locale === 'en' ? shellUiEn : shellUiZhCN).nav
  for (const theme of ['dark', 'light']) {
    test(`Gmail connection, monitoring, Project panel and reader (${locale}, ${theme})`, async () => {
      for (const width of [390, 1280]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
        const shot = async name => { await page.evaluate(() => document.fonts.ready); await noOverflow(page, `${name} ${width}`); await page.screenshot({ path: `${shots}/${name}-${locale}-${theme}-${width}.png`, animations: 'disabled' }) }
        try {
          await page.addInitScript(([nextLocale, nextTheme]) => {
            localStorage.setItem('rainver:locale', nextLocale)
            if (nextTheme === 'light') localStorage.setItem('rainver:theme', 'light')
          }, [locale, theme])
          const fixture = await mockApi(page)
          if (process.env.GMAIL_DEBUG) { page.on('console', m => { if (m.type() === 'error') console.log('console:', m.text().slice(0, 600)) }); page.on('request', r => { if (r.url().includes('/api/v1/')) console.log('req', r.method(), new URL(r.url()).pathname) }) }

          await page.goto(`${baseUrl}/spaces/${space.id}/sources`)
          if (width < 768) await page.getByRole('button', { name: nav.more, exact: true }).click()
          const entry = page.getByRole('link', { name: nav.connectors, exact: true })
          await entry.waitFor({ timeout: 15_000 })
          await shot('connector-entry')
          await entry.click()

          const account = page.locator('[aria-labelledby="gmail-connections-title"]')
          await account.getByText('avery.work@example.test').waitFor()
          await shot('gmail-account')
          await account.getByRole('button', { name: L.connector.project_access }).click()
          const access = page.getByRole('dialog')
          await access.getByText(L.connector.owner_only, { exact: true }).waitFor()
          await shot('gmail-project-access-personal')
          await access.getByRole('checkbox', { name: new RegExp(project.name) }).check()
          await access.getByRole('checkbox', { name: new RegExp(other.name) }).check()
          await shot('gmail-project-access')
          await access.getByRole('button', { name: L.connector.save }).click()
          await access.waitFor({ state: 'hidden' })
          assert.equal(fixture.projectAccess.share_with_project_members, true)
          assert.deepEqual(fixture.projectAccess.allow, [project.id, other.id])
          await page.getByRole('link', { name: L.connector.open_rules }).click()
          const openApplications = page.getByRole('link', { name: L.digests.open_project_applications.replace('{{project}}', project.name) })
          await openApplications.click()
          const updates = page.locator('#gmail-application-updates')
          await updates.getByText(L.digests.application, { exact: true }).waitFor()
          await updates.getByText(L.digests.mail_recovery_partial, { exact: true }).waitFor()
          assert.equal(await updates.getByRole('link', { name: L.private_read.open }).count(), 1)
          await updates.getByText(L.digests.review_reason.no_matching_application, { exact: false }).waitFor()
          const reviewLink = updates.getByRole('link', { name: L.digests.review_open_gmail })
          const reviewUrl = 'https://mail.google.com/mail/u/0/#all/abc321'
          assert.equal(await reviewLink.getAttribute('href'), reviewUrl)
          // Another member's shared automation in the same card: status and controls, never their mail.
          await updates.getByText(L.digests.project.title, { exact: true }).waitFor()
          await updates.getByText(L.digests.project.owner.replace('{{owner}}', 'Morgan'), { exact: true }).waitFor()
          await updates.getByText(L.digests.project.paused_by_hand, { exact: true }).waitFor()
          assert.equal(await updates.getByText(L.digests.application_load_failed, { exact: true }).count(), 0)
          await shot('project-application-updates')
          await updates.getByRole('button', { name: L.digests.resume, exact: true }).click()
          await updates.getByRole('button', { name: L.digests.pause, exact: true }).last().waitFor()
          assert.deepEqual(fixture.projectStatusCalls.at(-1), { project_id: project.id, digest_id: 'shared-browser', status: 'active' })
          await page.context().route('https://mail.google.com/**', route => route.fulfill({ contentType: 'text/plain', body: 'Fixture Gmail message' }))
          const opened = page.waitForEvent('popup')
          await reviewLink.click()
          const mail = await opened
          await mail.waitForURL(reviewUrl)
          await mail.close()
          await updates.getByText(L.digests.application, { exact: true }).waitFor()
          fixture.applicationReauth = true
          await page.reload()
          await updates.getByText(L.digests.reauth_required, { exact: true }).waitFor()
          // The owner's own automation offers no Pause once Google refused it (the shared one beside it keeps its controls).
          const ownItem = updates.getByRole('listitem').filter({ has: page.getByText(L.digests.reauth_required, { exact: true }) })
          assert.equal(await ownItem.getByRole('button', { name: L.digests.pause }).count(), 0)
          const gmailAccess = updates.getByRole('link', { name: L.digests.open_gmail_access })
          await gmailAccess.scrollIntoViewIfNeeded()
          await shot('project-application-reauth')
          await gmailAccess.click()
          await page.getByText(L.connections.title).waitFor()
          const reconnect = account.getByRole('listitem').filter({ has: page.getByText('avery.work@example.test', { exact: true }) })
            .getByRole('button', { name: L.connections.reconnect, exact: true })
          await reconnect.scrollIntoViewIfNeeded()
          await shot('access-reconnect')
          fixture.applicationReauth = false

          const agentRead = page.getByLabel(L.connections.agent_read.title)
          await agentRead.getByText(L.connections.agent_read.on, { exact: true }).waitFor()
          const allowed = agentRead.getByRole('list', { name: L.connections.agent_read.grants_title })
          await allowed.getByText(project.name).waitFor()
          await allowed.getByText(other.name).waitFor()
          await shot('gmail-rules')
          const digest = page.getByText(L.digests.read_limit, { exact: true })
          await page.getByText(L.digests.daily, { exact: true }).waitFor()
          await digest.waitFor()
          await digest.evaluate(node => node.scrollIntoView({ block: 'center' }))
          await page.getByText(L.digests.resume_scope_daily, { exact: true }).waitFor()
          await shot('access-private-digest')
          await page.getByRole('button', { name: L.digests.change_time }).click()
          const timeDialog = page.getByRole('dialog')
          await timeDialog.getByLabel(L.digests.change_time).fill('10:30')
          await shot('access-digest-time')
          await timeDialog.getByRole('button', { name: L.digests.save_time }).click()
          await timeDialog.waitFor({ state: 'hidden' })
          await page.getByText(/10:30/).waitFor()
          assert.equal(fixture.digestTime, '10:30')
          await page.getByRole('listitem').filter({ has: page.getByText(L.digests.daily, { exact: true }) }).last()
            .getByRole('button', { name: L.digests.resume, exact: true }).click()
          const nextRunLabel = L.digests.next_run.split('{{date}}')[0]
          await page.getByText(new RegExp(nextRunLabel)).waitFor()
          await page.getByText(new RegExp(L.digests.failed_window.split('{{start}}')[0])).waitFor()
          await shot('access-digest-resumed')
          // A summary moved to a time rule in conversation: the rule in words, no single-time editor.
          fixture.digestRule = { kind: 'calendar', times: ['08:00', '18:30'], weekdays: [1, 2, 3, 4, 5], timezone: 'Europe/London' }
          await page.reload()
          const ruleText = page.getByTestId('gmail-digest-rule')
          await ruleText.waitFor()
          assert.match(await ruleText.textContent(), locale === 'zh-CN' ? /08:00.*18:30/ : /Weekdays at 08:00, 18:30 \(Europe\/London\)/)
          assert.equal(await page.getByRole('button', { name: L.digests.change_time }).count(), 0)
          await ruleText.evaluate(node => node.scrollIntoView({ block: 'center' }))
          await shot('access-digest-rule')
          fixture.digestRule = null
          // ADR 0039 §3: two identical summaries of one mailbox and Project, each told apart by when it was set up.
          fixture.siblingDaily = true
          await page.reload()
          const setUp = page.getByText(new RegExp(`^${L.digests.set_up_at.split('{{date}}')[0]}`))
          await setUp.first().waitFor()
          assert.equal(await setUp.count(), 2)
          await setUp.first().evaluate(node => node.scrollIntoView({ block: 'center' }))
          await shot('access-digest-siblings')
          fixture.siblingDaily = false
          await page.reload()
          await page.getByLabel(L.connector.rules).waitFor()
          // The rules list's own link: the attention list above also links the conversation of a rule that needs a new card.
          await page.getByLabel(L.connector.rules).getByRole('link', { name: L.private_read.open }).click()
          await page.getByText(summary, { exact: true }).waitFor()
          await shot('private-digest-conversation')
          await page.getByRole('button', { name: L.share.open }).click()
          const shareDialog = page.getByRole('dialog')
          const post = shareDialog.getByRole('button', { name: L.share.send })
          assert.equal(await post.isEnabled(), false)
          await shareDialog.getByLabel(L.share.room, { exact: true }).click()
          await shareDialog.getByRole('option', { name: L.share.mainline, exact: true }).click()
          await shareDialog.getByLabel(L.share.thread, { exact: true }).click()
          await shareDialog.getByRole('option', { name: roomSession.title }).click()
          await shareDialog.getByText('Morgan', { exact: true }).waitFor()
          await shareDialog.getByLabel(L.share.preview).fill('The revised quote arrived.')
          await shot('private-digest-audience')
          await post.click()
          await shareDialog.getByText(L.share.audience_changed, { exact: true }).waitFor()
          await shareDialog.getByText('Jordan', { exact: true }).waitFor()
          assert.deepEqual(fixture.shared, [])
          await shot('private-digest-audience-changed')
          await post.click()
          await shareDialog.waitFor({ state: 'hidden' })
          await page.getByText(L.share.posted, { exact: true }).waitFor()
          assert.deepEqual(fixture.shared, ['The revised quote arrived.'])
          await page.goBack()
          await page.getByText(new RegExp(nextRunLabel)).waitFor()
          await page.getByRole('button', { name: L.connections.connect }).click()
          const consent = page.getByRole('link', { name: L.connections.continue })
          await consent.waitFor()
          assert.equal(new URL(page.url()).hostname, '127.0.0.1', 'consent is never opened automatically')
          assert.match(await consent.getAttribute('href'), /^https:\/\/accounts\.google\.com\//)
          await consent.scrollIntoViewIfNeeded()
          await shot('access-consent')

          // 2b. New-mail monitoring beside the connections: a draft to decide, a paused monitor, partial-recovery note.
          const monitoring = page.locator('[aria-labelledby="gmail-monitors-title"]')
          await monitoring.getByText(L.monitors.drafts).waitFor()
          await monitoring.getByText(L.monitoring.partial).waitFor()
          await monitoring.getByText(L.monitoring.mode.realtime, { exact: true }).waitFor()
          await monitoring.getByText(L.monitoring.why.stopped_reauth, { exact: true }).waitFor()
          await monitoring.scrollIntoViewIfNeeded()
          await shot('access-monitoring-draft')
          await monitoring.getByRole('button', { name: L.monitors.accept, exact: true }).click()
          await monitoring.getByRole('button', { name: L.monitors.accept, exact: true }).waitFor({ state: 'detached' })
          await monitoring.getByText(L.monitors.status.active, { exact: true }).waitFor()
          assert.deepEqual(fixture.accepted, ['prop-1'])
          await monitoring.getByRole('link', { name: L.monitors.open_match }).first().waitFor()
          await monitoring.scrollIntoViewIfNeeded()
          await shot('access-monitoring-accepted')

          // 3. Local-only disconnect with the manual revocation link.
          await page.getByRole('button', { name: L.connections.disconnect }).first().click()
          const dialog = page.getByRole('dialog')
          await dialog.waitFor()
          await page.waitForTimeout(250)
          await shot('access-disconnect-confirm')
          await dialog.getByRole('button', { name: L.connections.disconnect }).click()
          const revoke = page.getByRole('link', { name: L.connections.revoke_link }).first()
          await revoke.waitFor()
          assert.equal(await revoke.getAttribute('href'), 'https://myaccount.google.com/connections')
          await revoke.scrollIntoViewIfNeeded()
          await shot('access-disconnected')
          assert.deepEqual(fixture.disconnects, ['conn-active'])

          // 4. Not configured: explanation, no secret field, no connect action.
          fixture.configured = false
          await page.reload()
          await account.getByText(L.connections.not_configured).waitFor()
          assert.equal(await page.getByRole('button', { name: L.connections.connect }).count(), 0)
          await account.getByText(L.connections.not_configured).scrollIntoViewIfNeeded()
          await shot('access-not-configured')
          fixture.configured = true
          fixture.connections = fixture.connections.map(c => c.id === 'conn-active' ? { ...c, status: 'active', disconnected_at: null } : c)

          // 5. The OAuth callback lands on Connectors with a fixed notice.
          await page.goto(`${baseUrl}/connectors?gmail=connected#gmail`)
          await page.getByText(L.connections.callback.connected).waitFor()
          assert.equal(new URL(page.url()).pathname, `/connectors`)
          assert.equal(new URL(page.url()).search, '')

          // 6. Project Sources: private panel with the monitoring pointer and earlier selections only, then the reader.
          await page.goto(`${baseUrl}/spaces/${space.id}/projects/${project.id}/sources?tab=settings`)
          const panel = page.locator('[aria-labelledby="project-gmail-title"]')
          await panel.waitFor({ timeout: 15_000 })
          await panel.getByRole('button', { name: L.project.read, exact: true }).waitFor()
          await panel.getByText(L.project.monitoring_hint).waitFor()
          assert.equal(await panel.getByRole('search').count(), 0, 'manual search is retired')
          assert.equal(await panel.getByRole('textbox').count(), 0)
          await panel.scrollIntoViewIfNeeded()
          await shot('project-panel-legacy')
          await panel.getByRole('button', { name: L.project.read, exact: true }).click()
          const reader = page.getByRole('dialog')
          await reader.getByText('The revised quote is below.', { exact: false }).waitFor()
          await page.waitForTimeout(250)
          assert.equal(await reader.locator('img, script, iframe').count(), 0, 'mail markup is text only')
          assert.ok((await reader.innerText()).includes('<img src="https://tracker.example/pixel.png">'))
          await shot('reader-page-1')
          await reader.getByRole('button', { name: L.reader.older }).click()
          await reader.getByText('Earlier: we can start on the 4th.').waitFor()
          await shot('reader-page-2')
          fixture.readFailure = { status: 429, code: 'gmail_rate_limited' }
          await reader.getByRole('button', { name: L.reader.refresh }).click()
          await reader.getByText(L.errors.rate_limited).waitFor()
          await shot('reader-rate-limited')
          fixture.readFailure = { status: 404, code: 'gmail_not_found' }
          await reader.getByRole('button', { name: L.reader.refresh }).click()
          await reader.waitFor({ state: 'detached' })
          fixture.readFailure = null
          assert.equal(await page.getByText('Earlier: we can start on the 4th.').count(), 0)

          // 7. Another Project shows none of the first Project's selections.
          await page.goto(`${baseUrl}/spaces/${space.id}/projects/${other.id}/sources?tab=settings`)
          await page.locator('[aria-labelledby="project-gmail-title"]').getByText(L.project.no_selections).waitFor()
          await page.locator('[aria-labelledby="project-gmail-title"]').scrollIntoViewIfNeeded()
          await shot('project-panel-empty')
          assert.equal(await page.getByRole('button', { name: L.project.read, exact: true }).count(), 0)

          // 8. Expired grant and no connection.
          fixture.connections = [conn('conn-expired', 'avery.work@example.test', 'reauth_required')]
          await page.reload()
          await page.getByText(L.errors.reauth).waitFor()
          await page.getByText(L.errors.reauth).scrollIntoViewIfNeeded()
          await shot('project-reauth')
          fixture.connections = []
          await page.reload()
          await page.getByText(L.project.no_connection).waitFor()
          await page.getByText(L.project.no_connection).scrollIntoViewIfNeeded()
          await shot('project-no-connection')
          assert.deepEqual(fixture.external, [], 'no request leaves the fixture origin')
        } catch (error) {
          await page.screenshot({ path: `${shots}/failure-${locale}-${theme}-${width}.png` }).catch(() => {})
          console.log('failure body:', (await page.innerText('body').catch(() => '')).slice(0, 1500))
          throw error
        } finally {
          await page.close()
        }
      }
    })
  }
}

// Every state a person can meet, in the connector (where a mailbox with application updates alone is listed too), on the
// Project's applications and in the Inbox.
const minutes = (text, n = 5) => text.replace('{{minutes}}', String(n))
for (const locale of ['en', 'zh-CN']) {
  const L = (locale === 'en' ? gmailUiEn : gmailUiZhCN).gmail_ui
  for (const theme of ['dark', 'light']) {
    test(`Gmail monitoring status (${locale}, ${theme})`, async () => {
      for (const width of [390, 900, 1280]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
        const shot = async name => { await page.evaluate(() => document.fonts.ready); await noOverflow(page, `${name} ${width}`); await page.screenshot({ path: `${shots}/${name}-${locale}-${theme}-${width}.png`, animations: 'disabled' }) }
        try {
          await page.addInitScript(([nextLocale, nextTheme]) => {
            localStorage.setItem('rainver:locale', nextLocale)
            if (nextTheme === 'light') localStorage.setItem('rainver:theme', 'light')
          }, [locale, theme])
          const fixture = await mockApi(page)
          Object.assign(fixture, { monitors: [], drafts: [], partial: false, projectAutomationStatus: 'active' })
          const card = page.locator('[aria-labelledby="gmail-monitors-title"]')
          for (const [name, state, badge, why, n] of [
            ['realtime', {}, 'realtime', 'realtime', 5],
            ['no-push', { mode: 'scheduled', push: 'not_configured', last_push_at: null, push_expires_at: null, check_interval_seconds: 180 }, 'scheduled', 'push_not_configured', 3],
            ['silent-push', { mode: 'scheduled', push: 'unconfirmed', check_interval_seconds: 180 }, 'scheduled', 'push_unconfirmed', 3],
            ['delayed', { mode: 'delayed', failure_count: 5, last_error_code: 'gmail_unavailable', check_interval_seconds: null }, 'delayed', 'delayed', 5],
            // Limited or failing checks promise no interval, however push stands.
            ['paced', { mode: 'scheduled', quota_paced: true, check_interval_seconds: null }, 'scheduled', 'paced', 5],
            ['wait-over', { mode: 'scheduled', check_interval_seconds: null }, 'scheduled', 'wait_over', 5],
            ['start-waiting', { mode: 'starting', cooling_down: true, last_success_at: null, check_interval_seconds: null }, 'starting', 'cooling_down', 5],
            ['cooling-down', { mode: 'scheduled', push: 'renewal_failed', cooling_down: true, check_interval_seconds: null }, 'scheduled', 'cooling_down', 5],
            ['retrying', { mode: 'scheduled', push: 'not_configured', last_push_at: null, push_expires_at: null, failure_count: 1, last_error_code: 'gmail_unavailable', check_interval_seconds: null }, 'scheduled', 'retrying', 5],
            ['catching-up', { mode: 'catching_up' }, 'catching_up', 'catching_up', 5],
            // ADR 0034 §1a: only daily catch-up checks want this mailbox, so no interval is promised; push brings new mail.
            ['daily-only', { daily_only: true, check_interval_seconds: null, next_check_at: '2026-11-17T09:00:00.000Z' }, 'realtime', 'daily_realtime', 5],
            ['daily-only-no-push', { mode: 'scheduled', push: 'unconfirmed', daily_only: true, check_interval_seconds: null }, 'scheduled', 'daily_scheduled', 5],
            // Push not set up on this server: nothing is retried, so no hourly retry is promised.
            ['daily-only-push-off', { mode: 'scheduled', push: 'not_configured', last_push_at: null, push_expires_at: null, daily_only: true, check_interval_seconds: null }, 'scheduled', 'daily_no_push', 5],
          ]) {
            fixture.health = state
            if (name === 'realtime') await page.goto(`${baseUrl}/connectors?gmailSpace=${space.id}#gmail`)
            else await page.reload()
            await card.getByText('avery@example.test', { exact: true }).waitFor()
            await card.getByText(L.monitoring.mode[badge], { exact: true }).waitFor()
            await card.getByText(minutes(L.monitoring.why[why], n), { exact: true }).waitFor()
            if (badge !== 'realtime') assert.equal(await card.getByText(L.monitoring.mode.realtime, { exact: true }).count(), 0)
            await card.getByText(L.monitors.empty_rules, { exact: true }).waitFor()
            await card.scrollIntoViewIfNeeded()
            await shot(`monitoring-${name}`)
          }
          // An open page reads the status again by itself when it is returned to.
          fixture.health = {}
          await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
          await card.getByText(L.monitoring.mode.realtime, { exact: true }).waitFor()

          const updates = page.locator('#gmail-application-updates')
          await page.goto(`${baseUrl}/spaces/${space.id}/projects/${project.id}/plugins/phd_application/board`)
          await updates.getByText(L.monitoring.mode.realtime, { exact: true }).waitFor({ timeout: 15_000 })
          await updates.getByText(L.digests.application_waiting, { exact: true }).waitFor()
          await updates.getByText(minutes(L.monitoring.shared.realtime), { exact: true }).waitFor()
          await updates.scrollIntoViewIfNeeded()
          await shot('applications-monitoring-realtime')
          fixture.health = { mode: 'delayed', failure_count: 5, last_error_code: 'gmail_unavailable' }; fixture.sharedMode = 'delayed'
          await page.reload()
          await updates.getByText(L.monitoring.mode.delayed, { exact: true }).waitFor()
          await updates.getByText(L.monitoring.shared.stopped, { exact: true }).waitFor()
          assert.equal(await updates.getByText('avery@example.test').count(), 0, 'the Project page names no mailbox')
          await shot('applications-monitoring-delayed')
          fixture.health = { mode: 'scheduled', quota_paced: true, check_interval_seconds: null }; fixture.sharedMode = 'scheduled'; fixture.sharedInterval = null
          await page.reload()
          await updates.getByText(L.monitoring.why.paced, { exact: true }).waitFor()
          await updates.getByText(L.monitoring.shared.limited, { exact: true }).waitFor()
          await shot('applications-monitoring-limited')
          // ADR 0034 §1a: the owner's daily catch-up line beside the shared one's daily check, both without a promised interval.
          fixture.health = { daily_only: true, check_interval_seconds: null }; fixture.sharedMode = 'realtime'; fixture.sharedInterval = null
          fixture.sharedDaily = { local_time: '08:00', time_zone: 'Europe/Berlin' }
          fixture.application = { local_time: '21:30', time_zone: 'Asia/Shanghai', mail_recovery: undefined, catch_up: { local_time: '21:30', time_zone: 'Asia/Shanghai',
            next_at: '2026-11-16T13:30:00.000Z', last_at: '2026-11-15T13:30:00.000Z', last_found: 2, running: false, partial: true } }
          await page.reload()
          const catchUp = updates.getByTestId('gmail-application-catch-up')
          await catchUp.getByText(L.monitoring.catch_up.setting.replace('{{time}}', '21:30').replace('{{zone}}', 'Asia/Shanghai'), { exact: true }).waitFor()
          await catchUp.getByText(L.monitoring.catch_up.partial.replace('{{limit}}', '500').replace('{{days}}', '7'), { exact: true }).waitFor()
          await updates.getByText(L.monitoring.why.daily_realtime, { exact: true }).waitFor()
          await updates.getByText(L.monitoring.shared.realtime_daily.replace('{{time}}', '08:00').replace('{{zone}}', 'Europe/Berlin'), { exact: true }).waitFor()
          assert.equal(await updates.getByText(minutes(L.monitoring.shared.realtime), { exact: true }).count(), 0, 'no interval is promised')
          await catchUp.scrollIntoViewIfNeeded()
          await shot('applications-daily-catch-up')
          // Others' view while checks of the mailbox are limited: no interval, and no cause named (it may be another rule's
          // limited checks as well as push).
          fixture.health = { mode: 'scheduled', cooling_down: true, check_interval_seconds: null }; fixture.sharedMode = 'scheduled'; fixture.sharedInterval = null
          await page.reload()
          await updates.getByText(L.monitoring.shared.daily_only.replace('{{time}}', '08:00').replace('{{zone}}', 'Europe/Berlin'), { exact: true }).waitFor()
          await updates.getByText(L.monitoring.why.cooling_down, { exact: true }).waitFor()
          await updates.scrollIntoViewIfNeeded()
          await shot('applications-daily-limited')
          // Any recurring rule for the missed-mail check, in the reader's language (rendered from the rule, not server text).
          const zh = locale === 'zh-CN'
          const sharedRule = { kind: 'calendar', times: ['08:00', '18:30'], weekdays: [1, 2, 3, 4, 5], timezone: 'Europe/Berlin' }
          const ownRule = { kind: 'calendar', times: ['07:30', '12:00', '19:45'], weekdays: [1, 3, 5], timezone: 'Asia/Shanghai' }
          fixture.health = { daily_only: true, check_interval_seconds: null }; fixture.sharedMode = 'realtime'; fixture.sharedInterval = null
          fixture.sharedDaily = null; fixture.sharedScheduled = sharedRule
          fixture.application = { local_time: null, time_zone: null, catch_up_schedule: ownRule, mail_recovery: undefined, catch_up: { schedule: ownRule,
            next_at: '2026-11-16T04:00:00.000Z', last_at: '2026-11-13T11:45:00.000Z', last_found: 1, running: false, partial: false } }
          await page.reload()
          const ruled = updates.getByTestId('gmail-application-catch-up')
          await ruled.getByText(L.monitoring.catch_up.setting_rule.replace('{{rule}}', zh ? '周一、周三、周五 07:30、12:00、19:45（Asia/Shanghai）' : 'Mon, Wed, Fri at 07:30, 12:00, 19:45 (Asia/Shanghai)'), { exact: true }).waitFor()
          await updates.getByText(L.monitoring.shared.realtime_rule.replace('{{rule}}', zh ? '工作日 08:00、18:30（Europe/Berlin）' : 'Weekdays at 08:00, 18:30 (Europe/Berlin)'), { exact: true }).waitFor()
          await ruled.scrollIntoViewIfNeeded()
          await shot('applications-rule-catch-up')
          // A one-time check after it ran: nothing further, and the frequent checks do not come back by themselves.
          const onceRule = { kind: 'once', at: '2026-11-13T11:45:00.000Z', timezone: 'Asia/Shanghai' }
          fixture.application = { local_time: null, time_zone: null, catch_up_schedule: onceRule, mail_recovery: undefined, catch_up: { schedule: onceRule,
            next_at: null, last_at: '2026-11-13T11:45:00.000Z', last_found: 0, running: false, partial: false } }
          await page.reload()
          await updates.getByTestId('gmail-application-catch-up').getByText(L.monitoring.catch_up.no_further_rule, { exact: true }).waitFor()
          await updates.getByTestId('gmail-application-catch-up').scrollIntoViewIfNeeded()
          await shot('applications-once-catch-up-done')
          fixture.sharedScheduled = null
          fixture.application = {}; fixture.sharedDaily = null
          fixture.health = {}; fixture.sharedMode = 'realtime'; fixture.sharedInterval = 300

          const notice = (id, problem, state, extra = {}) => ({ id, space_id: space.id, user_id: 'user-mail', project_folder_id: null, agent_id: null, source_type: 'operational_alert',
            title: 'server title', content: 'server text', source_run_id: null, source_task_id: null, source_session_id: null, source_url: null, status: 'raw',
            metadata_json: { pointer_type: 'gmail_monitoring_health', alert_kind: 'gmail_monitoring_health', problem, state, ...extra }, aggregate_key: `operational_alert:gmail_monitoring:${id}`,
            visibility: 'private', access_level: 'full', owner_user_id: 'user-mail', created_at: now, updated_at: now })
          fixture.alerts = [notice('n1', 'gmail_monitoring_delayed', 'problem'), notice('n2', 'gmail_application_updates_paused', 'problem', { digest_id: 'application-browser', error_code: 'gmail_digest_run_failed' }), notice('n3', 'gmail_reauth_required', 'recovered', { new_card_needed: true })]
          await page.goto(`${baseUrl}/spaces/${space.id}/activity`)
          const alert = L.monitoring.alert
          const queue = (locale === 'en' ? activityUiEn : activityUiZhCN).activity_ui.queue
          await page.getByText(alert.application_updates_paused.problem_title, { exact: true }).waitFor()
          await page.getByText(alert.reauth_required.recovered_title, { exact: true }).waitFor()
          await shot('inbox-monitoring-alerts')
          await page.getByRole('link', { name: alert.monitoring_delayed.problem_title, exact: true }).click()
          await card.getByText(L.monitoring.mode.realtime, { exact: true }).waitFor()

          // The rule's own notice: from the Inbox to the rule that stopped, its reason and its next step, while the mailbox is
          // not checked at all (it had no other rule), then while it is checked in real time for another one.
          const reason = L.attention.reason.replace('{{reason}}', L.attention.rounds_failed)
          const stopped = page.locator('#gmail-application-rules')
          fixture.application = { status: 'paused', attention: 'paused', last_error_code: 'gmail_digest_run_failed', failure_count: 3, mail_recovery: undefined, monitoring: undefined }
          for (const [name, state, checks] of [['off', { mode: 'off', next_check_at: null }, 'mailbox_off'], ['on', {}, 'mailbox_on'],
            ['limited', { mode: 'scheduled', cooling_down: true, check_interval_seconds: null }, 'mailbox_limited']]) {
            fixture.health = state
            await page.goto(`${baseUrl}/spaces/${space.id}/activity`)
            await page.getByText(alert.reason.replace('{{reason}}', L.attention.rounds_failed).trim(), { exact: false }).waitFor()
            await page.getByRole('link', { name: queue.open_gmail_rules, exact: true }).click()
            await stopped.getByText(L.attention.state.paused, { exact: true }).waitFor()
            for (const text of [reason, L.attention.next.paused, L.attention[checks]]) await stopped.getByText(text, { exact: true }).waitFor()
            assert.equal(await card.getByText('avery@example.test', { exact: true }).count(), name === 'off' ? 0 : 1)
            if (name === 'limited') {
              await card.getByText(L.monitoring.why.cooling_down, { exact: true }).waitFor()
              assert.equal(await stopped.getByText(L.attention.mailbox_on, { exact: true }).count(), 0, 'a waiting mailbox is not "still being checked"')
            }
            assert.equal(await card.getByText(L.monitors.empty, { exact: true }).count(), 0, 'an interrupted rule is not "no monitoring"')
            // Once everything above it has loaded too, the rule is what the link leads to.
            await page.waitForLoadState('networkidle')
            await page.waitForTimeout(300)
            await page.waitForFunction(() => { const box = document.getElementById('gmail-application-rules')?.getBoundingClientRect(); return box && box.top >= 0 && box.bottom <= innerHeight })
            await shot(`application-rule-stopped-mailbox-${name}`)
          }
          // Its conversation, and the Project's applications, say the same.
          const conversation = await stopped.getByRole('link', { name: L.private_read.open, exact: true }).getAttribute('href')
          assert.ok(conversation.endsWith(`/projects/${project.id}/agents/${agent.id}/chat?session=${privateSession}`), conversation)
          fixture.application = { attention: 'stuck', mail_recovery: undefined }
          await page.goto(`${baseUrl}/spaces/${space.id}/projects/${project.id}/plugins/phd_application/board`)
          await updates.getByText(L.attention.next.stuck, { exact: true }).waitFor()
          await updates.getByText(L.attention.state.stuck, { exact: true }).waitFor()
          assert.equal(await updates.getByText(L.digests.application_waiting, { exact: true }).count(), 0)
          await shot('applications-stuck')
          assert.deepEqual(fixture.external, [], 'no request leaves the fixture origin')
        } catch (error) {
          await page.screenshot({ path: `${shots}/failure-status-${locale}-${theme}-${width}.png` }).catch(() => {})
          console.log('failure body:', (await page.innerText('body').catch(() => '')).slice(0, 1500))
          throw error
        } finally {
          await page.close()
        }
      }
    })
  }
}

// The mailbox's own fault history (kept after it recovered and was reconnected) and the "connected again, but application
// updates did not resume" notice on the connector; on the Project, other members' shared rules that ended, with what their
// owner must do and nothing from the mailbox.
for (const locale of ['en', 'zh-CN']) {
  const L = (locale === 'en' ? gmailUiEn : gmailUiZhCN).gmail_ui
  for (const theme of ['dark', 'light']) {
    test(`Gmail fault history and ended shared rules (${locale}, ${theme})`, async () => {
      for (const width of [390, 1280]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
        const shot = async name => { await page.evaluate(() => document.fonts.ready); await noOverflow(page, `${name} ${width}`); await page.screenshot({ path: `${shots}/${name}-${locale}-${theme}-${width}.png`, animations: 'disabled' }) }
        try {
          await page.addInitScript(([nextLocale, nextTheme]) => {
            localStorage.setItem('rainver:locale', nextLocale)
            if (nextTheme === 'light') localStorage.setItem('rainver:theme', 'light')
          }, [locale, theme])
          const fixture = await mockApi(page)
          const impact = (over = {}) => ({ credential_removed: true, active_monitors: 0, application_updates_ended: 0, digests_ended: 0, read_consents_ended: 0, ...over })
          Object.assign(fixture, { monitors: [], drafts: [], partial: false, projectAutomationStatus: 'active',
            needNewCard: { 'conn-active': 1 },
            faults: {
              'conn-active': [
                { fault_class: 'authorization_revoked', code: 'gmail_invalid_grant', source: 'token_refresh', first_at: '2026-11-12T07:40:00.000Z', last_at: '2026-11-12T07:40:00.000Z', occurrences: 1,
                  impact: impact({ application_updates_ended: 1, read_consents_ended: 1 }), resolved_at: '2026-11-14T09:10:00.000Z', resolution: 'reconnected', next_step: 'new_card' },
                { fault_class: 'configuration_unavailable', code: 'gmail_credential_unreadable', source: 'token_refresh', first_at: '2026-11-11T03:00:00.000Z', last_at: '2026-11-11T05:30:00.000Z', occurrences: 6,
                  impact: impact({ credential_removed: false, active_monitors: 1 }), resolved_at: '2026-11-11T06:00:00.000Z', resolution: 'automatic', next_step: 'none' },
                { fault_class: 'transient', code: 'gmail_google_unavailable', source: 'token_refresh', first_at: '2026-11-10T02:00:00.000Z', last_at: '2026-11-10T02:04:00.000Z', occurrences: 3,
                  impact: impact({ credential_removed: false }), resolved_at: '2026-11-10T02:10:00.000Z', resolution: 'automatic', next_step: 'none' },
              ],
              'conn-expired': [
                { fault_class: 'scope_changed', code: 'gmail_scope_missing', source: 'token_refresh', first_at: '2026-11-15T10:00:00.000Z', last_at: '2026-11-15T10:00:00.000Z', occurrences: 1,
                  impact: impact({ active_monitors: 2 }), resolved_at: null, resolution: null, next_step: 'reconnect' },
              ],
            },
            ended: [
              { digest_id: 'ended-new-card', owner_user_id: 'user-jamie', owner_name: 'Jamie', mine: false, status: 'ended', reason: 'gmail_reauth_required', action: 'owner_new_card' },
              { digest_id: 'ended-reconnect', owner_user_id: 'user-riley', owner_name: 'Riley', mine: false, status: 'ended', reason: 'gmail_reauth_required', action: 'owner_reconnect' },
              // Its owner turned Agent reads off after the refusal: nothing is owed, so it reads as neutral, not as attention.
              { digest_id: 'ended-stopped', owner_user_id: 'user-sam', owner_name: 'Sam', mine: false, status: 'ended', reason: 'gmail_reauth_required', action: 'stopped' },
            ] })
          const account = page.locator('[aria-labelledby="gmail-connections-title"]')
          await page.goto(`${baseUrl}/connectors?gmailSpace=${space.id}#gmail`)
          await account.getByText(L.health.new_card.replace('{{count}}', '1'), { exact: true }).waitFor({ timeout: 15_000 })
          await account.getByRole('link', { name: L.health.new_card_open, exact: true }).waitFor()
          await account.getByText(L.health.title.replace('{{count}}', '3'), { exact: true }).waitFor()
          // An ongoing fault is open by default; a history that ended is folded until opened.
          await account.getByText(L.health.next.reconnect, { exact: true }).waitFor()
          await account.getByText(L.health.title.replace('{{count}}', '3'), { exact: true }).click()
          for (const text of [L.health.class.authorization_revoked, L.health.class.configuration_unavailable, L.health.class.transient, L.health.resolution.reconnected, L.health.next.new_card])
            await account.getByText(text, { exact: true }).first().waitFor()
          assert.equal(await page.locator('[aria-labelledby="gmail-rules-title"]').getByText(L.health.title.replace('{{count}}', '3'), { exact: true }).count(), 0, 'the history is shown once, on the account card')
          await account.getByText(L.health.title.replace('{{count}}', '3'), { exact: true }).scrollIntoViewIfNeeded()
          await shot('connection-history')

          const updates = page.locator('#gmail-application-updates')
          await page.goto(`${baseUrl}/spaces/${space.id}/projects/${project.id}/plugins/phd_application/board`)
          await updates.getByText(L.digests.project.ended_owner_new_card, { exact: true }).waitFor({ timeout: 15_000 })
          await updates.getByText(L.digests.project.ended_owner_reconnect, { exact: true }).waitFor()
          await updates.getByText(L.digests.project.ended_stopped, { exact: true }).waitFor()
          await updates.getByText(L.digests.project.owner.replace('{{owner}}', 'Jamie'), { exact: true }).waitFor()
          assert.equal(await updates.getByText('avery@example.test').count(), 0, 'the Project page names no mailbox')
          await updates.getByText(L.digests.project.ended_owner_new_card, { exact: true }).scrollIntoViewIfNeeded()
          await shot('applications-ended-shared')
          await updates.getByText(L.digests.project.ended_stopped, { exact: true }).scrollIntoViewIfNeeded()
          await shot('applications-ended-stopped')
          assert.deepEqual(fixture.external, [], 'no request leaves the fixture origin')
        } catch (error) {
          await page.screenshot({ path: `${shots}/failure-health-${locale}-${theme}-${width}.png` }).catch(() => {})
          console.log('failure body:', (await page.innerText('body').catch(() => '')).slice(0, 1500))
          throw error
        } finally {
          await page.close()
        }
      }
    })
  }
}
