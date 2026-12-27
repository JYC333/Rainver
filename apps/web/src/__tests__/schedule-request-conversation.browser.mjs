import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// The built app on a Project's mainline conversation, with synthetic APIs (no backend): a schedule change asked for
// there about the person's own item. Only they see the card; on it they choose one of their own items and accept the
// revision it shows, without leaving the conversation. Both themes, English and Chinese, phone and desktop widths.
// SCHEDULE_REQUEST_SHOTS saves screenshots.
const now = '2026-12-16T10:00:00.000Z'
const space = 'space-gm', project = 'project-gm', owner = 'user-owner'
const room = { id: 'room-gm', space_id: space, project_id: project, project_folder_id: null, title: 'Applications', status: 'active',
  created_by_user_id: owner, created_at: now, updated_at: now, is_mainline: true }
const session = { id: 'session-gm', room_id: room.id, space_id: space, project_id: project, title: 'Mainline', status: 'active', created_at: now, updated_at: now }
const projectRow = { id: project, space_id: space, name: 'PhD applications', status: 'active', current_user_can_read: true, current_user_can_write: true }
const pageOf = items => ({ items, total: items.length, limit: 100, offset: 0 })
const SUMMARY = 'Change when your Gmail summary runs to: every 45 minute(s) (Asia/Shanghai). You asked: "Send my inbox summary every 45 minutes". Choose the item below and accept; nothing changes until you do, and declining changes nothing. Only you see this card: the Agent and others in this conversation never learn which item, and the change follows that item\'s own rules and permissions.'
const card = { action_id: 'schedule.request_own', proposal_id: 'req-1', proposal_type: 'schedule_request', status: 'proposed',
  title: 'Schedule change for one of your items', summary: SUMMARY, decidable_by_user_id: owner, risk_level: 'medium', scope: null }
const message = (id, content, previews) => ({ id, session_id: session.id, space_id: space, role: 'assistant', sender_agent_id: null, run_id: null,
  content, metadata_json: { action_previews: previews }, created_at: now })
const REV = c => c.repeat(64)

/** The synthetic server, with the state the steps change. */
async function mockApi(page, state) {
  await page.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url())
    const path = url.pathname.replace('/api/v1', ''), method = request.method()
    const ok = data => route.fulfill({ json: { status: 'succeeded', data } })
    const options = () => ({ proposal_id: 'req-1', applies: !state.accepted, action: 'update', schedule_description: 'every 45 minute(s) (Asia/Shanghai)', incomplete: false,
      summary: SUMMARY, card_revision: state.accepted ? null : REV(state.chosen ? 'b' : 'a'),
      choices: state.accepted ? [] : [
        { category: 'gmail_digest', id: 'd1', title: 'Inbox summary of home@gmail.example', state: 'active', cadence: 'every day at 08:30 (Asia/Shanghai)', next_run_at: '2026-12-17T00:30:00.000Z', selected: state.chosen },
        { category: 'automation', id: 'a1', title: 'Morning reading list', state: 'paused', cadence: null, next_run_at: null, selected: false },
      ] })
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
    // The person's own request card.
    if (path === '/proposals/req-1' && method === 'GET') return route.fulfill({ json: { id: 'req-1', status: state.accepted ? 'accepted' : 'pending', expired: false } })
    if (path === '/queries/schedule.request.options') return ok(options())
    if (path === '/actions/schedule.request.choose') {
      assert.deepEqual({ category: request.postDataJSON().category, id: request.postDataJSON().id }, { category: 'gmail_digest', id: 'd1' })
      state.chosen = true
      return ok({ proposal_id: 'req-1', choice: { category: 'gmail_digest', id: 'd1' }, summary: SUMMARY, card_revision: REV('b') })
    }
    if (path === '/proposals/req-1/accept') {
      assert.equal(request.postDataJSON().expected_revision, REV('b'))
      state.accepted = true
      return ok({ result_type: 'schedule_request', result: { category: 'gmail_digest', id: 'd1' }, proposal: { id: 'req-1', status: 'accepted' } })
    }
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
  en: { choose: 'Which of your items should this apply to?', hint: /Only you see this list/, accept: 'Accept', applied: 'Applied to your item. It now runs as its own page shows.' },
  'zh-CN': { choose: '要应用到你的哪一项？', hint: /此列表只有你能看到/, accept: '接受', applied: '已应用到你的项目，之后按它自己页面显示的计划运行。' },
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['en', 'light', 390], ['zh-CN', 'light', 1280], ['zh-CN', 'dark', 390]]) {
  test(`a Project mainline conversation applies a schedule request to the person's own chosen item in place (${locale}, ${theme}, ${width})`, async () => {
    const shots = process.env.SCHEDULE_REQUEST_SHOTS
    if (shots) mkdirSync(shots, { recursive: true })
    const shot = async (target, name) => {
      if (!shots) return
      await target.scrollIntoViewIfNeeded()
      await target.screenshot({ path: `${shots}/${locale}-${theme}-${width}-${name}.png`, animations: 'disabled' })
    }
    const t = TEXT[locale]
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(10000)
    const state = { requests: [], chosen: false, accepted: false,
      messages: [message('message-card', 'I asked for the change on a card only you can see; choose the item there.', [card])] }
    try {
      await page.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
      await mockApi(page, state)
      await page.goto(`${baseUrl}/spaces/${space}/projects/${project}/rooms?room=${room.id}&conversation=${session.id}`)
      await page.locator(theme === 'light' ? 'html.theme-light' : 'html:not(.theme-light)').waitFor({ state: 'attached' })

      // 1. The card lists the person's own items, only to them; Accept waits for a choice.
      await page.getByText(t.hint).waitFor()
      const accept = page.getByRole('button', { name: t.accept, exact: true })
      assert.equal(await accept.isDisabled(), true)
      await shot(page.getByTestId('previews-message-card'), 'request-card')

      // 2. Choosing saves it and redraws the card; accepting names the revision it showed.
      await page.getByRole('button', { name: t.choose }).click()
      await page.getByRole('option', { name: /Inbox summary of home@gmail\.example/ }).click()
      await page.waitForFunction(button => !button.disabled, await accept.elementHandle())
      await shot(page.getByTestId('previews-message-card'), 'request-chosen')
      await accept.click()
      await page.getByText(t.applied).waitFor()
      assert.equal(state.accepted, true)
      await shot(page.getByTestId('previews-message-card'), 'request-applied')

      // Never sent elsewhere, and nothing overflows horizontally at this width.
      assert.equal(new URL(page.url()).pathname, `/spaces/${space}/projects/${project}/rooms`)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true)
    } finally {
      await page.close()
    }
  })
}
