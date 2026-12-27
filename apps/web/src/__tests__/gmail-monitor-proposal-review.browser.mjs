import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// The built app on the Proposals list and a Gmail monitor card's own page, with synthetic APIs (no backend, no Google,
// no mailbox): a monitor card drafted where others read has its mailbox — not an Agent and model — chosen on it. The
// list sends its owner to the detail ("Choose mailbox"); the detail lists their own mailboxes, saves the choice and
// accepts on the revision it shows, never asking for an execution choice; another card is declined there. Both themes,
// English and Chinese, phone and desktop widths. GMAIL_PROPOSAL_SHOTS saves screenshots.
const now = '2026-12-16T10:00:00.000Z'
const space = 'space-gp', owner = 'user-owner'
const REV = c => c.repeat(64)
const proposal = (id, summary) => ({
  id, space_id: space, user_id: owner, project_folder_id: null, source_session_id: null, source_task_id: null, source_run_id: 'run-1', created_by_run_id: 'run-1',
  proposal_type: 'gmail_monitor_create', target_scope: '', target_namespace: '', memory_type: '', proposed_title: 'Gmail new-mail monitor', title_parts: null,
  proposed_content: summary, rationale: 'Drafted from the mailbox owner\'s request.', status: 'pending', risk_level: 'medium', urgency: 'normal', visibility: 'private',
  preview: false, review_deadline: null, expires_at: null, expired: false, created_at: now, decided_at: null, resulting_memory_id: null, owner_user_id: owner,
  subject_user_id: null, sensitivity_level: null, access_level: null, provenance_entries: null, source_activity_id: null, grant_id: null,
  required_approver_user_id: null, required_approver_user_ids: null, requires_approval_type: null, egress_approval_status: null, egress_approval_id: null,
  project_id: null, target_memory_id: null, chosen_on_card: true,
})
const CHOOSE = 'Choose the mailbox below: a private reminder in your Inbox for every new message that arrives in your inbox.'

async function mockApi(page, state) {
  await page.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url())
    const path = url.pathname.replace('/api/v1', ''), method = request.method()
    const ok = data => route.fulfill({ json: { status: 'succeeded', data } })
    const options = () => ({ proposal_id: 'card-1', applies: true, card_revision: REV(state.chosen ? 'b' : 'a'),
      summary: state.chosen ? 'Mailbox work@gmail.example: a private reminder in your Inbox for every new message that arrives in your inbox.' : CHOOSE,
      choices: [['c1', 'home@gmail.example'], ['c2', 'work@gmail.example']].map(([id, email]) => ({ connection_id: id, mailbox_email: email, available: true, selected: state.chosen && id === 'c2' })) })
    const cards = () => [proposal('card-1', CHOOSE), proposal('card-2', CHOOSE)].map(row => ({ ...row, status: state[row.id] ?? 'pending' }))
    state.requests.push(`${method} ${path}`)
    if (path === '/me') return route.fulfill({ json: { id: owner, name: 'Owner', email: 'owner@example.test', default_space_id: space, instance_role: 'member' } })
    if (path === '/me/spaces') return route.fulfill({ json: [{ id: space, name: 'Home', type: 'personal', role: 'owner' }] })
    if (path === '/me/plugins/effective') return route.fulfill({ json: { spaces: [] } })
    if (path === '/me/summary') return route.fulfill({ json: { pending_proposals_count: 2, assigned_tasks_count: 0, recent_runs: [], recent_participation: [], accessible_spaces_count: 1, spaces: [] } })
    if (path === '/me/timeline' || path === '/me/pending') return route.fulfill({ json: [] })
    if (path === '/me/tasks' || path === '/rooms/pending-approvals' || path === '/projects') return route.fulfill({ json: { items: [], total: 0, limit: 100, offset: 0 } })
    if (path === '/me/agent-attention') return route.fulfill({ json: { items: [], total: 0, limit: 100, offset: 0, unread_count: 0 } })
    if (path.startsWith('/me/agent-attention')) return route.fulfill({ status: 503, body: '' })
    if (path === '/proposals' && method === 'GET') {
      const items = cards().filter(row => !url.searchParams.get('status') || row.status === url.searchParams.get('status'))
      return route.fulfill({ json: { items, total: items.length, limit: 80, offset: 0 } })
    }
    const card = /^\/proposals\/(card-[12])$/.exec(path)
    if (card && method === 'GET') return route.fulfill({ json: cards().find(row => row.id === card[1]) })
    // Only the owner's own choice of mailbox: the execution choice an application-update card has is never asked for.
    if (path === '/queries/source.gmail.application_updates.execution_options') { state.executionAsked = true; return route.fulfill({ status: 404, json: { detail: 'Not found' } }) }
    if (path === '/queries/source.gmail.monitor.mailbox_options') return ok(options())
    if (path === '/actions/source.gmail.monitor.select_mailbox') { state.chosen = true; return ok(options()) }
    if (path === '/proposals/card-1/accept') {
      assert.equal(request.postDataJSON().expected_revision, REV('b'))
      state['card-1'] = 'accepted'
      return ok({ result_type: 'gmail_monitor', result: { monitor_id: 'm1', connection_id: 'c2' }, proposal: { id: 'card-1', status: 'accepted' } })
    }
    if (path === '/proposals/card-2/reject') { state['card-2'] = 'rejected'; return ok({ ...proposal('card-2', CHOOSE), status: 'rejected' }) }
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
  en: { link: 'Choose mailbox', agent: 'Choose Agent and model', choose: 'Which mailbox should it watch?', accept: 'Accept', reject: 'Reject' },
  'zh-CN': { link: '选择邮箱', agent: '选择 Agent 与模型', choose: '要监控哪个邮箱？', accept: 'Accept', reject: 'Reject' },
}

for (const [locale, theme, width] of [['en', 'dark', 1280], ['en', 'light', 390], ['zh-CN', 'light', 1280], ['zh-CN', 'dark', 390]]) {
  test(`a Gmail monitor card is chosen on and decided from its Proposal entries (${locale}, ${theme}, ${width})`, async () => {
    const shots = process.env.GMAIL_PROPOSAL_SHOTS
    if (shots) mkdirSync(shots, { recursive: true })
    const shot = async name => { if (shots) await page.screenshot({ path: `${shots}/${locale}-${theme}-${width}-${name}.png`, animations: 'disabled', fullPage: true }) }
    const t = TEXT[locale]
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(10000)
    const state = { requests: [], chosen: false, executionAsked: false }
    try {
      await page.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
      await mockApi(page, state)
      await page.goto(`${baseUrl}/spaces/${space}/proposals`)
      await page.locator(theme === 'light' ? 'html.theme-light' : 'html:not(.theme-light)').waitFor({ state: 'attached' })

      // 1. The list: each monitor card leads to where its mailbox is chosen, and offers no Accept or Agent-and-model link.
      const links = page.getByRole('link', { name: t.link, exact: true })
      await links.first().waitFor()
      assert.equal(await links.count(), 2)
      assert.equal(await page.getByRole('link', { name: t.agent }).count(), 0)
      assert.equal(await page.getByRole('button', { name: t.accept, exact: true }).count(), 0)
      await shot('list')

      // 2. The detail: the owner's mailboxes (only to them); Accept waits for a choice, then accepts on its revision.
      await links.first().click()
      await page.waitForURL(/\/proposals\/card-1$/)
      await page.getByRole('button', { name: t.choose }).waitFor()
      assert.equal(await page.getByText(CHOOSE).count(), 1)
      const accept = page.getByRole('button', { name: t.accept, exact: true })
      assert.equal(await accept.isDisabled(), true)
      await page.getByRole('button', { name: t.choose }).click()
      await page.getByRole('option', { name: 'work@gmail.example' }).click()
      await page.getByText(/Mailbox work@gmail\.example/).waitFor()
      await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent === 'Accept' && !b.disabled))
      await shot('detail-chosen')
      await accept.click()
      await page.waitForFunction(() => ![...document.querySelectorAll('button')].some(b => b.textContent === 'Accept'))
      assert.equal(state['card-1'], 'accepted')
      assert.equal(state.executionAsked, false)
      assert.equal(await page.getByText(/Agent and model|Agent 与模型/).count(), 0)
      await shot('detail-accepted')

      // 3. Another card is declined from its detail without any choice.
      await page.goto(`${baseUrl}/spaces/${space}/proposals/card-2`)
      await page.getByRole('button', { name: t.choose }).waitFor()
      await page.getByRole('button', { name: t.reject, exact: true }).click()
      await page.waitForFunction(() => ![...document.querySelectorAll('button')].some(b => b.textContent === 'Reject'))
      assert.equal(state['card-2'], 'rejected')
      assert.ok(!state.requests.includes('POST /actions/source.gmail.monitor.select_mailbox') || state.chosen)
      // Nothing overflows horizontally at this width.
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true)
    } finally {
      await page.close()
    }
  })
}
