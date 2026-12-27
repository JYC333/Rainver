import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// The built Automations page with synthetic APIs only: a scheduled Automation's time rule (any `ScheduleSpec`) reads in the
// reader's language beside a legacy cron one, in both themes and bundled locales at a phone and a desktop width.
// Screenshots go to AUTOMATION_SHOTS (default /tmp/rainver-automation-shots) for visual inspection.
const shots = process.env.AUTOMATION_SHOTS ?? '/tmp/rainver-automation-shots'
mkdirSync(shots, { recursive: true })
const now = '2026-12-17T09:00:00.000Z'
const space = { id: 'space-auto', name: 'Lab Space', type: 'team', role: 'owner' }
const agent = { id: 'agent-auto', space_id: space.id, name: 'Research Assistant', status: 'active', agent_kind: 'standard' }
const automation = (id, name, config) => ({ id, space_id: space.id, owner_user_id: 'user-auto', agent_id: agent.id, project_id: null, project_folder_id: null, name,
  trigger_type: 'schedule', status: 'active', config_json: { target_type: 'agent_run', prompt: 'Summarize what changed since the last run.', ...config },
  next_run_at: '2026-12-18T07:30:00.000Z', last_fired_at: null, created_at: now, updated_at: now, access: 'owner' })
const items = [
  automation('auto-rule', 'Weekday inbox digest', { schedule: { kind: 'calendar', times: ['07:30', '12:00', '19:45'], weekdays: [1, 3, 5], timezone: 'Asia/Shanghai' } }),
  automation('auto-interval', 'Anchored check', { schedule: { kind: 'interval', every_minutes: 17, anchor_at: '2026-12-17T09:50:00.000Z' } }),
  automation('auto-cron', 'Legacy nightly', { cron: '0 2 * * *', timezone: 'UTC' }),
  // Another member's Project Agent task the reader manages as a Project writer (ADR 0039 §1).
  { ...automation('auto-shared', 'Lab weekly digest', { schedule: { kind: 'calendar', times: ['09:00'], weekdays: [1], timezone: 'Asia/Shanghai' } }),
    project_id: 'proj-lab', owner_user_id: 'user-lee', created_by_user_id: 'user-lee', manager_user_ids: null, current_user_can_manage: true, access: 'full' },
]
const project = { id: 'proj-lab', space_id: space.id, name: 'Thesis Lab', status: 'active', current_user_can_write: true, created_at: now, updated_at: now }

async function mockApi(page) {
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return route.abort()
    if (!url.pathname.startsWith('/api/v1/')) return route.fallback()
    const path = url.pathname.replace('/api/v1', '')
    const ok = data => route.fulfill({ json: data, headers: { 'cache-control': 'private, no-store' } })
    const page0 = { items: [], total: 0, limit: 50, offset: 0 }
    if (path === '/me') return ok({ id: 'user-auto', name: 'Avery', email: 'avery@example.test', default_space_id: space.id, instance_role: 'member' })
    if (path === '/me/spaces') return ok([space])
    if (path === '/me/agent-attention' || path === '/me/agent-attention/snapshot') return ok({ type: 'attention.snapshot', seq: 1, version: 'f', unread_count: 0, notices: [], page: page0, items: [], total: 0, limit: 50, offset: 0 })
    if (path === '/me/agent-attention/stream') return route.fulfill({ contentType: 'text/event-stream', body: '' })
    if (path === `/spaces/${space.id}/automations`) return ok(items)
    if (path === '/agents') return ok([agent])
    if (path === '/projects') return ok({ ...page0, items: [project], total: 1 })
    if (path === '/me/plugins/effective') return ok({ spaces: [] })
    if (route.request().method() !== 'GET') return route.fulfill({ status: 404, json: { detail: 'Unavailable in Automations fixture' } })
    return ok([])
  })
}

let server, browser
before(async () => {
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

const expected = {
  en: ['Schedule: Mon, Wed, Fri at 07:30, 12:00, 19:45 (Asia/Shanghai)', 'Schedule: Every 17 minute(s), from'],
  'zh-CN': ['时间规则: 周一、周三、周五 07:30、12:00、19:45（Asia/Shanghai）', '时间规则: 每 17 分钟，自'],
}
const collaboration = {
  en: ['Every Project writer can manage it · Created by another member', "Scheduled runs use another member's access. If you change its prompt or schedule, or resume it, it runs with yours."],
  'zh-CN': ['所有项目写成员都可管理 · 由其他成员创建', '定时运行使用另一位成员的权限。你修改提示词或时间、或恢复它后，将改用你的权限运行。'],
}
for (const locale of ['en', 'zh-CN']) {
  for (const theme of ['dark', 'light']) {
    test(`Automations time rules (${locale}, ${theme})`, async () => {
      for (const width of [390, 1280]) {
        const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
        await page.addInitScript(([nextLocale, nextTheme]) => {
          localStorage.setItem('rainver:locale', nextLocale)
          localStorage.setItem('rainver:theme', nextTheme)
        }, [locale, theme])
        await mockApi(page)
        await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/spaces/${space.id}/automations`)
        const rules = page.getByTestId('automation-schedule-rule')
        await rules.first().waitFor().catch(async (error) => { await page.screenshot({ path: `${shots}/failure-${locale}-${theme}-${width}.png` }); throw error })
        const cards = await page.locator('p', { has: rules }).allInnerTexts()
        assert.equal(cards[0], expected[locale][0])
        assert.ok(cards[1].startsWith(expected[locale][1]), cards[1])
        await page.getByText('0 2 * * *', { exact: true }).waitFor()
        // The shared card says who manages it and whose access its schedule uses, and offers the manager's controls.
        const shared = page.getByTestId('automation-collaboration')
        assert.equal(await shared.count(), 1)
        assert.deepEqual(await shared.locator('p').allInnerTexts(), collaboration[locale])
        const sharedCard = page.locator('div', { has: shared }).filter({ hasText: 'Lab weekly digest' }).last()
        assert.ok(await sharedCard.getByRole('button').count() > 0)
        await sharedCard.scrollIntoViewIfNeeded()
        await page.screenshot({ path: `${shots}/automations-shared-${locale}-${theme}-${width}.png`, fullPage: false })
        const o = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }))
        assert.ok(o.document <= o.viewport + 1, JSON.stringify({ width, ...o }))
        await page.evaluate(() => document.fonts.ready)
        await page.screenshot({ path: `${shots}/automations-rules-${locale}-${theme}-${width}.png`, fullPage: false })
        await page.close()
      }
    })
  }
}
