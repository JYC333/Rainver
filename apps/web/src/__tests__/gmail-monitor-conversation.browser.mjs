import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// The built app on a Project's mainline conversation, with synthetic APIs (no backend, no Google, no mailbox): the
// owner's Gmail monitor card when they have no mailbox connected here — connect in place, come back, choose, accept —
// and their own status panel under a status answer — open, page, pause and resume in place — without leaving the
// conversation. Both themes, English and Chinese, phone and desktop widths. GMAIL_MONITOR_SHOTS saves screenshots.
const now = '2026-12-16T10:00:00.000Z'
const space = 'space-gm', project = 'project-gm', owner = 'user-owner'
const room = { id: 'room-gm', space_id: space, project_id: project, project_folder_id: null, title: 'Applications', status: 'active',
  created_by_user_id: owner, created_at: now, updated_at: now, is_mainline: true }
const session = { id: 'session-gm', room_id: room.id, space_id: space, project_id: project, title: 'Mainline', status: 'active', created_at: now, updated_at: now }
const projectRow = { id: project, space_id: space, name: 'PhD applications', status: 'active', current_user_can_read: true, current_user_can_write: true }
const pageOf = items => ({ items, total: items.length, limit: 100, offset: 0 })
const card = { action_id: 'source.gmail.monitor.propose', proposal_id: 'card-1', proposal_type: 'gmail_monitor_create', status: 'proposed',
  title: 'Gmail new-mail monitor', summary: 'Connect a Gmail mailbox below, then choose it: a private reminder in your Inbox for every new message that arrives in your inbox.',
  decidable_by_user_id: owner, risk_level: 'medium', scope: null }
const panel = { action_id: 'monitoring.status.list', tool_call_id: 'call-1', status: 'completed', owner_view: true, decidable_by_user_id: owner,
  title: 'monitoring.status.list', summary: null, scope: { project_id: project } }
const message = (id, content, previews) => ({ id, session_id: session.id, space_id: space, role: 'assistant', sender_agent_id: null, run_id: null,
  content, metadata_json: { action_previews: previews }, created_at: now })
const item = (id, state) => ({ category: 'gmail_monitor', id, title: `New-mail monitor ${id}`, owner: 'you', owner_name: null, project_name: null, state,
  delivery: state === 'active' ? 'scheduled' : 'unknown', cadence: null, last_run_at: null, last_success_at: null, next_run_at: null, retry_at: null,
  last_outcome: null, last_error_code: null, next_step: 'Watching.', detail_tool: null })
const status = (items, next) => ({ ok: true, checked_at: now, audience: 'private', next_cursor: next, counts: {}, withheld: [], truncated: [], unavailable: [], next_step: '', items })
const criteria = { from_any: [], subject_any: [], label_any: ['INBOX'] }
const REV = c => c.repeat(64)

/** The synthetic server, with the state the steps change. */
async function mockApi(page, state) {
  await page.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url())
    const path = url.pathname.replace('/api/v1', ''), method = request.method()
    const ok = data => route.fulfill({ json: { status: 'succeeded', data } })
    const input = url.searchParams.get('input') ? JSON.parse(url.searchParams.get('input')) : {}
    const options = () => ({ proposal_id: 'card-1', applies: true, card_revision: REV(state.chosen ? 'b' : 'a'),
      summary: state.chosen ? 'Mailbox new@gmail.example: a private reminder in your Inbox for every new message that arrives in your inbox.' : card.summary,
      choices: state.connected ? [{ connection_id: 'c9', mailbox_email: 'new@gmail.example', available: true, selected: state.chosen }] : [] })
    state.requests.push(`${method} ${path}`)
    if (path === '/me') return route.fulfill({ json: { id: owner, name: 'Owner', email: 'owner@example.test', default_space_id: space, instance_role: 'member' } })
    if (path === '/me/spaces') return route.fulfill({ json: [{ id: space, name: 'Home', type: 'personal', role: 'owner' }] })
    if (path === '/me/plugins/effective') return route.fulfill({ json: { spaces: [] } })
    if (path === '/me/summary') return route.fulfill({ json: { pending_proposals_count: 0, assigned_tasks_count: 0, recent_runs: [], recent_participation: [], accessible_spaces_count: 1, spaces: [] } })
    if (path === '/me/timeline' || path === '/me/pending') return route.fulfill({ json: [] })
    if (path === '/me/tasks' || path === '/proposals' || path === '/rooms/pending-approvals') return route.fulfill({ json: pageOf([]) })
    if (path === '/rooms') return route.fulfill({ json: pageOf([room]) })
    if (path === `/rooms/${room.id}`) return route.fulfill({ json: { room, viewer_can_write: true, other_member_names: ['Peer'], agent_count: 0, agent_members: [], user_members: [] } })
    if (path === `/rooms/${room.id}/conversations`) return route.fulfill({ json: pageOf([session]) })
    if (path.endsWith('/messages')) return route.fulfill({ json: { ...pageOf(state.messages), queued: [] } })
    if (path === '/projects') return route.fulfill({ json: pageOf([projectRow]) })
    if (path === `/projects/${project}`) return route.fulfill({ json: projectRow })
    if (path === `/projects/${project}/overview`) return route.fulfill({ json: { project: projectRow, brief: null, attention: [] } })
    if (path.endsWith('/folders')) return route.fulfill({ json: pageOf([]) })
    if (path === '/agents' || path.endsWith('/members')) return route.fulfill({ json: [] })
    if (path.endsWith('/quota')) return route.fulfill({ json: { warn_pct: 80, logins: [], holds: [] } })
    if (path === '/me/agent-attention') return route.fulfill({ json: { items: [], total: 0, limit: 100, offset: 0, unread_count: 0 } })
    if (path.startsWith('/me/agent-attention')) return route.fulfill({ status: 503, body: '' })
    // The owner's card.
    if (path === '/proposals/card-1' && method === 'GET') return route.fulfill({ json: { id: 'card-1', status: state.accepted ? 'accepted' : 'pending', expired: false } })
    if (path === '/queries/source.gmail.monitor.mailbox_options') return ok(options())
    if (path === '/sources/gmail/oauth/start') { state.consentRequested = true; return route.fulfill({ json: { authorize_url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture&state=fixture' } }) }
    if (path === '/actions/source.gmail.monitor.select_mailbox') { state.chosen = true; return ok(options()) }
    if (path === '/proposals/card-1/accept') {
      assert.equal(request.postDataJSON().expected_revision, REV('b'))
      state.accepted = true
      return ok({ result_type: 'gmail_monitor', result: { monitor_id: 'm1', connection_id: 'c9' }, proposal: { id: 'card-1', status: 'accepted' } })
    }
    // The owner's own status panel and the Gmail owner card it embeds.
    if (path === '/queries/monitoring.status.mine') return ok(input.cursor ? status([item('m2', state.m2)], null) : status([item('m1', 'active')], 'cursor-1'))
    if (path === '/sources/gmail/monitors' && method === 'GET') return route.fulfill({ json: { push_configured: false, sync: [], recent_matches: [], drafts: [],
      monitors: [['m1', 'active'], ['m2', state.m2]].map(([id, status]) => ({ id, connection_id: 'c9', project_id: project, purpose: `Monitor ${id}`, criteria, status,
        active_since: now, match_count: 0, last_matched_at: null, created_at: now, updated_at: now })) } })
    if (path === '/sources/gmail/connections') return route.fulfill({ json: { configured: true, connections: [{ id: 'c9', mailbox_email: 'new@gmail.example', status: 'active',
      granted_scopes: [], last_error_class: null, connected_at: now, disconnected_at: null, agent_read_enabled: false, agent_read_grants: [], updated_at: now }] } })
    if (path === '/sources/gmail/digests') return route.fulfill({ json: { digests: [] } })
    if (path === '/sources/gmail/monitors/m2/status') { state.m2 = request.postDataJSON().status; return ok({ monitor_id: 'm2', space_id: space, status: state.m2 }) }
    return route.fulfill({ status: 404, json: { detail: 'Unavailable in this fixture' } })
  })
}

let server, browser, baseUrl
before(async () => {
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

const TEXT = {
  en: { connect: 'Connect Gmail', google: 'Continue to Google (opens a new tab)', refresh: 'I have connected — refresh', choose: 'Which mailbox should it watch?',
    none: /No Gmail mailbox of yours is connected in this Space now/, accept: 'Accept', show: 'Show my monitoring', more: 'Load more',
    manage: 'Manage Gmail monitors here', pause: 'Pause', resume: 'Resume', paused: 'Paused', active: 'Active' },
  'zh-CN': { connect: '连接 Gmail', google: '前往 Google（在新标签页打开）', refresh: '我已连接，刷新', choose: '要监控哪个邮箱？',
    none: /你在这个空间里目前没有已连接的 Gmail 邮箱/, accept: '接受', show: '查看我的监控', more: '加载更多',
    manage: '在这里管理 Gmail 监控', pause: '暂停', resume: '恢复', paused: '已暂停', active: '运行中' },
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['en', 'light', 390], ['zh-CN', 'light', 1280], ['zh-CN', 'dark', 390]]) {
  test(`a Project mainline conversation handles a Gmail monitor and the owner's own status in place (${locale}, ${theme}, ${width})`, async () => {
    const shots = process.env.GMAIL_MONITOR_SHOTS
    if (shots) mkdirSync(shots, { recursive: true })
    // The card or panel itself, scrolled into view, so each state is shown whole.
    const shot = async (target, name) => {
      if (!shots) return
      await target.scrollIntoViewIfNeeded()
      await target.screenshot({ path: `${shots}/${locale}-${theme}-${width}-${name}.png`, animations: 'disabled' })
    }
    const t = TEXT[locale]
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(10000)
    const state = { requests: [], connected: false, chosen: false, accepted: false, consentRequested: false, m2: 'active',
      messages: [message('message-card', 'I drafted the monitor card for you; only you can see it.', [card]), message('message-status', 'Your own status is shown under this reply, only to you.', [panel])] }
    try {
      await page.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
      await mockApi(page, state)
      const conversation = `${baseUrl}/spaces/${space}/projects/${project}/rooms?room=${room.id}&conversation=${session.id}`
      await page.goto(conversation)
      await page.locator(theme === 'light' ? 'html.theme-light' : 'html:not(.theme-light)').waitFor({ state: 'attached' })

      // 1. No mailbox connected here: the card says so to the owner and offers to connect in place; Accept waits.
      await page.getByText(t.none).waitFor()
      const accept = page.getByRole('button', { name: t.accept, exact: true })
      assert.equal(await accept.isDisabled(), true)
      await page.getByRole('button', { name: t.connect, exact: true }).click()
      const google = page.getByRole('link', { name: t.google })
      await google.waitFor()
      assert.equal(state.consentRequested, true)
      assert.equal(await google.getAttribute('target'), '_blank')
      assert.match(await google.getAttribute('href'), /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/)
      await shot(page.getByTestId('previews-message-card'), 'card-connect')

      // 2. Connected in the other tab; back here the same card lists the mailbox to choose, then accepts with its revision.
      state.connected = true
      await page.getByRole('button', { name: t.refresh }).click()
      await page.getByRole('button', { name: t.choose }).click()
      await page.getByRole('option', { name: 'new@gmail.example' }).click()
      await page.getByText(/Mailbox new@gmail\.example/).waitFor()
      await shot(page.getByTestId('previews-message-card'), 'card-chosen')
      await accept.click()
      await page.waitForFunction(() => !document.querySelector('[data-testid="previews-message-card"] button'))
      assert.equal(state.accepted, true)

      // 3. The owner's own panel under the status answer: open, page beyond the first page, pause and resume in place.
      await page.getByRole('button', { name: t.show }).click()
      await page.getByText('New-mail monitor m1').waitFor()
      await page.getByRole('button', { name: t.more }).click()
      await page.getByText('New-mail monitor m2').waitFor()
      await shot(page.getByTestId('previews-message-status'), 'panel-open')
      await page.getByRole('button', { name: t.manage }).click()
      const monitorM2 = page.locator('li', { hasText: 'Monitor m2' }).filter({ has: page.getByRole('button', { name: t.pause }) })
      await monitorM2.getByRole('button', { name: t.pause }).click()
      // The list above follows what was just done (both pages read again).
      const listed = page.locator('li', { hasText: 'New-mail monitor m2' })
      await listed.getByText(t.paused, { exact: true }).waitFor()
      await page.getByText('New-mail monitor m1').waitFor()
      await shot(page.getByTestId('previews-message-status').locator('ul').first(), 'panel-list-paused')
      await page.locator('li', { hasText: 'Monitor m2' }).getByRole('button', { name: t.resume }).click()
      await listed.getByText(t.active, { exact: true }).waitFor()
      await shot(page.getByTestId('previews-message-status').locator('ul').first(), 'panel-list-resumed')

      // Never sent elsewhere: still this conversation, no private chat or Connectors page opened.
      assert.equal(new URL(page.url()).pathname, `/spaces/${space}/projects/${project}/rooms`)
      // No other conversation was opened or created: only this one's own session is read.
      assert.ok(!state.requests.some(entry => /^POST \/(sessions|chat|rooms\/[^/]+\/conversations)\b/.test(entry) || (/\/sessions\//.test(entry) && !entry.includes(`/sessions/${session.id}/`))), state.requests.join('\n'))
      // Nothing overflows horizontally at this width.
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true)
    } finally {
      await page.close()
    }
  })
}
