import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { run, turn, work, workRun, page as attentionPage } from '../modules/agent_work/fixtures.test-support.ts'

// A person follows what they asked for, never its executions: Home and the Task page show the whole
// work, and an old link to one execution leads to the Task, the work itself or a useful way on.
const space = '00000000-0000-4000-8000-00000000aa01', user = 'user-whole', now = '2026-12-01T09:00:00Z'
const shots = process.env.WHOLE_WORK_SHOTS ?? '/tmp/rainver-whole-work-shots'
const ids = { first: '11111111-1111-4111-8111-111111111111', retry: '22222222-2222-4222-8222-222222222222', child: '33333333-3333-4333-8333-333333333333',
  alone: '44444444-4444-4444-8444-444444444444', gone: '66666666-6666-4666-8666-666666666666', background: '77777777-7777-4777-8777-777777777777' }
const task = { id: 'task-whole', space_id: space, project_id: null, task_role: 'primary', owner_user_id: user, project_folder_id: null, board_id: null, column_id: null, parent_task_id: null,
  title: 'Prepare the launch notes', description: null, task_type: 'build', status: 'in_progress', priority: 'normal', risk_level: 'low', visibility: 'private', access_level: 'full',
  created_by_user_id: user, created_by_agent_id: null, assigned_user_id: user, assigned_agent_id: null, claimed_by_user_id: null, claimed_by_agent_id: null, source_activity_id: null,
  source_run_id: null, source_proposal_id: null, source_artifact_id: null, due_at: null, start_after: null, completed_at: null, cancelled_at: null, blocked_reason: null, created_at: now, updated_at: now, deleted_at: null }
// One Task: a first attempt that failed and was retried, a delegated step, and the retry now waiting for a decision.
const request = { id: 'auth-whole', space_id: space, run_id: ids.retry, agent_id: 'agent-whole', instructed_by_user_id: user, policy_decision_record_id: 'pdr', action_id: 'project.files.write', policy_action: 'write',
  project_id: null, resource_kind: null, resource_id: null, reason: 'Write the launch notes file', status: 'pending', resulting_action_grant_id: null, decided_by_user_id: null, requested_at: now, decided_at: null, approver: 'space_owner' }
const taskWork = work({ identity: { kind: 'task', source_id: task.id }, work_key: 'task-work', title: task.title, space_id: space, project_id: null, group: 'needs_you', unread: false, read_states: [], task_status: 'in_progress', last_activity_at: now,
  runs: [workRun({ run_id: ids.retry, agent_name: 'Writer', status: 'waiting_for_review', turn_state: 'blocked', blocked_on: 'authorization', ended_at: null, started_at: now, retry_of_run_id: ids.first }),
    workRun({ run_id: ids.first, agent_name: 'Writer', status: 'failed', turn_state: 'failed', retry_superseded: true }), workRun({ run_id: ids.child, agent_name: 'Checker', delegation_id: 'd1', parent_run_id: ids.retry })],
  reasons: [{ kind: 'authorization', run_id: ids.retry, authorization_request_id: request.id, responsible: { kind: 'user', id: user, display_name: 'Reader' } }],
  visible_run_count: 3, operations: [{ kind: 'open_task', space_id: space, task_id: task.id }] })
const aloneWork = work({ identity: { kind: 'run', source_id: ids.alone }, work_key: 'alone-work', title: 'Agent work', space_id: space, project_id: null, unread: false, read_states: [], last_activity_at: now,
  runs: [workRun({ run_id: ids.alone, agent_name: 'Morning scout', ended_at: now })] })
const runs = {
  [ids.retry]: run({ id: ids.retry, space_id: space, agent_id: 'agent-whole', status: 'waiting_for_review', owner_user_id: user, instructed_by_user_id: user, ended_at: null, error_message: 'Agent authorization request is pending review.', error_json: { error_code: 'authorization_request_pending', authorization_request_id: request.id } }),
  [ids.alone]: run({ id: ids.alone, space_id: space, agent_id: 'agent-whole', status: 'succeeded', owner_user_id: user, instructed_by_user_id: user }),
  [ids.background]: run({ id: ids.background, space_id: space, agent_id: null, agent_version_id: null, execution_kind: 'provider_task', status: 'failed', error_message: 'provider_http_500', error_json: { error_code: 'provider_http_500' } }),
}
const pageOf = items => ({ items, total: items.length, limit: 50, offset: 0 })

async function fixtures(page, missed) {
  const list = attentionPage([taskWork, aloneWork], { counts: { needs_you: 1, recently_finished: 1, working: 0, waiting: 0, idle: 0 } })
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v1', ''), json = data => route.fulfill({ json: data })
    const [, runId, part] = path.match(/^\/runs\/([^/]+)(?:\/(.+))?$/) ?? []
    if (path === '/me') return json({ id: user, name: 'Reader', display_name: 'Reader', email: 'reader@example.test', default_space_id: space, instance_role: 'user', is_instance_admin: false })
    if (path === '/me/spaces') return json([{ id: space, name: 'Personal', type: 'personal', role: 'owner' }])
    if (path === '/me/plugins/effective') return json({ spaces: [] })
    if (path === '/me/summary') return json({ pending_proposals_count: 0, assigned_tasks_count: 1, recent_runs: [{ id: ids.first, status: 'failed', run_type: 'agent', space_id: space }], recent_participation: [], accessible_spaces_count: 1,
      spaces: [{ space_id: space, name: 'Personal', type: 'personal', pending_proposals_count: 0, assigned_tasks_count: 1, recent_failed_runs_count: 3 }] })
    if (path.endsWith('/reading')) return json({ items: [], total: 0, next_cursor: null })
    if (path === '/me/assistant/latest-reply') return json(null)
    if (path === '/proposals') return json(pageOf([]))
    if (path === '/me/timeline' || path === '/me/pending') return json([])
    if (path === '/me/tasks') return json(pageOf([]))
    if (path === '/me/agent-attention') return json(list)
    if (path === '/me/agent-attention/snapshot') return json({ type: 'attention.snapshot', seq: 1, version: 'whole', unread_count: 0, page: list, notices: [] })
    if (path === '/me/agent-attention/stream') return route.fulfill({ status: 503, body: '' })
    if (path === '/me/agent-attention/views') return json({ read_count: 0, read_states: [] })
    if (path === '/me/agent-attention/item/results') return json({ runs: url.searchParams.get('source_id') === task.id ? taskWork.runs.filter(item => !item.retry_superseded) : aloneWork.runs, next_cursor: null })
    if (path === '/me/agent-attention/item') {
      const id = url.searchParams.get('source_id')
      const item = id === task.id || taskWork.runs.some(member => member.run_id === id) ? taskWork : id === ids.alone ? aloneWork : null
      return item ? json(item) : route.fulfill({ status: 404, json: { detail: 'Agent work not found' } })
    }
    if (path === `/tasks/${task.id}`) return json(task)
    if (path === `/tasks/${task.id}/work`) return json({ task: { id: task.id, project_id: null, title: task.title, status: task.status, definition_of_done: null, required_outputs: [], completed_at: null },
      responsible: { kind: 'user', id: user, display_name: 'Reader' }, completion: { ok: false, missing: ['evaluation'] }, evaluation: null, present_outputs: [], links: [], runs: [],
      events: [{ id: 'e1', event_kind: 'task.run_settled', data_json: { run_id: ids.first, status: 'failed' }, actor: { kind: 'system', id: null, display_name: 'System' }, created_at: now }] })
    if (path.startsWith(`/tasks/${task.id}/`)) return part === 'plan' ? json(null) : json(pageOf([]))
    if (runId && !runs[runId]) return route.fulfill({ status: 404, json: { detail: 'Run not found' } })
    if (runId && !part) return json(runs[runId])
    if (part === 'turn') return json(runId === ids.retry ? turn({ run_id: runId, state: 'blocked', blocked_on: 'authorization', parts: [{ type: 'text', index: 0, text: 'The draft is ready to write.' }] })
      : turn({ run_id: runId, parts: [{ type: 'text', index: 0, text: 'Three new papers match your topic.' }] }))
    if (part === 'authorization-requests') return json(runId === ids.retry ? [request] : [])
    if (part === 'artifacts') return json(pageOf(runId === ids.alone ? [{ id: 'artifact-1', space_id: space, run_id: runId, title: 'Morning digest', artifact_type: 'report', created_at: now, exportable: true }] : []))
    if (path === '/queries/agent_data_read.list') return json({ status: 'succeeded', data: { items: [], has_more: false } })
    if (path === '/queries/plugin_data_grant.list') return json({ status: 'succeeded', data: { items: [], consentable: [] } })
    if (path === '/agents' || path === '/boards') return json(path === '/agents' ? [] : pageOf([]))
    missed.push(path)
    return route.fulfill({ status: 404, json: { detail: `No fixture: ${path}` } })
  })
}

let server, browser, baseUrl = process.env.LAYOUT_BASE_URL
before(async () => {
  await mkdir(shots, { recursive: true })
  if (!baseUrl) { server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } }); baseUrl = `http://127.0.0.1:${server.httpServer.address().port}` }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })

/** No page here names an execution, its identifier, its raw error or the attempt that recovered by itself. */
async function plain(page, name) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const text = await page.locator('body').innerText()
  assert.doesNotMatch(text, /\bRuns?\b|运行详情|执行记录|执行历史|[0-9a-f]{8}-[0-9a-f]{4}|1111111|2222222|4444444|provider_http|authorization_request|error_code|waiting_for_review|No fixture/, name)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${name} fits its width`)
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true, animations: 'disabled' })
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`whole work from its parents to its destinations: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 1800 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
    const page = await context.newPage(), errors = [], missed = [], en = locale === 'en', tag = `${locale}-${theme}-${width}`
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    try {
      await fixtures(page, missed)
      // Home: one row for the Task however many attempts and helpers it took, and what it needs.
      await page.goto(`${baseUrl}/home`)
      const row = page.getByRole('button', { name: new RegExp(task.title) })
      await row.waitFor()
      assert.equal(await row.count(), 1)
      assert.match(await row.innerText(), en ? /Needs action/i : /需要行动/)
      await page.getByRole('button', { name: en ? /Morning scout/ : /Morning scout/ }).waitFor()
      await plain(page, `home-${tag}`)
      // Task page: progress, the decision it waits for, and no claim of completion.
      await row.click()
      await page.waitForURL(url => url.pathname.endsWith(`/tasks/${task.id}`))
      const approve = page.getByRole('button', { name: en ? 'Approve authorization' : '批准授权', exact: true })
      await approve.waitFor()
      assert.equal(await approve.count(), 1)
      await page.getByText(request.reason, { exact: true }).waitFor()
      await plain(page, `task-${tag}`)
      // Old links: every execution of the Task, the recovered one too, opens that same Task.
      await page.goto(`${baseUrl}/spaces/${space}/runs/${ids.first}`)
      await page.waitForURL(url => url.pathname.endsWith(`/tasks/${task.id}`))
      await approve.waitFor()
      // Work with neither Task nor conversation is shown as itself, with its result and outputs.
      await page.goto(`${baseUrl}/spaces/${space}/runs/${ids.alone}`)
      await page.getByText('Three new papers match your topic.', { exact: true }).waitFor()
      await page.getByRole('link', { name: /Morning digest/ }).first().waitFor()
      await plain(page, `work-${tag}`)
      // Background processing says where to continue without its raw error.
      await page.goto(`${baseUrl}/spaces/${space}/runs/${ids.background}`)
      await page.getByRole('heading', { name: en ? 'Background processing' : '后台处理' }).waitFor()
      await plain(page, `background-${tag}`)
      // A missing or refused target keeps the person's way to their work.
      await page.goto(`${baseUrl}/spaces/${space}/runs/${ids.gone}`)
      const conversations = page.getByRole('link', { name: en ? 'Open Conversations' : '打开对话', exact: true })
      await conversations.waitFor()
      await plain(page, `missing-${tag}`)
      await conversations.click()
      await page.waitForURL(url => url.pathname.endsWith('/agent-work'))
      await page.locator('[data-work-row]').first().waitFor()
      await plain(page, `conversations-${tag}`)
      // The old list address opens the same place.
      await page.goto(`${baseUrl}/spaces/${space}/runs`)
      await page.waitForURL(url => url.pathname.endsWith('/agent-work'))
      assert.deepEqual(errors, [])
    } catch (error) {
      await page.screenshot({ path: `${shots}/failure-${tag}.png`, fullPage: true })
      console.error([...new Set(missed)].join(' '))
      throw error
    } finally { await context.close() }
  })
}

for (const [locale, theme, width] of [['en', 'light', 1280], ['zh-CN', 'dark', 390]]) {
  test(`a work's badge and its controls follow one Run through a Stop: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
    const page = await context.newPage(), missed = [], tag = `${locale}-${theme}-${width}`
    page.setDefaultTimeout(8_000)
    let status = 'running'
    try {
      await fixtures(page, missed)
      const live = { ...aloneWork, group: 'working', runs: [workRun({ run_id: ids.alone, agent_name: 'Morning scout', status: 'running', turn_state: 'working', ended_at: null, started_at: now })] }
      await page.route('**/api/v1/**', route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
        if (path === '/actions/run.stop') { status = 'cancelling'; return route.fulfill({ json: { status: 'succeeded', data: {} } }) }
        if (path === `/runs/${ids.alone}`) return route.fulfill({ json: { ...runs[ids.alone], status, ended_at: status === 'cancelled' ? now : null } })
        if (path === `/runs/${ids.alone}/turn`) return route.fulfill({ json: turn({ run_id: ids.alone, state: 'working', parts: [{ type: 'text', index: 0, text: 'Looking through the papers.' }] }) })
        if (path === '/me/agent-attention/item') return route.fulfill({ json: live })
        if (path === '/me/agent-attention/item/results') return route.fulfill({ json: { runs: live.runs, next_cursor: null } })
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${space}/runs/${ids.alone}`)
      const en = locale === 'en', controls = page.getByTestId(`conversation-run-controls-${ids.alone}`)
      const stop = controls.getByRole('button', { name: en ? 'Stop' : '停止', exact: true })
      const labels = en ? { running: 'Running', cancelling: 'Stopping', cancelled: 'Cancelled' } : { running: '执行中', cancelling: '停止中', cancelled: '已取消' }
      const badge = label => page.getByText(label, { exact: true }).first()
      await stop.waitFor()
      await badge(labels.running).waitFor()
      await stop.click()
      await badge(labels.cancelling).waitFor()
      assert.ok(await stop.isDisabled())
      await page.screenshot({ path: `${shots}/stopping-${tag}.png`, animations: 'disabled' })
      status = 'cancelled'
      await badge(labels.cancelled).waitFor()
      await controls.getByText(en ? /^Turn cancelled/ : /^回合已取消/).waitFor()
      assert.equal(await stop.count(), 0)
      assert.equal(await page.getByText(labels.running, { exact: true }).count(), 0)
      await page.screenshot({ path: `${shots}/stopped-${tag}.png`, animations: 'disabled' })
    } catch (error) {
      await page.screenshot({ path: `${shots}/failure-stop-${tag}.png` })
      console.error([...new Set(missed)].join(' '))
      throw error
    } finally { await context.close() }
  })
}

for (const [locale, theme, width] of [['en', 'dark', 390], ['zh-CN', 'light', 1280]]) {
  test(`a work's result stands on its Run while the turn is slow, and ends with a refusal: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
    const page = await context.newPage(), missed = [], tag = `${locale}-${theme}-${width}`, en = locale === 'en'
    page.setDefaultTimeout(8_000)
    let stopped = false, shared = false, reads = 0
    try {
      await fixtures(page, missed)
      const live = { ...aloneWork, group: 'working', runs: [workRun({ run_id: ids.alone, agent_name: 'Morning scout', status: 'running', turn_state: 'working', ended_at: null, started_at: now })] }
      // Two decisions wait; the second Run is one this person may no longer read.
      const both = { ...taskWork, reasons: [...taskWork.reasons, { kind: 'run_decision', run_id: ids.child, responsible: { kind: 'user', id: user, display_name: 'Reader' } }] }
      await page.route('**/api/v1/**', route => {
        const url = new URL(route.request().url()), path = url.pathname.replace('/api/v1', '')
        if (path === '/actions/run.stop') { stopped = true; return route.fulfill({ json: { status: 'succeeded', data: {} } }) }
        if (path === `/runs/${ids.alone}`) { reads++; return stopped ? route.fulfill({ status: 404, json: { detail: 'Run not found' } }) : route.fulfill({ json: { ...runs[ids.alone], status: 'running', ended_at: null } }) }
        if (path === `/runs/${ids.alone}/turn`) return undefined // Never answered.
        if (path === `/runs/${ids.child}`) { reads++; return shared ? route.fulfill({ json: { ...runs[ids.retry], id: ids.child, error_message: null, error_json: { supervisor_review: true } } }) : route.fulfill({ status: 403, json: { detail: 'Forbidden' } }) }
        if (path === `/runs/${ids.child}/authorization-requests`) return route.fulfill({ json: [] })
        if (path === `/authorization-requests/${request.id}/approve`) return route.fulfill({ json: { status: 'succeeded', data: { run_id: ids.retry, request_id: request.id } } })
        if (path === '/me/agent-attention/item') return route.fulfill({ json: url.searchParams.get('source_id') === ids.alone ? live : both })
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${space}/runs/${ids.alone}`)
      const stop = page.getByTestId(`conversation-run-controls-${ids.alone}`).getByRole('button', { name: en ? 'Stop' : '停止', exact: true })
      await stop.waitFor()
      const running = page.getByText(en ? 'Running' : '执行中', { exact: true })
      await running.waitFor()
      await plain(page, `slow-turn-${tag}`)
      await stop.click()
      const gone = page.getByRole('alert').filter({ hasText: en ? /no longer accessible/ : /已无法访问/ })
      await gone.waitFor()
      assert.equal(await stop.count(), 0)
      assert.equal(await running.count(), 0)
      const after = reads
      await page.waitForTimeout(2_500)
      assert.equal(reads, after, 'a refused Run is not read again')
      await plain(page, `refused-result-${tag}`)

      await page.goto(`${baseUrl}/spaces/${space}/tasks/${task.id}`)
      const withheld = page.locator(`[data-decision-run="${ids.child}"]`).getByText(en ? 'The details of this work are not shared with you.' : '这项工作的详细过程未向你开放。', { exact: true })
      await withheld.waitFor()
      await page.getByRole('button', { name: en ? 'Approve authorization' : '批准授权', exact: true }).waitFor()
      const once = reads
      await page.waitForTimeout(2_500)
      assert.equal(reads, once, 'nor is one refused to its decision card')
      await plain(page, `refused-decision-${tag}`)
      // Shared again, it comes back when the work is next read, here after the decision beside it, though the work says nothing new.
      shared = true
      await page.getByRole('button', { name: en ? 'Approve authorization' : '批准授权', exact: true }).click()
      await page.locator(`[data-decision-run="${ids.child}"]`).getByRole('button', { name: en ? 'Try again' : '重试', exact: true }).waitFor()
      assert.equal(await withheld.count(), 0)
      await plain(page, `shared-again-${tag}`)
    } catch (error) {
      await page.screenshot({ path: `${shots}/failure-refused-${tag}.png` })
      console.error([...new Set(missed)].join(' '))
      throw error
    } finally { await context.close() }
  })
}
