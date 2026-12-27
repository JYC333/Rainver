import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

// The personal Information Library tab of the Information Center on the built app with synthetic APIs: reached
// from its parent page, retained entries with provenance, versions, same-text and re-collection hints and capacity;
// the retained reader with a version comparison; removal only after confirmation; the backfill preview. The
// person-scoped reads never carry a browsed Space and browsing writes nothing until a confirmed action.
const home = 'space-home', team = 'space-team', me = 'user-me', now = '2026-12-18T09:00:00Z'
const shots = process.env.INFORMATION_LIBRARY_SHOTS ?? '/tmp/rainver-information-library-shots'
const V1 = 'Call for papers\nSubmissions open.\nDeadline: 1 March 2027.\nNotification in May.'
const V2 = V1.replace('1 March', '15 March')
const origin = (patch = {}) => ({ source_item_id: 'si-1', basis: 'follow', goal_id: 'g-1', project_id: 'p-apply', project_name: 'PhD applications', source_name: 'Conference feed', source_url: null, first_collected_at: '2026-12-10T06:00:00Z', last_collected_at: now, ...patch })
const entries = [
  { id: 'e-1', space_id: home, space_name: 'Personal', space_kind: 'personal', title: 'International Conference on Learning Representations 2027 — Call for papers with a deliberately long title to check wrapping',
    url: 'https://example.test/iclr-2027/cfp', status: 'retained', basis: 'follow', published_at: '2026-12-01T00:00:00Z', first_retained_at: '2026-12-10T06:00:00Z', last_collected_at: now,
    recollected_at: null, version_count: 2, byte_size: 2048, excerpt: 'Call for papers Submissions open. Deadline: 15 March 2027. Notification in May.', read_status: 'read', favorite: false,
    origins: [origin(), origin({ source_item_id: 'si-2', source_name: 'Mirror feed', project_id: null, project_name: null })], same_text_entry_ids: ['e-9'] },
  { id: 'e-2', space_id: team, space_name: 'Lab team', space_kind: 'team', title: 'Benchmark suite for multi-agent planning', url: 'https://example.test/bench', status: 'retained', basis: 'favorite',
    published_at: null, first_retained_at: '2026-12-12T06:00:00Z', last_collected_at: '2026-12-12T06:00:00Z', recollected_at: '2026-12-17T06:00:00Z', version_count: 1, byte_size: 900,
    excerpt: 'A public benchmark of planning tasks.', read_status: 'unread', favorite: true, origins: [origin({ source_item_id: 'si-3', basis: 'favorite', goal_id: null, project_id: 'p-thesis', project_name: 'Thesis', source_name: 'Lab feed' })], same_text_entry_ids: [] },
]
const list = { entries, next_cursor: null, usage: { entries: 2, versions: 3, text_bytes: 2948, stored_bytes: 1200 } }

async function fixtures(page, state) {
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v1', ''), method = route.request().method()
    if (path.startsWith('/me/information-') && route.request().headers()['x-rainver-space-id']) state.spaceHeaders.push(path)
    let data
    if (path === '/me') data = { id: me, name: 'Jamie', email: `${me}@example.test`, default_space_id: home, instance_role: 'user', is_instance_admin: false }
    else if (path === '/me/spaces') data = [{ id: home, name: 'Personal', type: 'personal', role: 'owner' }, { id: team, name: 'Lab team', type: 'team', role: 'member' }]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/me/agent-attention/snapshot') data = { type: 'attention.snapshot', seq: 1, version: 'il', unread_count: 0, page: { items: [], total: 0, limit: 100, offset: 0 }, notices: [] }
    else if (path === '/me/agent-attention/stream') return route.fulfill({ status: 503, body: '' })
    else if (path === '/me/information-center/follows') data = { follows: [], unavailable_spaces: [] }
    else if (path === '/me/information-center/items') data = { items: [], unavailable_spaces: [], truncated: false, next_cursor: null }
    else if (path === '/me/information-library' && method === 'GET') { state.queries.push(url.search); data = list }
    else if (path === '/me/information-library/backfill' && method === 'GET' && !url.searchParams.get('cursor')) data = { spaces: [{ space_id: home, space_name: 'Personal', new_entries: 0, new_versions: 0, skipped_removed_or_blocked: 0, skipped_unproven: 0 }], complete: false, cursor: null, next_cursor: 'w2' }
    else if (path === '/me/information-library/export') return route.fulfill({ status: 413, json: { error: 'information_library_export_too_large', code: 'information_library_export_too_large', limit: 20000, entries: 31000,
      spaces: [{ space_id: home, space_name: 'Personal', entries: 9000, exportable: true }, { space_id: team, space_name: 'Lab team', entries: 22000, exportable: false }] } })
    else if (path === '/me/information-library/backfill' && method === 'GET') data = { spaces: [{ space_id: home, space_name: 'Personal', new_entries: 12, new_versions: 14, skipped_removed_or_blocked: 1, skipped_unproven: 5 }, { space_id: team, space_name: 'Lab team', new_entries: 0, new_versions: 0, skipped_removed_or_blocked: 0, skipped_unproven: 0 }], complete: true, cursor: null, next_cursor: null }
    else if (path === '/me/information-library/entries/e-1') {
      const compare = url.searchParams.get('compare')
      data = { entry: entries[0], versions: [{ id: 'v-1', captured_at: '2026-12-10T06:00:00Z', byte_size: 1000, current: false }, { id: 'v-2', captured_at: now, byte_size: 1048, current: true }], version_id: 'v-2', text: V2,
        compare: compare ? { from_version_id: compare, lines: [{ kind: 'same', text: 'Call for papers' }, { kind: 'same', text: 'Submissions open.' }, { kind: 'removed', text: 'Deadline: 1 March 2027.' }, { kind: 'added', text: 'Deadline: 15 March 2027.' }, { kind: 'same', text: 'Notification in May.' }] } : null,
        live_reader_path: null }
    }
    else if (method !== 'GET') { state.writes.push(path); return route.fulfill({ json: { status: 'succeeded', data: { removed: 1 } } }) }
    else return route.fulfill({ status: 404, json: { detail: `Unavailable in information library fixture: ${path}` } })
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
  assert.deepEqual(await page.getByText('Unavailable in information library fixture:', { exact: false }).allTextContents(), [], 'No fixture API errors on the visible surface')
  const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }))
  assert.ok(size.content <= size.width + 1, JSON.stringify(size))
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true })
}
const L = {
  en: { tab: 'My library', read: 'Read', compare: 'Compare with', remove: 'Remove', confirm: 'Remove my copy', backfill: 'Add earlier material', close: 'Close', usage: '2 kept · 3 versions', hint: 'Collected again after you removed it', project: 'Project · PhD applications', block: 'Never keep', blockScope: 'all 2 addresses', nextPart: 'Check the next part', exportAll: 'Export', exportSpace: 'Export Personal (9000)' },
  'zh-CN': { tab: '我的信息库', read: '阅读', compare: '对比', remove: '移除', confirm: '移除我的副本', backfill: '加入以往资料', close: '关闭', usage: '已留存 2 条 · 3 个版本', hint: '移除后又被重新采集', project: '项目 · PhD applications', block: '不再收录', blockScope: '全部 2 个相同正文地址', nextPart: '检查下一部分', exportAll: '导出', exportSpace: '导出 Personal（9000）' },
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`Information Library: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const state = { writes: [], queries: [], spaceHeaders: [] }
    await fixtures(page, state)
    const t = L[locale]
    try {
      await page.goto(`${baseUrl}/information`)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      await page.getByRole('tab', { name: t.tab }).click()
      await page.getByText('Benchmark suite for multi-agent planning').waitFor()
      await page.getByText(t.usage, { exact: false }).waitFor()
      await page.getByText(t.hint).waitFor()
      await page.getByText(t.project).first().waitFor()
      await capture(page, `library-${locale}-${theme}-${width}`)

      await page.getByRole('button', { name: t.read }).first().click()
      const dialog = page.getByRole('dialog')
      await dialog.getByText('Deadline: 15 March 2027.').waitFor()
      await dialog.getByRole('button', { name: t.compare }).click()
      await page.getByRole('option').nth(1).click()
      await dialog.getByText('Deadline: 1 March 2027.').waitFor()
      await capture(page, `library-compare-${locale}-${theme}-${width}`)
      await dialog.getByRole('button', { name: t.close }).last().click()
      await dialog.waitFor({ state: 'detached' })

      await page.getByRole('button', { name: t.backfill }).click()
      await page.getByRole('dialog').waitFor()
      // A window with nothing to add moves on to the next part instead of a disabled dead end.
      await page.getByRole('dialog').getByRole('button', { name: t.nextPart }).click()
      await page.getByRole('dialog').getByText('12', { exact: false }).waitFor()
      await capture(page, `library-backfill-${locale}-${theme}-${width}`)
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      assert.deepEqual(state.writes, [], 'Previewing writes nothing')

      // Over the export limit: the exact per-Space exports that fit are offered.
      await page.getByRole('button', { name: t.exportAll, exact: true }).click()
      await page.getByRole('button', { name: t.exportSpace }).waitFor()
      await capture(page, `library-export-${locale}-${theme}-${width}`)

      // "Never keep" is confirmed for the whole merged result before anything is written.
      await page.getByRole('button', { name: t.block, exact: true }).first().click()
      await page.getByRole('dialog').getByText(t.blockScope, { exact: false }).waitFor()
      await capture(page, `library-block-${locale}-${theme}-${width}`)
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      assert.deepEqual(state.writes, [], 'Nothing is blocked before confirmation')

      await page.getByRole('button', { name: t.remove, exact: true }).first().click()
      await page.getByRole('dialog').waitFor()
      await capture(page, `library-remove-${locale}-${theme}-${width}`)
      assert.deepEqual(state.writes, [], 'Nothing is removed before confirmation')
      await page.getByRole('button', { name: t.confirm }).click()
      await page.waitForFunction(() => true)
      await page.getByRole('status').filter({ hasText: /1/ }).first().waitFor()
      assert.deepEqual(state.writes, ['/me/information-library/remove'])
      assert.deepEqual(state.spaceHeaders, [], 'Person-scoped reads never carry a browsed Space')
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  })
}
