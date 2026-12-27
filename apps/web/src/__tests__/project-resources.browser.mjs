import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// The built app's Project "Shared resources" dialog (ADR 0039 §2), opened from the
// Project menu, with synthetic APIs only: the owner's own offer with its owner
// controls and form, another member's offers as a covered and an uncovered writer
// reads them, and a request waiting on the owner. Both themes and bundled locales,
// at a phone and a desktop width. Screenshots go to RESOURCE_SHOTS (default
// /tmp/rainver-resource-shots); the assertions guard overflow and each entry.
const shots = process.env.RESOURCE_SHOTS ?? '/tmp/rainver-resource-shots'
mkdirSync(shots, { recursive: true })
const now = '2026-12-10T09:00:00.000Z'
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const space = { id: 'space-share', name: 'Team Space', type: 'team', role: 'member' }
const project = { id: id(1), space_id: space.id, name: 'Atlas research', status: 'active', current_user_can_read: true, current_user_can_write: true,
  created_at: now, updated_at: now, owner_user_id: 'user-avery' }
const pageOf = items => ({ items, total: items.length, limit: 50, offset: 0 })
const grant = patch => ({
  grant_id: id(2), project_id: project.id, owner_user_id: 'user-avery', owner_name: 'Avery', mine: true,
  resource_kind: 'source_connection', resource_id: id(4), resource_label: 'Market and policy news (a deliberately long Source name)',
  purposes: ['project_topic'], member_scope: 'selected', member_user_ids: ['user-dana'], task_ids: null, hidden_task_count: 0,
  read_scope: { source_channel_ids: [id(7)] }, outputs: null, max_tasks: 2, max_runs_per_day: 4,
  expires_at: '2027-01-31T23:59:59.000Z', status: 'active', end_reason: null, revision: 3, created_at: now, updated_at: now,
  can_use: false, unavailable_reason: 'grant_own', tasks_in_use: 1, runs_last_day: 2, execution_label: null, ...patch,
})
const list = {
  grants: [
    grant({ task_ids: [id(16)], hidden_task_count: 1 }),
    grant({ grant_id: id(3), owner_user_id: 'user-dana', owner_name: 'Dana Li', mine: false, resource_kind: 'gmail_mailbox', resource_id: id(5),
      resource_label: 'dana@example.test', purposes: ['application_update'], member_scope: 'future', member_user_ids: null, read_scope: { mail: 'inbox' },
      max_tasks: null, max_runs_per_day: null, expires_at: null, can_use: true, unavailable_reason: null, tasks_in_use: 0, runs_last_day: 0,
      execution_label: 'Codex on Dana’s laptop' }),
    grant({ grant_id: id(6), owner_user_id: 'user-lee', owner_name: 'Lee', mine: false, resource_label: 'Conference calls', can_use: false, unavailable_reason: 'member' }),
    grant({ grant_id: id(9), status: 'revoked', end_reason: 'grant_revoked', resource_label: 'Old feed' }),
  ],
  options: [
    { resource_kind: 'source_connection', resource_id: id(4), label: 'Market and policy news (a deliberately long Source name)', purposes: ['project_topic'],
      available: true, reason: null, granted_grant_id: id(2), channels: [{ id: id(7), label: 'Daily policy digest' }, { id: id(8), label: 'Weekly market roundup' }] },
    { resource_kind: 'gmail_mailbox', resource_id: id(10), label: 'avery@example.test', purposes: ['application_update'], available: true, reason: null, granted_grant_id: null, channels: [] },
  ],
  events: [
    { event: 'granted', code: null, actor_user_id: 'user-avery', actor_name: 'Avery', grant_id: id(2), use_id: null, created_at: now },
    { event: 'task_created', code: null, actor_user_id: 'user-dana', actor_name: 'Dana Li', grant_id: id(2), use_id: id(11), created_at: now },
    { event: 'run_refused', code: 'grant_daily_runs_reached', actor_user_id: null, actor_name: null, grant_id: id(2), use_id: id(11), created_at: now },
  ],
  requests: [
    { request_id: id(12), resource_kind: 'source_connection', owner_user_id: 'user-avery', owner_name: 'Avery', requested_by_user_id: 'user-lee', requester_name: 'Lee',
      to_me: true, exceeded: ['member', 'read_scope'], status: 'pending', created_at: now, digest_id: null, goal_id: id(13) },
    { request_id: id(14), resource_kind: 'gmail_mailbox', owner_user_id: 'user-dana', owner_name: 'Dana Li', requested_by_user_id: 'user-avery', requester_name: 'Avery',
      to_me: false, exceeded: ['max_tasks'], status: 'approved', created_at: now, digest_id: id(15), goal_id: null },
  ],
  can_write: true,
  writers: [{ user_id: 'user-dana', name: 'Dana Li' }, { user_id: 'user-lee', name: 'Lee' }],
  tasks: [
    { task_id: id(16), title: 'Draft the policy brief', status: 'in_progress' },
    { task_id: id(17), title: 'Compare the regional market reports from the last three quarters and summarise what changed (a deliberately long Task title)', status: 'inbox' },
    { task_id: id(18), title: 'Prepare the review meeting', status: 'inbox' },
  ],
}

async function mockApi(page, unknown) {
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url())
    const path = url.pathname.replace('/api/v1', '')
    let data
    if (path === '/me') data = { id: 'user-avery', name: 'Avery', email: 'avery@example.test', default_space_id: space.id, instance_role: 'member' }
    else if (path === '/me/spaces') data = [space]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/projects') data = pageOf([project])
    else if (path === `/projects/${project.id}`) data = project
    else if (path === `/projects/${project.id}/overview`) data = { project, brief: null, attention: [] }
    else if (path === '/queries/project.resource_grant.list') data = { status: 'succeeded', data: list }
    else if (path === '/me/agent-attention' || path === '/rooms/pending-approvals' || path === '/proposals') data = pageOf([])
    else { unknown.add(path); return route.fulfill({ status: 404, json: { detail: 'Unavailable in shared-resources fixture' } }) }
    return route.fulfill({ json: data })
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

const overflow = page => page.evaluate(() => {
  const dialog = document.querySelector('[data-testid="project-resources-dialog"]')
  const wide = [...(dialog?.querySelectorAll('*') ?? [])].filter(el => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'visible' && el.clientWidth > 0)
  return { page: document.documentElement.scrollWidth - window.innerWidth, dialog: dialog ? dialog.scrollWidth - dialog.clientWidth : null, wide: wide.length }
})

for (const [locale, theme] of [['en', 'light'], ['en', 'dark'], ['zh-CN', 'light'], ['zh-CN', 'dark']]) {
  for (const width of [390, 1280]) {
    test(`Project shared resources from the Project menu (${locale}, ${theme}, ${width})`, async () => {
      const page = await browser.newPage({ viewport: { width, height: width < 600 ? 844 : 900 }, serviceWorkers: 'block' })
      page.setDefaultTimeout(8000)
      const unknown = new Set()
      const en = locale === 'en'
      try {
        await page.addInitScript(([nextLocale, nextTheme]) => {
          localStorage.setItem('rainver:locale', nextLocale)
          localStorage.setItem('rainver:theme', nextTheme)
        }, [locale, theme])
        await mockApi(page, unknown)
        await page.goto(`${baseUrl}/spaces/${space.id}/projects/${project.id}`)
        const menu = page.getByTestId('project-menu').first()
        await menu.click()
        const entry = page.getByTestId('project-menu-resources')
        await entry.waitFor()
        await page.screenshot({ path: `${shots}/menu-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        await entry.click()
        const dialog = page.getByTestId('project-resources-dialog')
        await dialog.getByText(en ? 'Offered to this Project' : '已提供给本项目').waitFor()
        assert.equal(await dialog.getByTestId('project-resource-grant').count(), 3)
        await dialog.getByRole('link', { name: en ? 'Review' : '审核' }).waitFor()
        let o = await overflow(page)
        assert.ok(o.page <= 0 && o.dialog <= 0, `overflow ${JSON.stringify(o)}`)
        await page.screenshot({ path: `${shots}/dialog-${locale}-${theme}-${width}.png`, animations: 'disabled', fullPage: false })
        // The rest of the list and the activity, scrolled into view.
        await dialog.getByRole('button', { name: en ? 'Recent activity' : '最近动态' }).click()
        await dialog.evaluate(el => { el.scrollTop = el.scrollHeight })
        await page.screenshot({ path: `${shots}/dialog-end-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        // The owner's change form.
        await dialog.evaluate(el => { el.scrollTop = 0 })
        await dialog.getByTestId('project-resource-grant').first().getByRole('button', { name: en ? 'Change' : '修改' }).click()
        await dialog.getByRole('checkbox', { name: 'Weekly market roundup' }).waitFor()
        assert.equal(await dialog.getByRole('checkbox', { name: 'Dana Li' }).isChecked(), true)
        o = await overflow(page)
        assert.ok(o.page <= 0 && o.dialog <= 0, `form overflow ${JSON.stringify(o)}`)
        await page.screenshot({ path: `${shots}/form-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        // Its Tasks: the ones the owner reads, ticked as offered, and a count of one they no longer see (never named).
        assert.equal(await dialog.getByRole('checkbox', { name: 'Draft the policy brief' }).isChecked(), true)
        const hiddenNote = dialog.getByText(en ? 'It also names 1 Task(s) you can no longer see; they stay as they are.' : '另外还限定了 1 个你已看不到的任务，它们保持不变。')
        await hiddenNote.scrollIntoViewIfNeeded()
        await page.screenshot({ path: `${shots}/form-tasks-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        await dialog.evaluate(el => { el.scrollTop = el.scrollHeight })
        await page.screenshot({ path: `${shots}/form-end-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        // What a Source is offered for: topics as offered; monitoring and rules only once ticked, rules with their actions.
        const monitoring = dialog.getByRole('checkbox', { name: new RegExp(en ? '^Project monitoring' : '^项目监控') })
        await monitoring.scrollIntoViewIfNeeded()
        assert.equal(await dialog.getByRole('checkbox', { name: new RegExp(en ? '^Project topics' : '^项目话题') }).isChecked(), true)
        assert.equal(await monitoring.isChecked(), false)
        await monitoring.check()
        await dialog.getByRole('checkbox', { name: new RegExp(en ? '^Processing rules' : '^处理规则') }).check()
        const markItems = dialog.getByRole('checkbox', { name: en ? 'Marking items' : '标记条目' })
        await markItems.check()
        await markItems.scrollIntoViewIfNeeded()
        o = await overflow(page)
        assert.ok(o.page <= 0 && o.dialog <= 0, `purposes overflow ${JSON.stringify(o)}`)
        await page.screenshot({ path: `${shots}/form-purposes-${locale}-${theme}-${width}.png`, animations: 'disabled' })
        // A new mailbox offer: also what its tasks may record.
        await dialog.getByRole('button', { name: en ? 'Cancel' : '取消' }).click()
        await dialog.getByRole('button', { name: en ? 'Offer a resource' : '提供资源' }).click()
        const outputs = dialog.getByText(en ? 'What its tasks may record' : '其任务可记录的内容')
        await outputs.scrollIntoViewIfNeeded()
        o = await overflow(page)
        assert.ok(o.page <= 0 && o.dialog <= 0, `mailbox form overflow ${JSON.stringify(o)}`)
        await page.screenshot({ path: `${shots}/form-outputs-${locale}-${theme}-${width}.png`, animations: 'disabled' })
      } finally {
        if (unknown.size) console.log('unmocked:', [...unknown].join(' '))
        await page.close()
      }
    })
  }
}
