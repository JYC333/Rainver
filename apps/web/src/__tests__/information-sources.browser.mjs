import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// "All Sources" in the Information Center on the built app with synthetic APIs: one click from the parent page (and
// its `?tab=sources` address), used / unused / paused / failing Sources with numbers, owner and problem with a fix
// link, the follows that use them, the change history with the Agent's reason, and a follow's exclusion only after
// confirmation, sent in the follow's own Space with the change the page showed. The list read never carries a Space.
const home = 'space-home', team = 'space-team', me = 'user-me', now = '2026-12-18T09:00:00Z'
const shots = process.env.INFORMATION_SOURCES_SHOTS ?? '/tmp/rainver-information-sources-shots'
const follow = (patch = {}) => ({ goal_id: 'g-1', title: 'Robotics policy and industry updates', status: 'running', can_manage: true, binding_status: 'active', health: 'ok', preference: 'none', preference_by: null, latest_change_id: 'c-1', ...patch })
const stats = (patch = {}) => ({ items: 128, channels: 1, last_collected_at: now, last_success_at: now, failures: 0, next_check_at: '2026-12-19T09:00:00Z', ...patch })
const base = { space: { id: home, name: 'Personal', type: 'personal' }, project: null, scope: 'personal', owner: { kind: 'you', name: null }, status: 'active', repair_status: 'ok', access_level: 'full', account: 'none', duplicates: [], changes: [], problem: null }
const sources = [
  { ...base, source_connection_id: 's-1', name: 'International robotics policy observatory — weekly digest with a deliberately long name to check wrapping', provider: 'RSS feed', used: true, state: 'healthy', stats: stats(), manage_path: '/sources/s-1',
    follows: [follow()], changes: [{ id: 'c-1', goal_id: 'g-1', preference: 'none', previous_preference: 'excluded', actor: 'you', reason: 'Undo: Duplicates the arXiv listing', created_at: now, undone: false, undo_of_change_id: 'c-0', can_undo: true },
      { id: 'c-0', goal_id: 'g-1', preference: 'excluded', previous_preference: 'none', actor: 'agent', reason: 'Duplicates the arXiv listing', created_at: '2026-12-17T09:00:00Z', undone: true, undo_of_change_id: null, can_undo: false }] },
  { ...base, source_connection_id: 's-2', name: 'arXiv cs.RO', provider: 'arXiv', used: true, state: 'failing', stats: stats({ items: 40, failures: 3 }), manage_path: '/sources/s-2', duplicates: ['s-1'],
    problem: { kind: 'failing', code: 'source_parser_failed', resolvable_by: 'you', repair_path: '/library/reading/goals/g-1' }, follows: [follow({ health: 'failing', preference: 'pinned', preference_by: 'person' })] },
  { ...base, source_connection_id: 's-3', name: 'Old newsletter', provider: 'Web page', used: false, state: 'paused', stats: stats({ items: 0, last_collected_at: null, last_success_at: null, next_check_at: null }), manage_path: '/sources/s-3',
    problem: { kind: 'paused', code: null, resolvable_by: 'you', repair_path: '/sources/s-3' }, follows: [] },
  { ...base, source_connection_id: 's-4', name: 'Lab reading list', provider: 'RSS feed', space: { id: team, name: 'Lab team', type: 'team' }, project: { id: 'p-lab', name: 'Thesis' }, scope: 'project', owner: { kind: 'other', name: 'Ada' }, account: null,
    used: true, state: 'collecting', stats: stats({ items: 12 }), manage_path: null, follows: [follow({ goal_id: 'g-2', title: 'Thesis background', can_manage: false })] },
]
const list = { sources, counts: { total: 4, used: 3, unused: 1, paused: 1, attention: 2 }, truncated: false, unavailable_spaces: [] }

async function fixtures(page, state) {
  await page.route('**/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api/v1', ''), method = request.method()
    if (path.startsWith('/me/information-') && request.headers()['x-rainver-space-id']) state.spaceHeaders.push(path)
    let data
    if (path === '/me') data = { id: me, name: 'Jamie', email: `${me}@example.test`, default_space_id: home, instance_role: 'user', is_instance_admin: false }
    else if (path === '/me/spaces') data = [{ id: home, name: 'Personal', type: 'personal', role: 'owner' }, { id: team, name: 'Lab team', type: 'team', role: 'member' }]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/me/agent-attention/snapshot') data = { type: 'attention.snapshot', seq: 1, version: 'is', unread_count: 0, page: { items: [], total: 0, limit: 100, offset: 0 }, notices: [] }
    else if (path === '/me/agent-attention/stream') return route.fulfill({ status: 503, body: '' })
    else if (path === '/me/information-center/follows') data = { follows: [], unavailable_spaces: [] }
    else if (path === '/me/information-center/items') data = { items: [], unavailable_spaces: [], truncated: false, next_cursor: null }
    else if (path === '/me/information-center/sources') { state.reads += 1; data = list }
    else if (method !== 'GET') {
      state.writes.push({ path, space: request.headers()['x-rainver-space-id'] ?? null, body: request.postDataJSON() })
      return route.fulfill({ json: { status: 'succeeded', data: { id: 'g-1', space_id: home, change_id: 'c-2', preference: 'excluded', previous_preference: 'none', status: 'applied' } } })
    }
    else return route.fulfill({ status: 404, json: { detail: `Unavailable in information sources fixture: ${path}` } })
    return route.fulfill({ json: data })
  })
}

let server, browser, baseUrl = process.env.LAYOUT_BASE_URL
before(async () => {
  await mkdir(shots, { recursive: true })
  if (!baseUrl) { server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } }); baseUrl = `http://127.0.0.1:${server.httpServer.address().port}` }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })
async function capture(page, name) {
  await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'))
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.deepEqual(await page.getByText('Unavailable in information sources fixture:', { exact: false }).allTextContents(), [], 'No fixture API errors on the visible surface')
  const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }))
  assert.ok(size.content <= size.width + 1, JSON.stringify(size))
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true })
}
const L = {
  en: { tab: 'All Sources', total: '4 in total', attention: '2 need attention', fix: 'Fix it', settings: 'Source settings', history: 'Show changes (2)', agent: 'The Agent changed', exclude: 'Exclude', notChanged: 'Other follows of this Source are not changed', reason: 'Reason', owner: 'Owned by Ada' },
  'zh-CN': { tab: '全部来源', total: '共 4 个', attention: '需处理 2 个', fix: '去修复', settings: '来源设置', history: '查看变更（2）', agent: '智能体 于', exclude: '排除', notChanged: '其他关注不受影响', reason: '原因', owner: '所有者：Ada' },
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`All Sources: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const state = { writes: [], reads: 0, spaceHeaders: [] }
    await fixtures(page, state)
    const t = L[locale]
    try {
      await page.goto(`${baseUrl}/information`)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      // The tab in its parent page, one click away; the address keeps it.
      await page.getByRole('tab', { name: t.tab }).click()
      await page.getByText('arXiv cs.RO').waitFor()
      assert.match(page.url(), /tab=sources/)
      await page.getByText(t.total).waitFor()
      await page.getByText(t.attention).waitFor()
      await page.getByText(t.owner).waitFor()
      await page.getByRole('link', { name: t.fix }).first().waitFor()
      // Each of the person's own Sources has its settings link; another member's has none.
      const row = name => page.locator('section[aria-labelledby="all-sources-title"]').getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) })
      for (const source of sources) {
        const links = row(source.name).getByRole('link', { name: t.settings, exact: true })
        assert.deepEqual(await links.evaluateAll(all => all.map(link => link.getAttribute('href'))), source.manage_path ? [`/spaces/${source.space.id}${source.manage_path}`] : [], source.name)
      }
      await capture(page, `sources-${locale}-${theme}-${width}`)

      await page.getByRole('button', { name: t.history }).click()
      await page.getByText(t.agent, { exact: false }).waitFor()
      await capture(page, `sources-history-${locale}-${theme}-${width}`)

      await page.getByRole('button', { name: t.exclude, exact: true }).first().click()
      const dialog = page.getByRole('dialog')
      await dialog.getByText(t.notChanged, { exact: false }).waitFor()
      await capture(page, `sources-exclude-${locale}-${theme}-${width}`)
      assert.deepEqual(state.writes, [], 'Nothing is excluded before confirmation')
      await dialog.getByLabel(t.reason, { exact: false }).fill('Too noisy')
      await dialog.getByRole('button', { name: t.exclude, exact: true }).click()
      await dialog.waitFor({ state: 'detached' })
      assert.deepEqual(state.writes, [{ path: '/sources/goals/g-1/source-preferences', space: home, body: { source_connection_id: 's-1', preference: 'excluded', expected_change_id: 'c-1', reason: 'Too noisy' } }])
      await page.waitForFunction(() => true)
      assert.ok(state.reads >= 2, 'The list is read again after the change')

      // The address opens the tab directly.
      await page.goto(`${baseUrl}/information?tab=sources`)
      await page.getByText('Lab reading list').waitFor()
      assert.deepEqual(state.spaceHeaders, [], 'Person-scoped reads never carry a browsed Space')
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  })
}
