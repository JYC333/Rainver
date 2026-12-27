import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { run, turn, page as workPage } from '../modules/agent_work/fixtures.test-support.ts'
import { workspaceChange } from '../modules/runs/workspaceFixtures.test-support.ts'

// The built Room, with one Run's work placed among the messages that arrive
// while it runs. The live stream, the saved reply and a reload must read in
// the same order. No request reaches a backend.
const shots = process.env.TURN_TIMELINE_SHOTS ?? '/tmp/rainver-room-turn-timeline'
const at = second => new Date(Date.UTC(2026, 9, 23, 18, 0, second)).toISOString()
const room = { id: 'room-1', space_id: 'space-1', project_id: 'project-1', project_folder_id: null, title: 'Timeline', status: 'active',
  created_by_user_id: 'user-1', created_at: at(0), updated_at: at(0), is_mainline: true }
const session = { id: 'session-1', room_id: room.id, space_id: room.space_id, project_id: room.project_id, title: 'Conversation',
  status: 'active', created_at: at(0), updated_at: at(0) }
const project = { id: room.project_id, space_id: room.space_id, name: 'Timeline project', status: 'active', current_user_can_read: true, current_user_can_write: true }
const members = [
  { agent_id: 'agent-manager', agent_name: 'Assistant', role: 'manager', status: 'active' },
  { agent_id: 'agent-reviewer', agent_name: 'Reviewer', role: 'member', status: 'active' },
  { agent_id: 'agent-tester', agent_name: 'Tester', role: 'member', status: 'active' },
]
const pageOf = items => ({ items, total: items.length, limit: 100, offset: 0 })
const said = (id, second, content, extra = {}) => ({ id, session_id: session.id, space_id: room.space_id, role: 'user', user_id: 'user-1',
  sender_agent_id: null, run_id: null, content, metadata_json: {}, created_at: at(second), ...extra })
const replied = (id, second, runId, agentId, content) => said(id, second, content, { role: 'assistant', user_id: null, sender_agent_id: agentId, run_id: runId,
  metadata_json: { status: 'succeeded' } })
const text = (index, second, value, marks) => ({ type: 'text', index, started_at: at(second), text: value, ...(marks ? { marks } : {}) })
const tool = (index, second, name, status = 'succeeded') => ({ type: 'tool_call', index, started_at: at(second), call_id: `c${index}`, name, kind: null, status, input: null, output: null })
const hostTurn = (run_id, state, parts) => turn({ run_id, state, parts, source: 'host_thread_events' })

let server, browser, baseUrl
before(async () => {
  mkdirSync(shots, { recursive: true })
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

/** A Room whose messages, Runs and turns the test moves along; live turns are pushed on their open stream. */
async function openRoom({ locale, theme, width }, state) {
  const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
  const unexpected = []
  page.on('pageerror', error => unexpected.push(String(error)))
  await page.addInitScript(({ locale, theme }) => {
    localStorage.setItem('rainver:locale', locale)
    localStorage.setItem('rainver:theme', theme)
    window.fixtureTurns = {}
    const fetch = window.fetch.bind(window)
    window.fetch = (url, options) => {
      const runId = String(url).match(/\/runs\/([^/?]+)\/turn\/stream$/)?.[1]
      if (!runId) return fetch(url, options)
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          const push = () => {
            const turn = window.fixtureTurns[runId]
            if (turn) controller.enqueue(new TextEncoder().encode(`event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', turn })}\n\n`))
          }
          push()
          window.addEventListener('fixture:turns', push, { signal: options.signal })
          options.signal.addEventListener('abort', () => controller.close(), { once: true })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } }))
    }
  }, { locale, theme })
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
    const runId = path.match(/^\/runs\/([^/]+)/)?.[1]
    const reply = json => route.fulfill({ json })
    if (path === '/me') return reply({ id: 'user-1', name: 'Reader', email: 'reader@example.test', default_space_id: room.space_id, instance_role: 'member' })
    if (path === '/me/spaces') return reply([{ id: room.space_id, name: 'Space', type: 'personal', role: 'owner' }])
    if (path === '/me/plugins/effective') return reply({ spaces: [] })
    if (path === '/rooms') return reply(pageOf([room]))
    if (path === `/rooms/${room.id}`) return reply({ room, viewer_can_write: false, other_member_names: [], agent_count: 3, agent_members: members, user_members: [] })
    if (path === `/rooms/${room.id}/conversations`) return reply(pageOf([session]))
    if (path.endsWith('/messages')) return reply({ ...pageOf(state.messages), conversation: session, queued: [] })
    if (path === '/projects') return reply(pageOf([project]))
    if (path === `/projects/${project.id}`) return reply(project)
    if (path === `/projects/${project.id}/overview`) return reply({ project, brief: null, attention: [] })
    if (path.endsWith('/quota')) return reply({ warn_pct: 80, logins: [], holds: [] })
    if (path === '/agents' || path.endsWith('/members')) return reply([])
    if (path === '/me/agent-attention') return reply(workPage([]))
    if (runId && path === `/runs/${runId}` && state.runs[runId]) return reply(run({ id: runId, space_id: room.space_id, session_id: session.id, owner_user_id: 'user-1', ...state.runs[runId] }))
    if (runId && path.endsWith('/authorization-requests')) return reply(state.authorizations ?? [])
    if (runId && path.endsWith('/turn') && state.turns[runId]) return reply(state.turns[runId])
    return route.fulfill({ status: 404, json: { detail: 'Unavailable in this fixture' } })
  })
  const url = `${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`
  await page.goto(url)
  const transcript = page.locator('[data-conversation-content]')
  return {
    page, transcript, unexpected,
    push: async () => {
      await page.evaluate(turns => { Object.assign(window.fixtureTurns, turns); window.dispatchEvent(new Event('fixture:turns')) }, state.turns)
    },
    /** Every fragment is on screen once, in this order. */
    reads: async (fragments) => {
      const positions = async () => {
        const all = await transcript.innerText()
        return fragments.map(fragment => [fragment, all.indexOf(fragment), all.split(fragment).length - 1])
      }
      const ordered = found => found.every(([, position, count], index) => count === 1 && position > (found[index - 1]?.[1] ?? -1))
      const deadline = Date.now() + 12_000
      let found = await positions()
      while (!ordered(found) && Date.now() < deadline) {
        await page.waitForTimeout(100)
        found = await positions()
      }
      assert.ok(ordered(found), `expected in order, once each: ${JSON.stringify(found)}\n${await transcript.innerText()}`)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    },
    shot: async name => {
      await transcript.evaluate(node => { node.parentElement.scrollTop = 0 })
      await page.screenshot({ path: `${shots}/${name}-${locale}-${theme}-${width}.png`, animations: 'disabled' })
    },
    /** Opens every folded stretch of work, wherever it sits. */
    unfold: async () => {
      const closed = transcript.locator('details:not([open]) > summary')
      while (await closed.count()) await closed.first().click()
      const folded = transcript.locator('[data-conversation-disclosure][aria-expanded="false"]').filter({ hasText: /show work|显示过程/ })
      while (await folded.count()) await folded.first().click()
    },
  }
}

const views = [
  { locale: 'zh-CN', theme: 'light', width: 1280 },
  { locale: 'en', theme: 'dark', width: 1280 },
  { locale: 'en', theme: 'light', width: 390 },
  { locale: 'zh-CN', theme: 'dark', width: 390 },
]

for (const view of views) test(`additions to a running turn divide its work where they were sent (${view.locale} ${view.theme} ${view.width})`, async () => {
  const ask = said('ask', 0, 'Please check the export.', { metadata_json: { run_ids: ['run-main'] } })
  const first = said('first', 10, 'ADDITION ONE: also the header.', { run_id: 'run-main' })
  const second = said('second', 20, 'ADDITION TWO: keep it short.', { run_id: 'run-main' })
  const state = { messages: [ask], runs: { 'run-main': { agent_id: 'agent-manager', status: 'running', ended_at: null } }, turns: {} }
  state.turns['run-main'] = hostTurn('run-main', 'working', [text(0, 1, 'Reading the export.\n'), tool(1, 3, 'Open export file', 'running')])
  const view_ = await openRoom(view, state)
  try {
    await view_.push()
    await view_.reads(['Please check', 'Reading the export.', 'Open export file'])

    // The addition arrives; the step still running then finishes, and prose continues across it.
    state.messages = [ask, first]
    await view_.reads(['Reading the export.', 'Open export file', 'ADDITION ONE'])
    const crossing = 'Rows look right.\nHeader needs a fix.\n'
    state.turns['run-main'] = hostTurn('run-main', 'working', [text(0, 1, 'Reading the export.\n'), tool(1, 3, 'Open export file'),
      text(2, 8, crossing, [{ offset: 17, at: at(12) }]), tool(3, 14, 'Edit header', 'running')])
    await view_.push()
    const afterFirst = ['Please check', 'Reading the export.', 'Open export file', 'Rows look right.', 'ADDITION ONE', 'Header needs a fix.', 'Edit header']
    await view_.reads(afterFirst)
    assert.equal(await view_.page.getByTestId('turn-run-main').count(), 1)
    assert.equal(await view_.page.getByTestId('conversation-run-controls-run-main').getByRole('button').count(), 1)

    state.messages = [ask, first, second]
    const work = [text(0, 1, 'Reading the export.\n'), tool(1, 3, 'Open export file'), text(2, 8, crossing, [{ offset: 17, at: at(12) }]),
      tool(3, 14, 'Edit header'), tool(4, 24, 'Run export check')]
    state.turns['run-main'] = hostTurn('run-main', 'working', work)
    await view_.push()
    const order = [...afterFirst, 'ADDITION TWO', 'Run export check']
    await view_.reads(order)
    await view_.shot('additions-live')

    // The reply is saved: the same order, the reply once, in the last place.
    const done = hostTurn('run-main', 'done', [...work, text(5, 28, 'The export is fixed.')])
    state.turns['run-main'] = done
    state.runs['run-main'] = { agent_id: 'agent-manager', status: 'succeeded' }
    state.messages = [ask, first, second, replied('reply', 30, 'run-main', 'agent-manager', 'The export is fixed.')]
    await view_.push()
    await view_.page.getByTestId('turn-run-main').waitFor({ state: 'detached' })
    await view_.reads(['Please check', 'ADDITION ONE', 'ADDITION TWO', 'The export is fixed.'])
    assert.equal(await view_.page.getByTestId('turn-work-run-main').count(), 2)
    await view_.shot('additions-done')
    await view_.unfold()
    await view_.reads([...order, 'The export is fixed.'])

    await view_.page.reload()
    await view_.reads(['Please check', 'ADDITION ONE', 'ADDITION TWO', 'The export is fixed.'])
    await view_.page.getByTestId('turn-work-run-main').first().waitFor()
    await view_.unfold()
    await view_.reads([...order, 'The export is fixed.'])
    await view_.shot('additions-reloaded')
    assert.deepEqual(view_.unexpected, [])
  } finally { await view_.page.close() }
})

const delegationViews = [...views, { locale: 'zh-CN', theme: 'light', width: 1600 }, { locale: 'zh-CN', theme: 'dark', width: 1600 }]
for (const view of delegationViews) test(`delegated work is one card where it was handed over, each Agent's process beside it (${view.locale} ${view.theme} ${view.width})`, async () => {
  const children = ['run-review', 'run-test']
  const ask = said('ask', 0, 'Have it reviewed and tested.', { metadata_json: { run_ids: ['run-main'], delegated_run_ids: children } })
  const tasks = { 'agent-reviewer': 'Review the export change.\nLook at the header first.', 'agent-tester': 'Run the export suite.' }
  const child = (agent_id, status, extra = {}) => ({ agent_id, status, parent_run_id: 'run-main', delegation_id: `delegation-${agent_id}`, instruction: tasks[agent_id],
    created_at: at(4), ...(status === 'running' ? { ended_at: null } : { ended_at: at(18) }), ...extra })
  const state = { messages: [ask], turns: {}, runs: {
    'run-main': { agent_id: 'agent-manager', status: 'running', ended_at: null, created_at: at(0) },
    'run-review': child('agent-reviewer', 'running'), 'run-test': child('agent-tester', 'running'),
  } }
  const planned = [text(0, 1, 'Planning the review.\n'), tool(1, 3, 'Delegate to both')]
  state.turns['run-main'] = hostTurn('run-main', 'working', planned)
  state.turns['run-review'] = hostTurn('run-review', 'working', [tool(0, 5, 'Read the diff', 'running')])
  state.turns['run-test'] = hostTurn('run-test', 'working', [tool(0, 6, 'Prepare fixtures', 'running')])
  const view_ = await openRoom(view, state)
  const { page } = view_
  const words = view.locale === 'en' ? { done: 'Done', working: 'Working', all: 'All done', failed: 'Failed', back: 'Back', close: 'Close this work' }
    : { done: '已完成', working: '进行中', all: '全部完成', failed: '失败', back: '返回', close: '关闭过程' }
  const row = id => page.locator(`[data-delegated-run="${id}"]`)
  const pane = page.getByTestId('delegated-run-pane')
  try {
    await view_.push()
    // Each Agent is a row: whose, what for, and what it is doing. Its steps are not in the conversation.
    await view_.reads(['Have it reviewed', 'Planning the review.', 'Delegate to both', 'Review the export change.', 'Read the diff', 'Run the export suite.', 'Prepare fixtures'])
    assert.equal(await page.getByTestId('delegation-card').count(), 1)
    assert.equal(await page.getByTestId('turn-run-review').count(), 0)
    assert.match(await row('run-review').innerText(), new RegExp(words.working))

    // One result returns: its row says so, and the delegator goes on below the card.
    const review = replied('review', 10, 'run-review', 'agent-reviewer', '**REVIEW RESULT**: the header is fine.\n\nMore detail.')
    state.messages = [ask, review]
    state.runs['run-review'] = child('agent-reviewer', 'succeeded', { ended_at: at(10) })
    state.turns['run-review'] = hostTurn('run-review', 'done', [tool(0, 5, 'Read the diff'), text(1, 9, review.content)])
    state.turns['run-test'] = hostTurn('run-test', 'working', [tool(0, 6, 'Prepare fixtures'), tool(1, 13, 'Run the suite', 'running')])
    const reviewed = [...planned, text(2, 12, 'Weighing the review.\n'), tool(3, 14, 'Apply review notes', 'running')]
    state.turns['run-main'] = hostTurn('run-main', 'working', reviewed)
    await view_.push()
    await view_.reads(['Planning the review.', 'Delegate to both', 'REVIEW RESULT: the header is fine.', 'Run the suite', 'Weighing the review.', 'Apply review notes'])
    assert.match(await row('run-review').innerText(), new RegExp(words.done))
    assert.equal(await view_.transcript.getByText('More detail.').count(), 0)
    await view_.shot('delegation-live')

    // A row opens the whole process on this page; it follows the work, and another row replaces it.
    await row('run-test').click()
    await pane.waitFor()
    await pane.getByText('Prepare fixtures').waitFor()
    assert.equal(await pane.locator('[data-conversation-composer]').count(), 0)
    const box = await pane.boundingBox()
    const covers = await pane.getAttribute('data-layout') === 'cover'
    assert.equal(covers, view.width < 1280, `${JSON.stringify(box)}`)
    if (covers) assert.ok(box.width >= view.width - 40)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    state.turns['run-test'] = hostTurn('run-test', 'working', [tool(0, 6, 'Prepare fixtures'), tool(1, 13, 'Run the suite'), tool(2, 16, 'Collect the report', 'running')])
    await view_.push()
    await pane.getByText('Collect the report').waitFor()
    await page.waitForTimeout(400)
    await page.screenshot({ path: `${shots}/delegation-pane-${view.locale}-${view.theme}-${view.width}.png`, animations: 'disabled' })
    if (!covers) {
      // The divider drags, and the width is remembered.
      const handle = page.locator('[aria-controls="delegated-run-pane"]')
      await handle.focus()
      await page.keyboard.press('Home')
      assert.ok(Math.abs((await pane.boundingBox()).width - 320) <= 1)
      await row('run-review').click()
      await pane.getByText('More detail.').waitFor()
      await pane.getByText('Read the diff').waitFor()
      assert.equal(await page.evaluate(() => localStorage.getItem('rainver:delegated-pane-width')), '320')
    }
    await pane.getByRole('button', { name: covers ? words.back : words.close }).click()
    await pane.waitFor({ state: 'detached' })

    // The delegator waits for the second result, then resumes below the card.
    state.runs['run-main'] = { agent_id: 'agent-manager', status: 'waiting_for_dependency', ended_at: null, created_at: at(0) }
    const waited = [...planned, text(2, 12, 'Weighing the review.\n'), tool(3, 14, 'Apply review notes')]
    state.turns['run-main'] = hostTurn('run-main', 'working', waited)
    // Woken by a message meanwhile, it answers openly while the work goes on.
    const answered = { ...replied('interim', 17, null, 'agent-manager', 'It is halfway; I passed your point on.'), metadata_json: { interim_run_id: 'run-main' } }
    state.messages = [ask, review, answered]
    state.turns['run-main'] = hostTurn('run-main', 'working', [...waited, text(4, 16, 'It is halfway; I passed your point on.')])
    await view_.push()
    await view_.reads(['Planning the review.', 'Delegate to both', 'REVIEW RESULT', 'It is halfway; I passed your point on.'])
    await view_.shot('delegation-waiting')

    state.runs['run-test'] = child('agent-tester', 'failed', { error_json: { error_code: 'runtime_adapter_transport_failed' } })
    state.turns['run-test'] = hostTurn('run-test', 'failed', [tool(0, 6, 'Prepare fixtures')])
    const resumed = [...waited, text(4, 16, 'It is halfway; I passed your point on.'), tool(5, 23, 'Combine both results'), text(6, 27, 'Both are settled.')]
    state.runs['run-main'] = { agent_id: 'agent-manager', status: 'succeeded', created_at: at(0) }
    state.turns['run-main'] = hostTurn('run-main', 'done', resumed)
    state.messages = [ask, review, answered, replied('reply', 30, 'run-main', 'agent-manager', 'Both are settled.')]
    await view_.push()
    await page.getByTestId('turn-run-main').waitFor({ state: 'detached' })
    // The card stays where the work was handed over, closed up, with the failure's reason.
    const final = ['Have it reviewed', 'Planning the review.', 'Delegate to both', 'REVIEW RESULT', words.failed, 'Weighing the review.', 'Apply review notes', 'It is halfway', 'Combine both results', 'Both are settled.']
    await view_.unfold()
    await view_.reads(final)
    assert.equal(await page.getByTestId('delegation-card').getAttribute('data-settled'), 'true')
    await view_.shot('delegation-done')
    await page.reload()
    await page.getByTestId('turn-work-run-main').first().waitFor()
    await page.waitForTimeout(500)
    await view_.unfold()
    await view_.reads(final)
    await row('run-review').click()
    await pane.getByText('More detail.').waitFor()
    await pane.getByText('Read the diff').waitFor()
    assert.deepEqual(view_.unexpected, [])
  } finally { await page.close() }
})

test('approval, failure, retry and the workspace card stay single, below the last work', async () => {
  const view = { locale: 'en', theme: 'light', width: 1280 }
  const ask = said('ask', 0, 'Please publish it.', { metadata_json: { run_ids: ['run-main'] } })
  const addition = said('addition', 10, 'ADDITION: use the new title.', { run_id: 'run-main' })
  const work = [tool(0, 3, 'Prepare the page'), tool(1, 14, 'Change the title')]
  const model_selection = { requested: 'model-a', reported: 'model-a', status: 'reported' }
  const state = {
    messages: [ask, addition],
    runs: { 'run-main': { agent_id: 'agent-manager', status: 'waiting_for_review', ended_at: null, error_json: { authorization_request_id: 'auth-1' } } },
    turns: { 'run-main': { ...hostTurn('run-main', 'blocked', work), blocked_on: 'authorization', model_selection } },
    authorizations: [{ id: 'auth-1', run_id: 'run-main', status: 'pending', action_id: 'page.publish', reason: 'Publishing needs approval', approver: 'space_admin', risk_level: 'medium' }],
  }
  const view_ = await openRoom(view, state)
  try {
    await view_.push()
    await view_.reads(['Please publish it.', 'Prepare the page', 'ADDITION', 'Change the title', 'approval needed', 'Publishing needs approval'])
    assert.equal(await view_.transcript.getByText(/model-a/).count(), 2) // requested and reported, on one line
    await view_.shot('approval')

    // It then fails without a reply: one failure and one workspace card, after the last work.
    state.runs['run-main'] = { agent_id: 'agent-manager', status: 'failed', error_json: { error_code: 'runtime_adapter_transport_failed' },
      workspace_changes: [workspaceChange({ change_set_id: 'change-1', state: 'open' })] }
    state.turns['run-main'] = { ...hostTurn('run-main', 'failed', [...work,
      { type: 'diagnostic', index: 2, started_at: at(16), level: 'error', text: 'transport', error_code: 'runtime_adapter_transport_failed' }]), model_selection }
    await view_.push()
    const failed = view_.page.getByTestId('turn-run-main')
    const card = view_.page.getByTestId('turn-workspace-summary')
    await card.waitFor()
    assert.equal(await card.count(), 1)
    assert.equal(await failed.count(), 1)
    assert.equal(await view_.page.getByTestId('conversation-run-controls-run-main').count(), 1)
    assert.ok(await failed.evaluate(turn => Boolean(turn.compareDocumentPosition(document.querySelector('[data-testid="turn-workspace-summary"]')) & Node.DOCUMENT_POSITION_FOLLOWING)))
    await view_.reads(['Please publish it.', 'Prepare the page', 'ADDITION', 'Change the title'])
    assert.equal(await view_.page.getByTestId('turn-work-run-main').getByText('failed', { exact: false }).count(), 0)
    await view_.shot('failure')
    assert.deepEqual(view_.unexpected, [])
  } finally { await view_.page.close() }
})
